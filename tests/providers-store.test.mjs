import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ensureProviders,
  applyProvidersToSettings,
  resolveProviderBaseUrl,
  sanitizeProvider
} from '../core/providers-store.js';
import { LLM_PRESETS, EVALUATION_PRESETS } from '../core/connections.js';
import { normalizeSettings } from '../core/search.js';

test('ensureProviders deduplicates shared OpenRouter key into a single reusable provider', () => {
  const result = ensureProviders({
    llmBaseUrl: LLM_PRESETS.openrouter.baseUrl,
    llmApiKey: 'sk-or-v1-shared-key-123456',
    evaluationBaseUrl: EVALUATION_PRESETS.openrouter.baseUrl,
    evaluationApiKey: 'sk-or-v1-shared-key-123456'
  });
  assert.equal(result.providers.length, 1);
  assert.equal(result.providers[0].preset, 'openrouter');
  assert.equal(result.llmProviderId, result.evaluationProviderId);
});

test('resolveProviderBaseUrl maps OpenRouter /api/v1 to /api/alpha for decisions evaluation', () => {
  const provider = { id: 'openrouter', name: 'OpenRouter', preset: 'openrouter', baseUrl: LLM_PRESETS.openrouter.baseUrl, apiKey: 'sk-or-v1-abc' };
  assert.equal(resolveProviderBaseUrl(provider, 'llm', 'chat'), LLM_PRESETS.openrouter.baseUrl);
  assert.equal(resolveProviderBaseUrl(provider, 'evaluation', 'decisions'), EVALUATION_PRESETS.openrouter.baseUrl);
  assert.equal(resolveProviderBaseUrl(provider, 'evaluation', 'chat'), LLM_PRESETS.openrouter.baseUrl);
});

test('applyProvidersToSettings and normalizeSettings keep flat fields synced', () => {
  const p1 = sanitizeProvider({ name: 'My OpenRouter', preset: 'openrouter', baseUrl: LLM_PRESETS.openrouter.baseUrl, apiKey: 'sk-or-v1-1234567890123' });
  const merged = applyProvidersToSettings(
    { evaluationProtocol: 'decisions', expansionModel: 'openai/gpt-5-mini', jevModel: 'perplexity/pplx-decider-v1.1-27b' },
    [p1],
    p1.id,
    p1.id
  );
  const normalized = normalizeSettings(merged);
  assert.equal(normalized.providers.length, 1);
  assert.equal(normalized.llmBaseUrl, LLM_PRESETS.openrouter.baseUrl);
  assert.equal(normalized.llmApiKey, 'sk-or-v1-1234567890123');
  assert.equal(normalized.evaluationBaseUrl, EVALUATION_PRESETS.openrouter.baseUrl);
  assert.equal(normalized.evaluationApiKey, 'sk-or-v1-1234567890123');
});
