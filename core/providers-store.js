import { LLM_PRESETS, EVALUATION_PRESETS, isLocalHostname, normalizeBaseUrl } from './connections.js';

export const PROVIDER_PRESETS = Object.freeze({
  gemini: {
    label: 'Gemini',
    baseUrl: LLM_PRESETS.gemini.baseUrl,
    defaultChatModel: '',
    defaultEvaluationModel: '',
    defaultProtocol: 'chat'
  },
  openai: {
    label: 'OpenAI',
    baseUrl: LLM_PRESETS.openai.baseUrl,
    defaultChatModel: LLM_PRESETS.openai.model,
    defaultEvaluationModel: LLM_PRESETS.openai.model,
    defaultProtocol: 'chat'
  },
  anthropic: {
    label: 'Anthropic',
    baseUrl: LLM_PRESETS.anthropic.baseUrl,
    defaultChatModel: '',
    defaultEvaluationModel: '',
    defaultProtocol: 'chat'
  },
  openrouter: {
    label: 'OpenRouter',
    baseUrl: LLM_PRESETS.openrouter.baseUrl,
    evaluationBaseUrl: EVALUATION_PRESETS.openrouter.baseUrl,
    defaultChatModel: LLM_PRESETS.openrouter.model,
    defaultEvaluationModel: EVALUATION_PRESETS.openrouter.model,
    defaultProtocol: 'decisions'
  },
  groq: {
    label: 'Groq',
    baseUrl: LLM_PRESETS.groq.baseUrl,
    defaultChatModel: LLM_PRESETS.groq.model,
    defaultEvaluationModel: LLM_PRESETS.groq.model,
    defaultProtocol: 'chat'
  },
  deepseek: {
    label: 'DeepSeek',
    baseUrl: LLM_PRESETS.deepseek.baseUrl,
    defaultChatModel: LLM_PRESETS.deepseek.model,
    defaultEvaluationModel: LLM_PRESETS.deepseek.model,
    defaultProtocol: 'chat'
  },
  typesafe: {
    label: 'TypeSafe',
    baseUrl: EVALUATION_PRESETS.typesafe.baseUrl,
    defaultChatModel: '',
    defaultEvaluationModel: EVALUATION_PRESETS.typesafe.model,
    defaultProtocol: 'systemone'
  },
  custom: {
    label: 'Custom',
    baseUrl: '',
    defaultChatModel: '',
    defaultEvaluationModel: '',
    defaultProtocol: 'chat'
  }
});

export function slugifyProviderId(name, existing = []) {
  const base = String(name || 'provider')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'provider';
  const taken = new Set(existing.map(item => item?.id));
  if (!taken.has(base)) return base;
  let i = 2;
  while (taken.has(`${base}-${i}`)) i++;
  return `${base}-${i}`;
}

export function detectPresetFromUrl(baseUrl) {
  const clean = String(baseUrl || '').trim().replace(/\/+$/, '');
  for (const [id, preset] of Object.entries(PROVIDER_PRESETS)) {
    if (id === 'custom') continue;
    if (clean === preset.baseUrl || (preset.evaluationBaseUrl && clean === preset.evaluationBaseUrl)) {
      return id;
    }
  }
  return 'custom';
}

function originOf(url) {
  try { return new URL(url).origin; } catch { return String(url || '').trim(); }
}

function isConfiguredProvider(baseUrl, apiKey) {
  if (String(apiKey || '').trim().length > 0) return true;
  try { return isLocalHostname(new URL(baseUrl).hostname); }
  catch { return false; }
}

/**
 * Resolve the effective base URL for a given role ('llm' or 'evaluation').
 * OpenRouter uses /api/v1 for chat and /api/alpha for decisions.
 */
export function resolveProviderBaseUrl(provider, kind = 'llm', protocol = 'chat') {
  const base = String(provider?.baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) return '';
  if (kind === 'evaluation' && protocol === 'decisions' && base === LLM_PRESETS.openrouter.baseUrl) {
    return EVALUATION_PRESETS.openrouter.baseUrl;
  }
  if (kind === 'llm' && base === EVALUATION_PRESETS.openrouter.baseUrl) {
    return LLM_PRESETS.openrouter.baseUrl;
  }
  return base;
}

export function sanitizeProvider(raw, existing = [], { requireKey = false } = {}) {
  const preset = PROVIDER_PRESETS[raw?.preset] ? raw.preset : detectPresetFromUrl(raw?.baseUrl);
  const name = String(raw?.name || PROVIDER_PRESETS[preset]?.label || 'Custom provider').trim().slice(0, 60);
  const baseUrl = normalizeBaseUrl(raw?.baseUrl || PROVIDER_PRESETS[preset]?.baseUrl);
  const apiKey = String(raw?.apiKey || '').trim();
  let isLocal = false;
  try { isLocal = isLocalHostname(new URL(baseUrl).hostname); } catch { /* handled by normalizeBaseUrl */ }
  if (requireKey && !isLocal && !apiKey) {
    throw new Error('Enter an access key for this provider. Only local URLs can omit the key.');
  }
  const id = String(raw?.id || '').trim() || slugifyProviderId(name, existing);
  return { id, name, preset, baseUrl, apiKey };
}

