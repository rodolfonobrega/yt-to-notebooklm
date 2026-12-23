import { normalizeSettings, parseLanguages } from './core/search.js';
import { requiredApiOrigins, sanitizeError, maskSecretKey, isLocalHostname } from './core/connections.js';
import { PROVIDER_PRESETS, ensureProviders, applyProvidersToSettings, resolveProviderBaseUrl, sanitizeProvider } from './core/providers-store.js';
import { testConnections } from './core/diagnostics.js';
import { ModelCatalog, modelsForConnection, inferEvaluationProtocol, modelStatus } from './core/models.js';

const fields = ['expansionModel', 'evaluationProtocol', 'jevModel', 'youtubeMode', 'youtubeKey', 'termsPerLanguage', 'resultsPerTerm', 'maxEvaluations', 'evaluationConcurrency', 'threshold', 'captionedOnly'];
const $ = id => document.getElementById(id);

export function requestApiPermissions(settings) {
  // Call directly from a user click, before other asynchronous work.
  return chrome.permissions.request({ origins: requiredApiOrigins(settings) }).then(granted => {
    if (!granted) throw new Error('Allow access to the chosen providers to continue.');
  });
}

// A check is skipped when the settings it depends on are the same as in its last successful test.
// Keys go into the fingerprint only as a SHA-256 digest, never as plain text.
const VERIFIED_KEY = 'verifiedConnections';

async function fingerprint(...parts) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(parts)));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

async function connectionFingerprints(settings) {
  return {
    llm: await fingerprint('llm', settings.llmBaseUrl, settings.expansionModel, settings.llmApiKey),
    evaluation: await fingerprint('evaluation', settings.evaluationBaseUrl, settings.jevModel, settings.evaluationProtocol, settings.evaluationApiKey),
    youtube: await fingerprint('youtube', settings.youtubeMode, settings.youtubeKey, settings.captionedOnly)
  };
}

async function loadVerifiedChecks(settings) {
  const stored = (await chrome.storage.local.get(VERIFIED_KEY).catch(() => ({})))[VERIFIED_KEY] || {};
  const current = await connectionFingerprints(settings);
  return Object.fromEntries(Object.entries(current).filter(([id, value]) => stored[id]?.fingerprint === value).map(([id]) => [id, stored[id]]));
}

// Only successful checks are remembered. A failed check is tested again next time.
async function saveVerifiedChecks(settings, results) {
  const verified = {};
  for (const result of results) {
    if (result.status !== 'ok') continue;
    const tested = { ...settings };
    if (result.id === 'evaluation' && result.protocol) tested.evaluationProtocol = result.protocol;
    verified[result.id] = { fingerprint: (await connectionFingerprints(tested))[result.id], protocol: result.protocol ?? null };
  }
  await chrome.storage.local.set({ [VERIFIED_KEY]: verified }).catch(() => {});
}

export class SettingsPanel {
  constructor() {
    this.controller = null;
    this.results = new Map();
    this.models = new ModelCatalog();
    this.providers = [];
    this.llmProviderId = '';
    this.evaluationProviderId = '';
    this.editingProviderId = null;
    this.languages = 'pt,en';
  }

  getProvider(id) {
    return this.providers.find(p => p.id === id) || this.providers[0] || null;
  }

  effectiveBaseUrl(kind) {
    const provider = this.getProvider(kind === 'llm' ? this.llmProviderId : this.evaluationProviderId);
    const protocol = kind === 'llm' ? 'chat' : $('evaluationProtocol').value;
    return resolveProviderBaseUrl(provider, kind, protocol);
  }

  fill(settings) {
    const migrated = ensureProviders(settings);
    this.providers = migrated.providers;
    this.llmProviderId = migrated.llmProviderId;
    this.evaluationProviderId = migrated.evaluationProviderId;
    this.editingProviderId = null;
    this.languages = settings.languages || 'pt,en';
    this.closeEditor();

    for (const field of fields) {
      const input = $(field);
      if (!input) continue;
      if (input.type === 'checkbox') input.checked = Boolean(settings[field]);
      else input.value = settings[field];
    }

    this.renderProviders();
    this.syncProviderSelects();
    this.syncModels();
    this.syncYouTube();
    $('thresholdValue').textContent = `${Math.round(settings.threshold * 100)}%`;
    this.updateKeyPreviews();
  }

