import { endpointUrl, isLocalHostname, normalizeBaseUrl, sanitizeError } from './connections.js';

export const MODEL_CATALOG_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
export const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';
const REQUIRED_PROVIDERS = ['openai', 'groq', 'deepseek', 'openrouter', 'typesafe'];
const CATALOG_PROVIDERS = [...REQUIRED_PROVIDERS, 'anthropic', 'gemini'];
const HOSTS = {
  'api.openai.com': 'openai',
  'api.anthropic.com': 'anthropic',
  'generativelanguage.googleapis.com': 'gemini',
  'api.groq.com': 'groq',
  'api.deepseek.com': 'deepseek',
  'openrouter.ai': 'openrouter',
  'api.typesafe.ai': 'typesafe'
};
const DAY = 86400000;
const LIVE_TTL = 60 * 60 * 1000;
const LIVE_STORAGE_KEY = 'liveProviderModels';
const MAX_BYTES = 8 * 1024 * 1024;
const NON_CHAT_PATTERN = /(?:^|[-/_])(embedding|embed|rerank|moderation|whisper|tts|dall-e|imagen|veo|sora|lyria|aqa|babbage|davinci|transcribe|realtime|speech|gpt-image|chatgpt-image|image-generation|image-preview|native-audio|audio-preview|robotics)(?:$|[-/._0-9])/i;

const validId = id => typeof id === 'string' && /^~?[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,199}$/.test(id) && !id.startsWith('ft:');
const validDate = date => typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date));
const active = (row, now) => !row.deprecatedOn || row.deprecatedOn > new Date(now).toISOString().slice(0, 10);

export const isChatModelId = id => validId(id) && !NON_CHAT_PATTERN.test(id) && !/(^|\/)jev(?:-|$)/i.test(id);

export const CURATED_DECISIONS_MODELS = Object.freeze([
  'perplexity/pplx-decider-v1.1-27b',
  'openai/gpt-6-luna-decisions',
  'typesafe/jev-1.13'
]);

export const CURATED_EVALUATION_MODELS = Object.freeze({
  openrouter: CURATED_DECISIONS_MODELS,
  typesafe: ['jev-latest', 'jev-1.13.0']
});

export function parseModelCatalog(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid model catalog.');
  const maps = Object.fromEntries(CATALOG_PROVIDERS.map(provider => [provider, new Map()]));
  for (const [key, metadata] of Object.entries(raw)) {
    const provider = metadata?.litellm_provider;
    if (!CATALOG_PROVIDERS.includes(provider) || !['chat', 'evaluation'].includes(metadata.mode)) continue;
    if (metadata.mode === 'chat' && Array.isArray(metadata.supported_endpoints) && metadata.supported_endpoints.length && !metadata.supported_endpoints.some(endpoint => /(?:^|\/)chat\/completions$/.test(endpoint))) continue;
    // Strip the LiteLLM routing prefix only; provider model namespaces stay intact.
    const id = key.startsWith(`${provider}/`) ? key.slice(provider.length + 1) : key;
    if (!validId(id)) continue;
    if (metadata.mode === 'chat' && /(^|\/)jev(?:-|$)/i.test(id)) continue;
    const row = { id, mode: metadata.mode };
    if (validDate(metadata.deprecation_date)) row.deprecatedOn = metadata.deprecation_date;
    if (!active(row, now)) continue;
    const previous = maps[provider].get(id);
    if (!previous || (previous.deprecatedOn && (!row.deprecatedOn || row.deprecatedOn > previous.deprecatedOn))) maps[provider].set(id, row);
  }
  const foundAny = Object.values(maps).some(map => map.size > 0);
  if (!foundAny) throw new Error('Catalog has no compatible models.');
  for (const [provider, models] of Object.entries(CURATED_EVALUATION_MODELS)) {
    if (!maps[provider]) continue;
    for (const id of models) {
      if (!maps[provider].has(id)) {
        maps[provider].set(id, { id, mode: 'evaluation' });
      }
    }
  }
  const providers = Object.fromEntries(CATALOG_PROVIDERS.map(provider => [provider, [...maps[provider].values()].sort((a, b) => a.id.localeCompare(b.id, 'en'))]));
  return { version: 2, fetchedAt: now, providers };
}