/**
 * Return configured reusable providers only. Never invents empty-key ghost providers.
 * When settings.providers is absent, migrates legacy flat keys if they are configured.
 */
export function ensureProviders(settings = {}) {
  if (Array.isArray(settings.providers)) {
    const providers = [];
    for (const raw of settings.providers) {
      if (!raw || typeof raw.baseUrl !== 'string' || !raw.baseUrl.trim()) continue;
      try {
        const sanitized = sanitizeProvider(raw, providers);
        if (isConfiguredProvider(sanitized.baseUrl, sanitized.apiKey)) {
          providers.push(sanitized);
        }
      } catch { /* ignore invalid entries */ }
    }
    const llmProviderId = settings.llmProviderId && providers.some(p => p.id === settings.llmProviderId)
      ? settings.llmProviderId
      : (providers[0]?.id || '');
    const evaluationProviderId = settings.evaluationProviderId && providers.some(p => p.id === settings.evaluationProviderId)
      ? settings.evaluationProviderId
      : (providers[0]?.id || '');
    return { providers, llmProviderId, evaluationProviderId };
  }

  const providers = [];
  const findMatching = (baseUrl, apiKey) => {
    const targetOrigin = originOf(baseUrl);
    const cleanKey = String(apiKey || '').trim();
    return providers.find(p => originOf(p.baseUrl) === targetOrigin && p.apiKey === cleanKey);
  };

  let llmProviderId = '';
  const llmBase = String(settings.llmBaseUrl || '').trim();
  const llmKey = String(settings.llmApiKey || '').trim();
  if (llmBase && isConfiguredProvider(llmBase, llmKey)) {
    try {
      const preset = detectPresetFromUrl(llmBase);
      const base = preset === 'openrouter' ? LLM_PRESETS.openrouter.baseUrl : llmBase;
      const entry = sanitizeProvider({ name: PROVIDER_PRESETS[preset]?.label || 'Custom provider', preset, baseUrl: base, apiKey: llmKey }, providers);
      providers.push(entry);
      llmProviderId = entry.id;
    } catch { /* ignore invalid legacy URL */ }
  }

  let evaluationProviderId = '';
  const evalBase = String(settings.evaluationBaseUrl || '').trim();
  const evalKey = String(settings.evaluationApiKey || '').trim();
  if (evalBase && isConfiguredProvider(evalBase, evalKey)) {
    try {
      let match = findMatching(evalBase, evalKey);
      if (!match) {
        const preset = detectPresetFromUrl(evalBase);
        const base = preset === 'openrouter' ? LLM_PRESETS.openrouter.baseUrl : evalBase;
        match = sanitizeProvider({ name: PROVIDER_PRESETS[preset]?.label || 'Custom provider', preset, baseUrl: base, apiKey: evalKey }, providers);
        providers.push(match);
      }
      evaluationProviderId = match.id;
    } catch { /* ignore invalid legacy URL */ }
  }

  return { providers, llmProviderId, evaluationProviderId };
}

/**
 * Sync flat connection fields (llmBaseUrl/llmApiKey, evaluationBaseUrl/evaluationApiKey)
 * from the selected reusable providers so core/providers.js and diagnostics stay unchanged.
 */
export function applyProvidersToSettings(settings, providers, llmProviderId, evaluationProviderId) {
  if (!Array.isArray(providers) || !providers.length) {
    return {
      ...settings,
      providers: [],
      llmProviderId: '',
      evaluationProviderId: '',
      llmBaseUrl: '',
      llmApiKey: '',
      evaluationBaseUrl: '',
      evaluationApiKey: ''
    };
  }
  const llm = providers.find(p => p.id === llmProviderId) || providers[0];
  const evaluation = providers.find(p => p.id === evaluationProviderId) || providers[0];
  const protocol = ['decisions', 'systemone', 'chat'].includes(settings.evaluationProtocol)
    ? settings.evaluationProtocol
    : 'decisions';
  return {
    ...settings,
    providers,
    llmProviderId: llm?.id || '',
    evaluationProviderId: evaluation?.id || '',
    llmBaseUrl: resolveProviderBaseUrl(llm, 'llm', 'chat'),
    llmApiKey: llm?.apiKey || '',
    evaluationBaseUrl: resolveProviderBaseUrl(evaluation, 'evaluation', protocol),
    evaluationApiKey: evaluation?.apiKey || ''
  };
}