  renderProviders() {
    const list = $('providerList');
    if (!list) return;
    list.replaceChildren();
    const COLORS = {
      openai: '#10a37f',
      openrouter: '#6366f1',
      anthropic: '#d97757',
      gemini: '#4285f4',
      groq: '#f55036',
      deepseek: '#4d6bfe',
      typesafe: '#0ea5e9',
      custom: '#94a3b8'
    };
    for (const provider of this.providers) {
      const row = document.createElement('div');
      row.className = 'provider-row';

      const dot = document.createElement('span');
      dot.className = 'provider-dot';
      dot.style.setProperty('--dot-color', COLORS[provider.preset] || COLORS.custom);
      dot.setAttribute('aria-hidden', 'true');

      const meta = document.createElement('div');
      meta.className = 'provider-meta';
      const title = document.createElement('strong');
      title.textContent = provider.name;
      const sub = document.createElement('small');
      let host = provider.baseUrl;
      try { host = new URL(provider.baseUrl).hostname; } catch { /* keep raw */ }
      sub.textContent = host;
      meta.append(title, sub);

      const left = document.createElement('div');
      left.className = 'provider-left';
      left.append(dot, meta);

      const actions = document.createElement('div');
      actions.className = 'provider-actions';

      const badge = document.createElement('span');
      let isLocal = false;
      try { isLocal = isLocalHostname(new URL(provider.baseUrl).hostname); } catch { /* ignore */ }
      const hasKey = Boolean(provider.apiKey);
      badge.className = `provider-badge ${hasKey || isLocal ? 'has-key' : 'no-key'}`;
      badge.textContent = isLocal ? 'Local' : hasKey ? 'Key saved' : 'No key';

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'text-button';
      editBtn.textContent = 'Edit';
      editBtn.addEventListener('click', () => this.openEditor(provider));

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'text-button';
      removeBtn.textContent = 'Remove';
      removeBtn.disabled = this.providers.length <= 1;
      removeBtn.addEventListener('click', () => this.removeProvider(provider.id));

      actions.append(badge, editBtn, removeBtn);
      row.append(left, actions);
      list.append(row);
    }
  }

  syncProviderSelects() {
    for (const [selectId, selectedId] of [['llmProviderSelect', this.llmProviderId], ['evaluationProviderSelect', this.evaluationProviderId]]) {
      const select = $(selectId);
      if (!select) continue;
      select.replaceChildren();
      for (const provider of this.providers) {
        const option = document.createElement('option');
        option.value = provider.id;
        option.textContent = provider.apiKey ? provider.name : `${provider.name} (no key)`;
        select.append(option);
      }
      select.value = this.providers.some(p => p.id === selectedId) ? selectedId : (this.providers[0]?.id || '');
    }
  }

  openEditor(provider = null) {
    const editor = $('providerEditor');
    if (!editor) return;
    this.editingProviderId = provider ? provider.id : null;
    $('providerEditorTitle').textContent = provider ? `Edit ${provider.name}` : 'New provider';
    $('providerPreset').value = provider ? (PROVIDER_PRESETS[provider.preset] ? provider.preset : 'custom') : 'openrouter';
    const preset = PROVIDER_PRESETS[$('providerPreset').value];
    $('providerName').value = provider ? provider.name : preset.label;
    $('providerBaseUrl').value = provider ? provider.baseUrl : preset.baseUrl;
    $('providerApiKey').value = provider ? provider.apiKey : '';
    $('providerApiKeyPreview').classList.add('hidden');
    editor.classList.remove('hidden');
    $('providerName').focus();
  }