// OpenRouter lists its own models. Text models serve generation (chat); decision models serve evaluation.
export function parseOpenRouterModels(raw, now = Date.now()) {
  if (!Array.isArray(raw?.data)) throw new Error('Invalid OpenRouter model list.');
  const rows = [];
  for (const model of raw.data) {
    const id = model?.id;
    if (!validId(id)) continue;
    const outputs = Array.isArray(model.architecture?.output_modalities) ? model.architecture.output_modalities : [];
    const modes = [];
    if (outputs.includes('text') && !/(^|\/)jev(?:-|$)/i.test(id)) modes.push('chat');
    if (outputs.includes('decisions')) modes.push('evaluation');
    for (const mode of modes) {
      const row = { id, mode };
      if (validDate(model.expiration_date)) row.deprecatedOn = model.expiration_date;
      if (active(row, now)) rows.push(row);
    }
  }
  return rows;
}

function validSnapshot(value) {
  return value?.version === 2 && Number.isFinite(value.fetchedAt) && value.fetchedAt >= 0 &&
    REQUIRED_PROVIDERS.every(provider => Array.isArray(value.providers?.[provider]) && value.providers[provider].length <= 2500 &&
      value.providers[provider].every(row => validId(row?.id) && ['chat', 'evaluation'].includes(row.mode) && (!row.deprecatedOn || validDate(row.deprecatedOn)))) &&
    REQUIRED_PROVIDERS.some(provider => value.providers[provider].length > 0);
}

function parseGenericModelList(raw, { requireGenerateContent = false } = {}) {
  const list = Array.isArray(raw?.data) ? raw.data : Array.isArray(raw?.models) ? raw.models : [];
  const ids = new Set();
  for (const item of list) {
    if (requireGenerateContent && Array.isArray(item?.supportedGenerationMethods) && !item.supportedGenerationMethods.includes('generateContent')) {
      continue;
    }
    const rawId = typeof item === 'string' ? item : item?.id || item?.name || '';
    const id = String(rawId).replace(/^models\//, '').trim();
    if (isChatModelId(id)) ids.add(id);
  }
  return [...ids].sort((a, b) => a.localeCompare(b, 'en'));
}

export function pickDefaultModel(models, preset = '', protocol = 'chat') {
  if (!Array.isArray(models) || !models.length) return '';
  if (protocol === 'decisions' && preset === 'openrouter') {
    for (const candidate of ['~perplexity/pplx-decider-latest:free', 'perplexity/pplx-decider-v1.3:free', '~perplexity/pplx-decider-latest', 'perplexity/pplx-decider-v1.1-27b']) {
      if (models.includes(candidate)) return candidate;
    }
    return models[0];
  }
  if (protocol === 'systemone' && preset === 'typesafe') {
    return models.includes('jev-latest') ? 'jev-latest' : models[0];
  }
  if (preset === 'gemini') {
    if (models.includes('gemini-2.5-flash')) return 'gemini-2.5-flash';
    const flashes = models.filter(id => /^gemini-.*flash/i.test(id) && !/lite|exp|thinking/i.test(id)).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
    if (flashes.length) return flashes[0];
    const anyGemini = models.find(id => /^gemini-/i.test(id));
    return anyGemini || models[0];
  }
  if (preset === 'openai') {
    for (const candidate of ['gpt-5-mini', 'gpt-4.1-mini', 'gpt-4o-mini']) {
      if (models.includes(candidate)) return candidate;
    }
    return models[0];
  }
  if (preset === 'anthropic') {
    if (models.includes('claude-haiku-4-5')) return 'claude-haiku-4-5';
    const haikuOrSonnet = models.filter(id => /^claude-.*(haiku|sonnet)/i.test(id)).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
    return haikuOrSonnet[0] || models[0];
  }
  return models[0];
}

export function modelsForConnection(catalog, baseUrl, protocol = 'chat', now = Date.now()) {
  let provider;
  try { provider = HOSTS[new URL(baseUrl).hostname]; } catch { return []; }
  const mode = protocol === 'chat' ? 'chat' : 'evaluation';
  const list = (catalog?.providers?.[provider] || []).filter(row => row.mode === mode && active(row, now)).map(row => row.id);
  if (!list.length && CURATED_EVALUATION_MODELS[provider] && mode === 'evaluation') {
    return [...CURATED_EVALUATION_MODELS[provider]];
  }
  return list;
}

// Returns the call format a catalog model needs, or null when the catalog cannot tell.
export function inferEvaluationProtocol(catalog, baseUrl, modelId) {
  let provider;
  try { provider = HOSTS[new URL(baseUrl).hostname]; } catch { return null; }
  if (provider === 'typesafe') return /(^|\/)jev(?:-|$)/i.test(modelId) ? 'systemone' : null;
  const row = (catalog?.providers?.[provider] || []).find(item => item.id === modelId);
  if (!row) return null;
  if (provider === 'openrouter') return row.mode === 'evaluation' ? 'decisions' : 'chat';
  return 'chat';
}

// Returns a replacement when a live provider list no longer includes the model; otherwise null.
// LiteLLM rows can lag behind, so they never trigger this.
export function modelStatus(catalog, baseUrl, modelId, protocol = 'chat', now = Date.now(), liveModels = null) {
  if (!modelId) return null;
  if (Array.isArray(liveModels) && liveModels.length) {
    return liveModels.includes(modelId) ? null : { replacement: liveModels[0] };
  }
  let provider;
  try { provider = HOSTS[new URL(baseUrl).hostname]; } catch { return null; }
  if (!catalog?.liveProviders?.includes(provider)) return null;
  const list = modelsForConnection(catalog, baseUrl, protocol, now);
  if (!list.length || list.includes(modelId)) return null;
  return { replacement: list[0] };
}

async function readJson(response, secrets = []) {
  if (!response.ok) {
    let message = `HTTP ${response.status}`;
    try {
      const payload = await response.json();
      message = payload?.error?.message || payload?.message || response.statusText || message;
    } catch { /* keep HTTP status */ }
    const error = new Error(sanitizeError(`Could not load models: ${message}`, secrets));
    error.status = response.status;
    throw error;
  }
  if (Number(response.headers?.get?.('content-length')) > MAX_BYTES) throw new Error('Model list exceeds the size limit.');
  const reader = response.body?.getReader?.();
  if (!reader) return response.json();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) { await reader.cancel(); throw new Error('Model list exceeds the size limit.'); }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return JSON.parse(text);
  } finally { reader.releaseLock(); }
}

