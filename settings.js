import { normalizeSettings, parseLanguages } from './core/search.js';
import { requiredApiOrigins, originPattern, sanitizeError, maskSecretKey, isLocalHostname } from './core/connections.js';
import { PROVIDER_PRESETS, ensureProviders, applyProvidersToSettings, resolveProviderBaseUrl, sanitizeProvider } from './core/providers-store.js';
import { testConnections } from './core/diagnostics.js';
import { ModelCatalog, modelsForConnection, inferEvaluationProtocol, modelStatus, pickDefaultModel } from './core/models.js';

const fields = ['expansionModel', 'evaluationProtocol', 'jevModel', 'youtubeMode', 'youtubeKey', 'termsPerLanguage', 'resultsPerTerm', 'maxEvaluations', 'evaluationConcurrency', 'threshold', 'captionedOnly'];
const $ = id => document.getElementById(id);

const QUICK_PRESETS = ['gemini', 'openai', 'anthropic', 'openrouter', 'groq', 'deepseek', 'custom'];

function svgIcon(innerPaths, className = 'ico') {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', className);
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = innerPaths;
  return svg;
}

const PRESET_ICONS = {
  gemini: '<path d="M12 3c0 5.2 3.8 9 9 9-5.2 0-9 3.8-9 9 0-5.2-3.8-9-9-9 5.2 0 9-3.8 9-9Z"/>',
  openai: '<circle cx="12" cy="12" r="8"/><path d="M12 4v16"/><path d="M4.9 8.5 19.1 15.5"/><path d="M19.1 8.5 4.9 15.5"/>',
  anthropic: '<path d="M12 4 5 20"/><path d="M12 4l7 16"/><path d="M8.5 13h7"/>',
  openrouter: '<circle cx="6" cy="12" r="2.2"/><circle cx="18" cy="6.5" r="2.2"/><circle cx="18" cy="17.5" r="2.2"/><path d="M8.2 11.2 15.8 7.3"/><path d="M8.2 12.8 15.8 16.7"/>',
  groq: '<path d="M13 2 4 14h7l-1 8 9-12h-7l1-8Z"/>',
  deepseek: '<circle cx="11" cy="11" r="6"/><path d="m20 20-4.2-4.2"/><path d="M9 11h4"/>',
  typesafe: '<path d="M12 3 4 7v5c0 5 3.4 8.5 8 9 4.6-.5 8-4 8-9V7l-8-4Z"/><path d="m9 12 2 2 4-4"/>',
  custom: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="m8 10 3 2-3 2"/><path d="M13 14h3"/>'
};

export function requestApiPermissions(settings) {
  const origins = requiredApiOrigins(settings);
  if (!origins.length) return Promise.resolve();
  return requestOrigins(origins);
}

function requestOrigins(origins) {
  const unique = [...new Set(origins.filter(Boolean))];
  if (!unique.length || !globalThis.chrome?.permissions?.request) return Promise.resolve();
  // Call directly from a user click, before other asynchronous work.
  return chrome.permissions.request({ origins: unique }).then(granted => {
    if (!granted) throw new Error('Allow access to the chosen provider to continue.');
  });
}