  closeEditor() {
    this.editingProviderId = null;
    $('providerEditor')?.classList.add('hidden');
    $('providerApiKeyPreview')?.classList.add('hidden');
  }

  saveEditor() {
    $('settingsError').classList.add('hidden');
    try {
      const others = this.providers.filter(p => p.id !== this.editingProviderId);
      const saved = sanitizeProvider({
        id: this.editingProviderId || '',
        name: $('providerName').value,
        preset: $('providerPreset').value,
        baseUrl: $('providerBaseUrl').value,
        apiKey: $('providerApiKey').value
      }, others);

      if (this.editingProviderId) {
        const idx = this.providers.findIndex(p => p.id === this.editingProviderId);
        if (idx !== -1) this.providers[idx] = saved;
      } else {
        this.providers.push(saved);
      }

      this.editingProviderId = null;
    this.languages = settings.languages || 'pt,en';
    this.closeEditor();
      this.renderProviders();
      this.syncProviderSelects();
      this.syncModels();
      this.clearResults();
    } catch (error) {
      $('settingsError').textContent = sanitizeError(error.message, [$('providerApiKey').value]);
      $('settingsError').classList.remove('hidden');
    }
  }

  removeProvider(id) {
    if (this.providers.length <= 1) return;
    this.providers = this.providers.filter(p => p.id !== id);
    if (this.llmProviderId === id) this.llmProviderId = this.providers[0].id;
    if (this.evaluationProviderId === id) this.evaluationProviderId = this.providers[0].id;
    if (this.editingProviderId === id) this.closeEditor();
    this.renderProviders();
    this.syncProviderSelects();
    this.syncModels();
    this.clearResults();
  }

  updateKeyPreviews() {
    document.querySelectorAll('[data-reveal]').forEach(button => {
      const fieldId = button.dataset.reveal;
      const input = $(fieldId);
      const preview = $(`${fieldId}Preview`);
      if (input && preview && !preview.classList.contains('hidden')) {
        preview.textContent = maskSecretKey(input.value);
      }
    });
  }

  read(currentLanguages) {
    const raw = Object.fromEntries(fields.filter(field => $(field)).map(field => [field, $(field).type === 'checkbox' ? $(field).checked : $(field).value]));
    raw.languages = currentLanguages || this.languages || 'pt,en';
    if (!this.providers.length) throw new Error('Add at least one provider.');
    if (!parseLanguages(raw.languages).length) throw new Error('Select at least one search language.');
    if (!raw.expansionModel.trim() || /(^|\/)jev(?:-|$)/i.test(raw.expansionModel.trim())) throw new Error('Enter a chat model to generate searches.');
    if (!raw.jevModel.trim()) throw new Error('Enter the evaluation model.');
    const combined = applyProvidersToSettings(raw, this.providers, this.llmProviderId, this.evaluationProviderId);
    return normalizeSettings(combined);
  }

  syncModels() {
    for (const kind of ['llm', 'evaluation']) {
      const input = $(kind === 'llm' ? 'expansionModel' : 'jevModel');
      const choice = $(`${kind}ModelChoice`);
      const baseUrl = this.effectiveBaseUrl(kind);
      const models = modelsForConnection(this.models.catalog, baseUrl, kind === 'llm' ? 'chat' : $('evaluationProtocol').value);
      const custom = document.createElement('option');
      custom.value = '';
      custom.textContent = 'Custom name';
      choice.replaceChildren(custom);
      for (const model of models) {
        const option = document.createElement('option');
        option.value = model;
        option.textContent = model;
        choice.append(option);
      }
      choice.value = models.includes(input.value) ? input.value : '';
      this.syncModelNotice(kind);
    }
  }

  // Tells the user when a model is no longer listed by a provider whose list is live, and suggests one that is.
  syncModelNotice(kind) {
    const input = $(kind === 'llm' ? 'expansionModel' : 'jevModel');
    const notice = $(`${kind}ModelNotice`);
    const baseUrl = this.effectiveBaseUrl(kind);
    const status = modelStatus(this.models.catalog, baseUrl, input.value.trim(), kind === 'llm' ? 'chat' : $('evaluationProtocol').value);
    notice.classList.toggle('hidden', !status);
    notice.textContent = status ? `"${input.value.trim()}" is no longer available from this provider. Consider switching to "${status.replacement}".` : '';
  }