export async function fetchLiveProviderModels(provider, { fetchImpl = fetch, signal, now = Date.now } = {}) {
  const baseUrl = normalizeBaseUrl(provider?.baseUrl);
  const parsed = new URL(baseUrl);
  const host = parsed.hostname;
  const apiKey = String(provider?.apiKey || '').trim();
  const timeout = AbortSignal.timeout(15000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const options = headers => ({
    method: 'GET',
    headers,
    credentials: 'omit',
    redirect: 'error',
    signal: requestSignal
  });

  if (host === 'openrouter.ai') {
    const pages = await Promise.all(['text', 'decisions'].map(async modality =>
      readJson(await fetchImpl(`${OPENROUTER_MODELS_URL}?output_modalities=${modality}`, options({})))
    ));
    const rows = parseOpenRouterModels({ data: pages.flatMap(page => page.data || []) }, now());
    const chat = [...new Set(rows.filter(row => row.mode === 'chat').map(row => row.id))].sort((a, b) => a.localeCompare(b, 'en'));
    const evaluation = [...new Set(rows.filter(row => row.mode === 'evaluation').map(row => row.id))].sort((a, b) => a.localeCompare(b, 'en'));
    return { chat, evaluation, live: true, fetchedAt: now() };
  }

  if (host === 'api.typesafe.ai') {
    const raw = await readJson(await fetchImpl(`${OPENROUTER_MODELS_URL}?output_modalities=decisions`, options({})));
    const rows = parseOpenRouterModels(raw, now());
    const evaluation = [...new Set(
      rows
        .filter(row => row.mode === 'evaluation' && /^~?typesafe\//i.test(row.id))
        .map(row => row.id.replace(/^~?typesafe\//i, ''))
    )].sort((a, b) => a.localeCompare(b, 'en'));
    return { chat: [], evaluation, live: true, fetchedAt: now() };
  }

  if (host === 'api.anthropic.com') {
    if (!apiKey) throw new Error('Enter an access key to load live models.');
    const raw = await readJson(await fetchImpl('https://api.anthropic.com/v1/models?limit=100', options({
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true'
    })), [apiKey]);
    const ids = parseGenericModelList(raw);
    return { chat: ids, evaluation: ids, live: true, fetchedAt: now() };
  }

  if (host === 'generativelanguage.googleapis.com') {
    if (!apiKey) throw new Error('Enter an access key to load live models.');
    const isOpenAiCompat = /\/openai(?:\/|$)/.test(parsed.pathname);
    const headers = isOpenAiCompat ? { Authorization: `Bearer ${apiKey}` } : { 'x-goog-api-key': apiKey };
    const raw = await readJson(await fetchImpl(endpointUrl(baseUrl, 'models'), options(headers)), [apiKey]);
    const ids = parseGenericModelList(raw, { requireGenerateContent: Array.isArray(raw?.models) && !Array.isArray(raw?.data) });
    return { chat: ids, evaluation: ids, live: true, fetchedAt: now() };
  }

  if (!apiKey && !isLocalHostname(host)) {
    throw new Error('Enter an access key to load live models.');
  }
  const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
  const raw = await readJson(await fetchImpl(endpointUrl(baseUrl, 'models'), options(headers)), [apiKey]);
  const ids = parseGenericModelList(raw);
  return { chat: ids, evaluation: ids, live: true, fetchedAt: now() };
}

const providerCacheKey = provider => `${provider?.id || ''}::${String(provider?.baseUrl || '').trim().replace(/\/+$/, '')}`;

export class ModelCatalog {
  constructor({ fetchImpl = fetch, storage = globalThis.chrome?.storage.local, now = Date.now } = {}) {
    this.fetchImpl = (...args) => fetchImpl(...args);
    this.storage = storage;
    this.now = now;
    this.catalog = null;
    this.needsRefresh = true;
    this.pending = null;
    this.liveModels = new Map();
  }

  async load() {
    let stored = {};
    try { stored = (await this.storage?.get(['modelCatalog', LIVE_STORAGE_KEY])) || {}; } catch { /* Local fallback below. */ }
    const cachedLive = stored[LIVE_STORAGE_KEY];
    if (cachedLive && typeof cachedLive === 'object' && !Array.isArray(cachedLive)) {
      for (const [key, entry] of Object.entries(cachedLive)) {
        if (entry && Array.isArray(entry.chat) && Array.isArray(entry.evaluation) && Number.isFinite(entry.fetchedAt)) {
          this.liveModels.set(key, entry);
        }
      }
    }
    const cached = stored.modelCatalog;
    if (validSnapshot(cached) && cached.fetchedAt <= this.now() + 300000) {
      this.catalog = cached;
      this.needsRefresh = this.now() - cached.fetchedAt >= DAY;
      return this.catalog;
    }
    const bundled = await readJson(await this.fetchImpl(new URL('../assets/model-catalog.json', import.meta.url).href));
    if (!validSnapshot(bundled)) throw new Error('Invalid local catalog.');
    this.catalog = bundled;
    return this.catalog;
  }

  getLiveEntry(provider) {
    if (!provider?.baseUrl) return null;
    return this.liveModels.get(providerCacheKey(provider)) || null;
  }

  getLiveModels(provider, protocol = 'chat') {
    const entry = this.getLiveEntry(provider);
    if (!entry) return null;
    const list = protocol === 'chat' ? entry.chat : entry.evaluation;
    return Array.isArray(list) ? list : null;
  }

  isLiveStale(provider) {
    const entry = this.getLiveEntry(provider);
    if (!entry) return true;
    return this.now() - entry.fetchedAt >= LIVE_TTL;
  }

  async persistLiveCache() {
    try {
      await this.storage?.set({ [LIVE_STORAGE_KEY]: Object.fromEntries(this.liveModels.entries()) });
    } catch { /* In-memory cache still works for this session. */ }
  }

  async refreshProvider(provider, { signal } = {}) {
    const entry = await fetchLiveProviderModels(provider, { fetchImpl: this.fetchImpl, signal, now: this.now });
    this.liveModels.set(providerCacheKey(provider), entry);
    await this.persistLiveCache();
    return entry;
  }

  async removeProviderCache(providerId) {
    const prefix = `${providerId}::`;
    let changed = false;
    for (const key of [...this.liveModels.keys()]) {
      if (key.startsWith(prefix)) {
        this.liveModels.delete(key);
        changed = true;
      }
    }
    if (changed) await this.persistLiveCache();
  }

  // Replaces the LiteLLM rows for OpenRouter. If the OpenRouter list fails, the LiteLLM rows stay.
  async addOpenRouterModels(catalog) {
    try {
      // The default list has text models only, so decision models are requested separately.
      const pages = await Promise.all(['text', 'decisions'].map(async modality => readJson(await this.fetchImpl(`${OPENROUTER_MODELS_URL}?output_modalities=${modality}`, { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(15000) }))));
      const rows = parseOpenRouterModels({ data: pages.flatMap(page => page.data || []) }, this.now());
      const byKey = new Map(rows.map(row => [`${row.mode}:${row.id}`, row]));
      catalog.providers.openrouter = [...byKey.values()].sort((a, b) => a.id.localeCompare(b.id, 'en'));
      catalog.liveProviders = ['openrouter'];
    } catch { /* Keep the LiteLLM rows for OpenRouter. */ }
  }

  refresh() {
    if (this.pending) return this.pending;
    this.pending = (async () => {
      const response = await this.fetchImpl(MODEL_CATALOG_URL, { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(15000) });
      const catalog = parseModelCatalog(await readJson(response), this.now());
      await this.addOpenRouterModels(catalog);
      this.catalog = catalog;
      this.needsRefresh = false;
      try { await this.storage?.set({ modelCatalog: catalog }); } catch { /* Fresh list still works for this panel. */ }
      return catalog;
    })().finally(() => { this.pending = null; });
    return this.pending;
  }
}