async function hasOriginPermission(origin) {
  if (!origin) return false;
  if (!globalThis.chrome?.permissions?.contains) return true;
  try { return await chrome.permissions.contains({ origins: [origin] }); }
  catch { return false; }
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
    this.providerStates = new Map();
  }

  getProvider(id) {
    return this.providers.find(p => p.id === id) || null;
  }

  effectiveBaseUrl(kind) {
    const provider = this.getProvider(kind === 'llm' ? this.llmProviderId : this.evaluationProviderId);
    if (!provider) return '';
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
      else input.value = settings[field] ?? '';
    }
    if (!this.providers.length) {
      if ($('expansionModel')) $('expansionModel').value = '';
      if ($('jevModel')) $('jevModel').value = '';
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
    const addBtn = $('addProvider');
    if (!list) return;
    list.replaceChildren();

    if (!this.providers.length) {
      addBtn?.classList.add('hidden');
      const empty = document.createElement('div');
      empty.className = 'provider-empty';

      const iconWrap = document.createElement('div');
      iconWrap.className = 'provider-empty-icon';
      iconWrap.append(svgIcon('<path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"/>'));

      const title = document.createElement('strong');
      title.textContent = 'No providers configured';
      const desc = document.createElement('p');
      desc.textContent = 'Pick a provider to paste your API key and load its live models';

      const grid = document.createElement('div');
      grid.className = 'preset-quick-grid';
      for (const presetId of QUICK_PRESETS) {
        const preset = PROVIDER_PRESETS[presetId];
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'preset-chip';
        chip.append(svgIcon(PRESET_ICONS[presetId] || PRESET_ICONS.custom), document.createTextNode(preset.label));
        chip.addEventListener('click', () => this.openEditor(null, presetId));
        grid.append(chip);
      }

      empty.append(iconWrap, title, desc, grid);
      list.append(empty);
      return;
    }

    addBtn?.classList.remove('hidden');
    for (const provider of this.providers) {
      const row = document.createElement('div');
      row.className = 'provider-row';

      const icon = document.createElement('div');
      icon.className = 'provider-icon';
      icon.append(svgIcon(PRESET_ICONS[provider.preset] || PRESET_ICONS.custom));

      const meta = document.createElement('div');
      meta.className = 'provider-meta';
      const title = document.createElement('strong');
      title.textContent = provider.name;
      const sub = document.createElement('small');
      let host = provider.baseUrl;
      try { host = new URL(provider.baseUrl).hostname; } catch { /* keep raw */ }
      const liveEntry = this.models.getLiveEntry(provider);
      const count = liveEntry ? (liveEntry.chat.length || liveEntry.evaluation.length) : 0;
      const pState = this.providerStates.get(provider.id);
      if (pState?.loading) {
        sub.textContent = `${host} · Loading live models…`;
      } else if (liveEntry?.live && count > 0) {
        sub.textContent = `${host} · ${count} live models`;
      } else if (pState?.error) {
        sub.textContent = `${host} · Could not load models`;
      } else {
        sub.textContent = host;
      }
      meta.append(title, sub);

      const left = document.createElement('div');
      left.className = 'provider-left';
      left.append(icon, meta);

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
      removeBtn.className = 'text-button danger-text';
      removeBtn.textContent = 'Remove';
      removeBtn.addEventListener('click', () => this.removeProvider(provider.id));

      actions.append(badge, editBtn, removeBtn);
      row.append(left, actions);
      list.append(row);
    }
  }

  syncProviderSelects() {
    const hasProviders = this.providers.length > 0;
    if ($('expansionModel')) $('expansionModel').required = hasProviders;
    if ($('jevModel')) $('jevModel').required = hasProviders;
    for (const [selectId, selectedId] of [['llmProviderSelect', this.llmProviderId], ['evaluationProviderSelect', this.evaluationProviderId]]) {
      const select = $(selectId);
      if (!select) continue;
      select.replaceChildren();
      if (!this.providers.length) {
        const placeholder = document.createElement('option');
        placeholder.value = '';
        placeholder.textContent = 'Add a provider in step 1 first';
        placeholder.disabled = true;
        placeholder.selected = true;
        select.append(placeholder);
        select.disabled = true;
        continue;
      }
      select.disabled = false;
      for (const provider of this.providers) {
        const option = document.createElement('option');
        option.value = provider.id;
        option.textContent = provider.name;
        select.append(option);
      }
      select.value = this.providers.some(p => p.id === selectedId) ? selectedId : this.providers[0].id;
    }
  }

  updateEditorKeyHint() {
    const baseUrl = $('providerBaseUrl')?.value || '';
    const keyInput = $('providerApiKey');
    const hint = $('providerApiKeyHint');
    let isLocal = false;
    try { isLocal = isLocalHostname(new URL(baseUrl).hostname); } catch { /* ignore */ }
    if (keyInput) keyInput.placeholder = isLocal ? 'Optional for local servers' : 'API key for this provider';
    if (hint) hint.textContent = isLocal ? 'Local addresses can omit the key' : 'Required to fetch live models and run searches';
  }

  openEditor(provider = null, presetId = 'gemini') {
    const editor = $('providerEditor');
    if (!editor) return;
    this.editingProviderId = provider ? provider.id : null;
    $('providerEditorTitle').textContent = provider ? `Edit ${provider.name}` : 'New provider';
    const resolvedPreset = provider ? (PROVIDER_PRESETS[provider.preset] ? provider.preset : 'custom') : (PROVIDER_PRESETS[presetId] ? presetId : 'gemini');
    $('providerPreset').value = resolvedPreset;
    const preset = PROVIDER_PRESETS[resolvedPreset];
    $('providerName').value = provider ? provider.name : (resolvedPreset === 'custom' ? '' : preset.label);
    $('providerBaseUrl').value = provider ? provider.baseUrl : preset.baseUrl;
    $('providerApiKey').value = provider ? provider.apiKey : '';
    $('providerApiKeyPreview').classList.add('hidden');
    this.updateEditorKeyHint();
    editor.classList.remove('hidden');
    if (!provider && resolvedPreset !== 'custom') $('providerApiKey').focus();
    else $('providerName').focus();
  }

  closeEditor() {
    this.editingProviderId = null;
    $('providerEditor')?.classList.add('hidden');
    $('providerApiKeyPreview')?.classList.add('hidden');
  }

  async saveEditor() {
    $('settingsError').classList.add('hidden');
    let saved;
    try {
      const others = this.providers.filter(p => p.id !== this.editingProviderId);
      saved = sanitizeProvider({
        id: this.editingProviderId || '',
        name: $('providerName').value,
        preset: $('providerPreset').value,
        baseUrl: $('providerBaseUrl').value,
        apiKey: $('providerApiKey').value
      }, others, { requireKey: true });
    } catch (error) {
      $('settingsError').textContent = sanitizeError(error.message, [$('providerApiKey').value]);
      $('settingsError').classList.remove('hidden');
      return;
    }

    // Start permission request synchronously inside the click gesture before any await.
    const permReq = requestOrigins([originPattern(saved.baseUrl)]);
    try {
      await permReq;
    } catch {
      $('settingsError').textContent = 'Allow access to this provider to load live models and run searches.';
      $('settingsError').classList.remove('hidden');
      return;
    }

    if (this.editingProviderId) {
      const idx = this.providers.findIndex(p => p.id === this.editingProviderId);
      if (idx !== -1) this.providers[idx] = saved;
    } else {
      this.providers.push(saved);
    }

    const assignedLlm = !this.llmProviderId || !this.providers.some(p => p.id === this.llmProviderId);
    const assignedEval = !this.evaluationProviderId || !this.providers.some(p => p.id === this.evaluationProviderId);
    if (assignedLlm) this.llmProviderId = saved.id;
    if (assignedEval) {
      this.evaluationProviderId = saved.id;
      $('evaluationProtocol').value = PROVIDER_PRESETS[saved.preset]?.defaultProtocol || 'chat';
    }

    this.closeEditor();
    this.renderProviders();
    this.syncProviderSelects();
    this.syncModels();
    this.clearResults();
    await this.loadProviderModels(saved, { force: true, autoSelect: true });
  }

  async removeProvider(id) {
    this.providers = this.providers.filter(p => p.id !== id);
    this.providerStates.delete(id);
    await this.models.removeProviderCache(id);

    if (!this.providers.length) {
      this.llmProviderId = '';
      this.evaluationProviderId = '';
      if ($('expansionModel')) $('expansionModel').value = '';
      if ($('jevModel')) $('jevModel').value = '';
    } else {
      if (this.llmProviderId === id) this.llmProviderId = this.providers[0].id;
      if (this.evaluationProviderId === id) this.evaluationProviderId = this.providers[0].id;
    }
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

  read(currentLanguages, { allowEmpty = false } = {}) {
    const raw = Object.fromEntries(fields.filter(field => $(field)).map(field => [field, $(field).type === 'checkbox' ? $(field).checked : $(field).value]));
    raw.languages = currentLanguages || this.languages || 'pt,en';
    if (!parseLanguages(raw.languages).length) throw new Error('Select at least one search language.');
    if (!this.providers.length) {
      if (allowEmpty) {
        return normalizeSettings(applyProvidersToSettings({ ...raw, expansionModel: '', jevModel: '' }, [], '', ''));
      }
      throw new Error('Add at least one provider in step 1.');
    }
    if (!raw.expansionModel.trim() || /(^|\/)jev(?:-|$)/i.test(raw.expansionModel.trim())) throw new Error('Enter a chat model to generate searches.');
    if (!raw.jevModel.trim()) throw new Error('Enter the evaluation model.');
    const combined = applyProvidersToSettings(raw, this.providers, this.llmProviderId, this.evaluationProviderId);
    return normalizeSettings(combined);
  }

  getModelsForKind(kind) {
    const provider = this.getProvider(kind === 'llm' ? this.llmProviderId : this.evaluationProviderId);
    if (!provider) return { list: [], live: false, loading: false, error: '' };
    const protocol = kind === 'llm' ? 'chat' : $('evaluationProtocol').value;
    const pState = this.providerStates.get(provider.id) || {};
    const liveList = this.models.getLiveModels(provider, protocol);
    if (Array.isArray(liveList) && liveList.length) {
      const entry = this.models.getLiveEntry(provider);
      return { list: liveList, live: Boolean(entry?.live), loading: Boolean(pState.loading), error: pState.error || '' };
    }
    const baseUrl = this.effectiveBaseUrl(kind);
    const catalogList = modelsForConnection(this.models.catalog, baseUrl, protocol);
    return { list: catalogList, live: false, loading: Boolean(pState.loading), error: pState.error || '' };
  }

  syncModelMeta(kind, info) {
    const meta = $(`${kind}ModelsMeta`);
    if (!meta) return;
    meta.classList.remove('live', 'error');
    const provider = this.getProvider(kind === 'llm' ? this.llmProviderId : this.evaluationProviderId);
    if (!provider) {
      meta.textContent = '';
      return;
    }
    if (info.loading) {
      meta.textContent = 'Loading live models…';
      return;
    }
    if (info.error && !info.live) {
      meta.classList.add('error');
      meta.textContent = info.error;
      return;
    }
    if (info.live && info.list.length) {
      meta.classList.add('live');
      meta.textContent = `Live · ${info.list.length} models`;
      return;
    }
    if (info.list.length) {
      meta.textContent = `${info.list.length} catalog models`;
      return;
    }
    meta.textContent = 'Click refresh to load live models';
  }

  syncModels() {
    for (const kind of ['llm', 'evaluation']) {
      const input = $(kind === 'llm' ? 'expansionModel' : 'jevModel');
      const choice = $(`${kind}ModelChoice`);
      const info = this.getModelsForKind(kind);
      const custom = document.createElement('option');
      custom.value = '';
      custom.textContent = info.loading ? 'Loading live models…' : 'Custom name';
      choice.replaceChildren(custom);
      for (const model of info.list) {
        const option = document.createElement('option');
        option.value = model;
        option.textContent = model;
        choice.append(option);
      }
      choice.disabled = !this.providers.length;
      choice.value = info.list.includes(input.value) ? input.value : '';
      this.syncModelMeta(kind, info);
      this.syncModelNotice(kind, info);
    }
  }

  // Tells the user when a model is no longer listed by a provider whose list is live, and suggests one that is.
  syncModelNotice(kind, info = null) {
    const input = $(kind === 'llm' ? 'expansionModel' : 'jevModel');
    const notice = $(`${kind}ModelNotice`);
    if (!notice) return;
    const baseUrl = this.effectiveBaseUrl(kind);
    if (!baseUrl) {
      notice.classList.add('hidden');
      notice.textContent = '';
      return;
    }
    const resolved = info || this.getModelsForKind(kind);
    const liveModels = resolved.live ? resolved.list : null;
    const status = modelStatus(this.models.catalog, baseUrl, input.value.trim(), kind === 'llm' ? 'chat' : $('evaluationProtocol').value, Date.now(), liveModels);
    notice.classList.toggle('hidden', !status);
    notice.textContent = status ? `"${input.value.trim()}" is not listed by this provider. Consider switching to "${status.replacement}".` : '';
  }

  applyAutoModelSelection(providerId) {
    for (const [kind, currentProviderId, inputId] of [
      ['llm', this.llmProviderId, 'expansionModel'],
      ['evaluation', this.evaluationProviderId, 'jevModel']
    ]) {
      if (currentProviderId !== providerId) continue;
      const input = $(inputId);
      const info = this.getModelsForKind(kind);
      if (!info.list.length) continue;
      if (!input.value.trim() || !info.list.includes(input.value.trim())) {
        const provider = this.getProvider(providerId);
        const protocol = kind === 'llm' ? 'chat' : $('evaluationProtocol').value;
        const picked = pickDefaultModel(info.list, provider?.preset, protocol);
        if (picked) input.value = picked;
      }
    }
  }

  async loadProviderModels(provider, { force = false, autoSelect = false } = {}) {
    if (!provider) return { ok: false, error: 'No provider selected.' };
    if (!force && !this.models.isLiveStale(provider)) {
      if (autoSelect) this.applyAutoModelSelection(provider.id);
      this.syncModels();
      return { ok: true, entry: this.models.getLiveEntry(provider) };
    }
    this.providerStates.set(provider.id, { loading: true, error: '' });
    this.renderProviders();
    this.syncModels();
    try {
      const entry = await this.models.refreshProvider(provider);
      this.providerStates.set(provider.id, { loading: false, error: '' });
      if (autoSelect) this.applyAutoModelSelection(provider.id);
      this.renderProviders();
      this.syncModels();
      return { ok: true, entry };
    } catch (error) {
      const message = sanitizeError(error.message, [provider.apiKey]);
      this.providerStates.set(provider.id, { loading: false, error: message });
      this.renderProviders();
      this.syncModels();
      return { ok: false, error: message };
    }
  }

  async autoLoadPermittedProviders() {
    if (!this.providers.length) return;
    await Promise.all(this.providers.map(async provider => {
      if (!this.models.isLiveStale(provider)) return;
      let isPublicCatalog = false;
      try {
        const host = new URL(provider.baseUrl).hostname;
        isPublicCatalog = host === 'openrouter.ai' || host === 'api.typesafe.ai';
      } catch { /* ignore */ }
      const permitted = isPublicCatalog || await hasOriginPermission(originPattern(provider.baseUrl));
      if (permitted) await this.loadProviderModels(provider, { autoSelect: true });
    }));
  }

  async loadModels() {
    try {
      await this.models.load();
      this.syncModels();
    } catch {
      $('catalogStatus').textContent = 'You can type the model name';
    }
    if (this.models.needsRefresh) {
      this.models.refresh().then(() => this.syncModels()).catch(() => {});
    }
    await this.autoLoadPermittedProviders();
  }

  onViewOpen() {
    this.autoLoadPermittedProviders().catch(() => {});
  }

  async refreshModels(targetKinds = null) {
    const targets = targetKinds
      ? [...new Set(targetKinds.map(kind => this.getProvider(kind === 'llm' ? this.llmProviderId : this.evaluationProviderId)).filter(Boolean))]
      : [...this.providers];

    // Start permission request synchronously inside click handler before any await.
    const origins = targets.map(p => originPattern(p.baseUrl));
    const permReq = origins.length ? requestOrigins(origins) : Promise.resolve();

    $('refreshModels').disabled = true;
    if ($('refreshLlmModels')) $('refreshLlmModels').disabled = true;
    if ($('refreshEvaluationModels')) $('refreshEvaluationModels').disabled = true;
    $('catalogStatus').textContent = 'Refreshing live models…';

    try {
      await permReq;
      const tasks = targets.map(async provider => ({
        provider,
        result: await this.loadProviderModels(provider, { force: true, autoSelect: true })
      }));
      if (!targetKinds) {
        this.models.refresh().catch(() => {});
      }
      const outcomes = await Promise.all(tasks);
      if (!outcomes.length) {
        await this.models.refresh();
        this.syncModels();
        $('catalogStatus').textContent = 'Catalog updated';
        return;
      }
      const summary = outcomes.map(({ provider, result }) => {
        if (result.ok) {
          const count = result.entry.chat.length || result.entry.evaluation.length;
          return `${provider.name}: ${count}`;
        }
        return `${provider.name}: failed`;
      }).join(' · ');
      const failed = outcomes.filter(item => !item.result.ok);
      $('catalogStatus').textContent = failed.length ? `Partial update (${summary})` : `Live models updated (${summary})`;
    } catch (error) {
      $('catalogStatus').textContent = sanitizeError(error.message, targets.map(p => p.apiKey));
    } finally {
      $('refreshModels').disabled = false;
      if ($('refreshLlmModels')) $('refreshLlmModels').disabled = false;
      if ($('refreshEvaluationModels')) $('refreshEvaluationModels').disabled = false;
    }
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
    $('refreshLlmModels')?.addEventListener('click', () => this.refreshModels(['llm']));
    $('refreshEvaluationModels')?.addEventListener('click', () => this.refreshModels(['evaluation']));
    $('addProvider')?.addEventListener('click', () => this.openEditor(null, 'gemini'));
    $('cancelProviderEdit')?.addEventListener('click', () => this.closeEditor());
    $('saveProviderEdit')?.addEventListener('click', () => this.saveEditor());
    $('providerPreset')?.addEventListener('change', () => {
      const preset = PROVIDER_PRESETS[$('providerPreset').value];
      if (!preset) return;
      if (!this.editingProviderId || !$('providerName').value.trim()) $('providerName').value = preset.label;
      if (preset.baseUrl) $('providerBaseUrl').value = preset.baseUrl;
      this.updateEditorKeyHint();
    });
    $('providerBaseUrl')?.addEventListener('input', () => this.updateEditorKeyHint());

    $('llmProviderSelect')?.addEventListener('change', async () => {
      this.llmProviderId = $('llmProviderSelect').value;
      const provider = this.getProvider(this.llmProviderId);
      this.applyAutoModelSelection(this.llmProviderId);
      this.syncModels();
      this.clearResults();
      if (provider && this.models.isLiveStale(provider)) {
        let isOpenRouter = false;
        try { isOpenRouter = new URL(provider.baseUrl).hostname === 'openrouter.ai'; } catch { /* ignore */ }
        if (isOpenRouter || await hasOriginPermission(originPattern(provider.baseUrl))) {
          await this.loadProviderModels(provider, { autoSelect: true });
        }
      }
    });

    $('evaluationProviderSelect')?.addEventListener('change', async () => {
      this.evaluationProviderId = $('evaluationProviderSelect').value;
      const provider = this.getProvider(this.evaluationProviderId);
      const preset = PROVIDER_PRESETS[provider?.preset];
      if (preset?.defaultProtocol) $('evaluationProtocol').value = preset.defaultProtocol;
      this.applyAutoModelSelection(this.evaluationProviderId);
      this.syncModels();
      this.clearResults();
      if (provider && this.models.isLiveStale(provider)) {
        let isOpenRouter = false;
        try { isOpenRouter = new URL(provider.baseUrl).hostname === 'openrouter.ai'; } catch { /* ignore */ }
        if (isOpenRouter || await hasOriginPermission(originPattern(provider.baseUrl))) {
          await this.loadProviderModels(provider, { autoSelect: true });
        }
      }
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