  async loadModels() {
    try { await this.models.load(); this.syncModels(); }
    catch { $('catalogStatus').textContent = 'You can type the model name.'; }
    if (this.models.needsRefresh) await this.refreshModels();
  }

  async refreshModels() {
    $('refreshModels').disabled = true;
    $('catalogStatus').textContent = 'Refreshing list…';
    try {
      await this.models.refresh();
      this.syncModels();
      $('catalogStatus').textContent = 'List updated.';
    } catch {
      $('catalogStatus').textContent = this.models.catalog ? 'Using saved list. Try refreshing later.' : 'Could not load the list. Type the model name.';
    } finally { $('refreshModels').disabled = false; }
  }

  syncYouTube() {
    const official = $('youtubeMode').value === 'api';
    $('youtubeKeyField').classList.toggle('hidden', !official);
    $('youtubeKey').required = official;
  }

  // A model from the catalog fixes its call format, so the user does not have to pick it.
  syncProtocolFromCatalog() {
    const protocol = inferEvaluationProtocol(this.models.catalog, this.effectiveBaseUrl('evaluation'), $('jevModel').value);
    if (!protocol || $('evaluationProtocol').value === protocol) return;
    $('evaluationProtocol').value = protocol;
    this.syncModels();
  }

  clearResults() {
    if (this.controller) return;
    this.results.clear();
    $('connectionResults').replaceChildren();
    $('connectionResults').classList.add('hidden');
  }

  renderResult(result) {
    this.results.set(result.id, result);
    const container = $('connectionResults');
    container.classList.remove('hidden');
    container.replaceChildren();
    for (const entry of this.results.values()) {
      const row = document.createElement('div');
      row.className = `connection-result ${entry.status}`;
      const heading = document.createElement('strong');
      const label = { testing: 'Testing…', ok: 'OK', error: 'Failed', cancelled: 'Cancelled' }[entry.status];
      heading.textContent = `${entry.title} · ${label}`;
      const message = document.createElement('p');
      message.textContent = entry.message;
      row.append(heading, message);
      container.append(row);
    }
  }

  async test() {
    if (this.controller) { this.controller.abort(); return; }
    let settings;
    try {
      settings = this.read();
      // Start this while the button's user gesture is still active.
      const permission = requestApiPermissions(settings);
      this.controller = new AbortController();
      const signal = this.controller.signal;
      this.results.clear();
      $('settingsError').classList.add('hidden');
      $('testConnections').textContent = 'Cancel test';
      $('settingsForm').querySelectorAll('input, select, button').forEach(input => { if (input.id !== 'testConnections') input.disabled = true; });
      await permission;
      signal.throwIfAborted();
      const skip = await loadVerifiedChecks(settings);
      const results = await testConnections(settings, { signal, skip, onResult: result => this.renderResult(result) });
      await saveVerifiedChecks(settings, results);
      // The test may find that another call format works for a custom model. Apply it; the user still saves.
      const protocol = results.find(result => result.id === 'evaluation')?.protocol;
      if (protocol && protocol !== settings.evaluationProtocol) {
        $('evaluationProtocol').value = protocol;
        this.syncModels();
      }
      $('connectionResults').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } catch (error) {
      if (this.controller?.signal.aborted) {
        for (const result of this.results.values()) if (result.status === 'testing') this.renderResult({ ...result, status: 'cancelled', message: 'Test cancelled.' });
      } else {
        $('settingsError').textContent = sanitizeError(error.message, [settings?.llmApiKey, settings?.evaluationApiKey, settings?.youtubeKey]);
        $('settingsError').classList.remove('hidden');
      }
    } finally {
      this.controller = null;
      $('settingsForm').querySelectorAll('input, select, button').forEach(input => { input.disabled = false; });
      $('testConnections').textContent = 'Test connections';
    }
  }

