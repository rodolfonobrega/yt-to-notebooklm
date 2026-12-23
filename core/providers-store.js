import { LLM_PRESETS, EVALUATION_PRESETS, normalizeBaseUrl } from './connections.js';

export const PROVIDER_PRESETS = Object.freeze({
  openai: {
    label: 'OpenAI',
    baseUrl: LLM_PRESETS.openai.baseUrl,
    defaultChatModel: LLM_PRESETS.openai.model,
    defaultEvaluationModel: LLM_PRESETS.openai.model,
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
  anthropic: {
    label: 'Anthropic',
    baseUrl: LLM_PRESETS.anthropic.baseUrl,
    defaultChatModel: LLM_PRESETS.anthropic.model,
    defaultEvaluationModel: LLM_PRESETS.anthropic.model,
    defaultProtocol: 'chat'
  },
  gemini: {
    label: 'Gemini',
    baseUrl: LLM_PRESETS.gemini.baseUrl,
    defaultChatModel: LLM_PRESETS.gemini.model,
    defaultEvaluationModel: LLM_PRESETS.gemini.model,
    defaultProtocol: 'chat'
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

export function sanitizeProvider(raw, existing = []) {
  const preset = PROVIDER_PRESETS[raw?.preset] ? raw.preset : detectPresetFromUrl(raw?.baseUrl);
  const name = String(raw?.name || PROVIDER_PRESETS[preset]?.label || 'Custom provider').trim().slice(0, 60);
  const baseUrl = normalizeBaseUrl(raw?.baseUrl || PROVIDER_PRESETS[preset]?.baseUrl);
  const apiKey = String(raw?.apiKey || '').trim();
  const id = String(raw?.id || '').trim() || slugifyProviderId(name, existing);
  return { id, name, preset, baseUrl, apiKey };
}

/**
 * Migrate flat llmBaseUrl/llmApiKey + evaluationBaseUrl/evaluationApiKey into a
 * deduplicated reusable providers list while preserving explicit providers when present.
 */
export function ensureProviders(settings = {}) {
  let providers = [];
  if (Array.isArray(settings.providers) && settings.providers.length) {
    providers = settings.providers
      .filter(p => p && typeof p.baseUrl === 'string' && p.baseUrl.trim())
      .map(p => {
        try { return sanitizeProvider(p, providers); }
        catch { return null; }
      })
      .filter(Boolean);
  }

  const findMatching = (baseUrl, apiKey) => {
    const targetOrigin = originOf(baseUrl);
    const cleanKey = String(apiKey || '').trim();
    return providers.find(p => originOf(p.baseUrl) === targetOrigin && p.apiKey === cleanKey);
  };

  let llmProviderId = settings.llmProviderId && providers.some(p => p.id === settings.llmProviderId)
    ? settings.llmProviderId
    : '';
  let evaluationProviderId = settings.evaluationProviderId && providers.some(p => p.id === settings.evaluationProviderId)
    ? settings.evaluationProviderId
    : '';

  if (!llmProviderId) {
    const llmBase = settings.llmBaseUrl || LLM_PRESETS.openai.baseUrl;
    const llmKey = String(settings.llmApiKey || '').trim();
    let match = findMatching(llmBase, llmKey);
    if (!match) {
      const preset = detectPresetFromUrl(llmBase);
      const base = preset === 'openrouter' ? LLM_PRESETS.openrouter.baseUrl : llmBase;
      match = sanitizeProvider({ name: PROVIDER_PRESETS[preset]?.label || 'Custom provider', preset, baseUrl: base, apiKey: llmKey }, providers);
      providers.push(match);
    }
    llmProviderId = match.id;
  }

  if (!evaluationProviderId) {
    const evalBase = settings.evaluationBaseUrl || EVALUATION_PRESETS.openrouter.baseUrl;
    const evalKey = String(settings.evaluationApiKey || '').trim();
    let match = findMatching(evalBase, evalKey);
    if (!match) {
      const preset = detectPresetFromUrl(evalBase);
      const base = preset === 'openrouter' ? LLM_PRESETS.openrouter.baseUrl : evalBase;
      match = sanitizeProvider({ name: PROVIDER_PRESETS[preset]?.label || 'Custom provider', preset, baseUrl: base, apiKey: evalKey }, providers);
      providers.push(match);
    }
    evaluationProviderId = match.id;
  }

  return { providers, llmProviderId, evaluationProviderId };
}

/**
 * Sync flat connection fields (llmBaseUrl/llmApiKey, evaluationBaseUrl/evaluationApiKey)
 * from the selected reusable providers so core/providers.js and diagnostics stay unchanged.
 */
export function applyProvidersToSettings(settings, providers, llmProviderId, evaluationProviderId) {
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