  install() {
    this.loadModels();
    $('refreshModels').addEventListener('click', () => this.refreshModels());
    $('addProvider')?.addEventListener('click', () => this.openEditor(null));
    $('cancelProviderEdit')?.addEventListener('click', () => this.closeEditor());
    $('saveProviderEdit')?.addEventListener('click', () => this.saveEditor());
    $('providerPreset')?.addEventListener('change', () => {
      const preset = PROVIDER_PRESETS[$('providerPreset').value];
      if (!preset) return;
      if (!this.editingProviderId || !$('providerName').value.trim()) $('providerName').value = preset.label;
      if (preset.baseUrl) $('providerBaseUrl').value = preset.baseUrl;
    });

    $('llmProviderSelect')?.addEventListener('change', () => {
      this.llmProviderId = $('llmProviderSelect').value;
      const provider = this.getProvider(this.llmProviderId);
      const preset = PROVIDER_PRESETS[provider?.preset];
      if (preset?.defaultChatModel && !$('expansionModel').value.trim()) $('expansionModel').value = preset.defaultChatModel;
      this.syncModels();
      this.clearResults();
    });

    $('evaluationProviderSelect')?.addEventListener('change', () => {
      this.evaluationProviderId = $('evaluationProviderSelect').value;
      const provider = this.getProvider(this.evaluationProviderId);
      const preset = PROVIDER_PRESETS[provider?.preset];
      if (preset?.defaultProtocol) $('evaluationProtocol').value = preset.defaultProtocol;
      if (preset?.defaultEvaluationModel && !$('jevModel').value.trim()) $('jevModel').value = preset.defaultEvaluationModel;
      this.syncModels();
      this.clearResults();
    });

    for (const kind of ['llm', 'evaluation']) {
      const input = $(kind === 'llm' ? 'expansionModel' : 'jevModel');
      const choice = $(`${kind}ModelChoice`);
      choice.addEventListener('change', () => {
        if (choice.value) input.value = choice.value;
        else input.focus();
        if (kind === 'evaluation') this.syncProtocolFromCatalog();
        this.clearResults();
      });
      input.addEventListener('input', () => {
        choice.value = [...choice.options].some(option => option.value === input.value) ? input.value : '';
        if (kind === 'evaluation') this.syncProtocolFromCatalog();
      });
    }

    $('evaluationProtocol').addEventListener('change', () => this.syncModels());
    $('youtubeMode').addEventListener('change', () => this.syncYouTube());
    $('settingsForm').addEventListener('input', () => this.clearResults());
    $('testConnections').addEventListener('click', () => this.test());
    $('threshold').addEventListener('input', () => { $('thresholdValue').textContent = `${Math.round(Number($('threshold').value) * 100)}%`; });
    document.querySelectorAll('[data-reveal]').forEach(button => {
      const fieldId = button.dataset.reveal;
      const input = $(fieldId);
      const preview = $(`${fieldId}Preview`);
      if (!input || !preview) return;

      const updatePreview = () => {
        if (!preview.classList.contains('hidden')) {
          preview.textContent = maskSecretKey(input.value);
        }
      };

      input.addEventListener('input', updatePreview);

      button.addEventListener('click', () => {
        const isHidden = preview.classList.contains('hidden');
        if (isHidden) {
          preview.textContent = maskSecretKey(input.value);
          preview.classList.remove('hidden');
          button.classList.add('active');
          button.setAttribute('aria-pressed', 'true');
          button.setAttribute('aria-label', 'Hide key check');
          button.setAttribute('title', 'Hide key check');
        } else {
          preview.classList.add('hidden');
          button.classList.remove('active');
          button.setAttribute('aria-pressed', 'false');
          button.setAttribute('aria-label', 'Check the start and end of the key');
          button.setAttribute('title', 'Check the start and end of the key');
        }
      });
    });
  }
}
