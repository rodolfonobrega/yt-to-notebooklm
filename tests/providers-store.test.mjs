import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ensureProviders,
  applyProvidersToSettings,
  resolveProviderBaseUrl,
  sanitizeProvider
} from '../core/providers-store.js';
import { LLM_PRESETS, EVALUATION_PRESETS, requiredApiOrigins } from '../core/connections.js';
import { normalizeSettings } from '../core/search.js';

test('fresh install returns zero providers (no ghost empty-key providers)', () => {
  const result = ensureProviders({});
  assert.deepEqual(result, { providers: [], llmProviderId: '', evaluationProviderId: '' });
});

test('ensureProviders purges empty-key cloud ghost providers while keeping local servers', () => {
  const result = ensureProviders({
    providers: [
      { id: 'openai', name: 'OpenAI', preset: 'openai', baseUrl: LLM_PRESETS.openai.baseUrl, apiKey: '' },
      { id: 'openrouter', name: 'OpenRouter', preset: 'openrouter', baseUrl: LLM_PRESETS.openrouter.baseUrl, apiKey: '   ' },
      { id: 'local', name: 'Ollama', preset: 'custom', baseUrl: 'http://localhost:11434/v1', apiKey: '' }
    ],
    llmProviderId: 'openai',
    evaluationProviderId: 'openrouter'
  });
  assert.equal(result.providers.length, 1);
  assert.equal(result.providers[0].id, 'local');
  assert.equal(result.llmProviderId, 'local');
  assert.equal(result.evaluationProviderId, 'local');
});

test('sanitizeProvider enforces API keys for cloud URLs when requireKey is true, but allows localhost', () => {
  assert.throws(
    () => sanitizeProvider({ name: 'Gemini', preset: 'gemini', baseUrl: LLM_PRESETS.gemini.baseUrl, apiKey: '' }, [], { requireKey: true }),
    /access key/i
  );
  const local = sanitizeProvider({ name: 'Ollama', preset: 'custom', baseUrl: 'http://127.0.0.1:11434/v1', apiKey: '' }, [], { requireKey: true });
  assert.equal(local.baseUrl, 'http://127.0.0.1:11434/v1');
  assert.equal(local.apiKey, '');
});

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

test('applyProvidersToSettings and normalizeSettings handle empty providers cleanly', () => {
  const empty = applyProvidersToSettings({ evaluationProtocol: 'chat' }, [], '', '');
  const normalized = normalizeSettings(empty);
  assert.deepEqual(normalized.providers, []);
  assert.equal(normalized.llmBaseUrl, '');
  assert.equal(normalized.llmApiKey, '');
  assert.equal(normalized.evaluationBaseUrl, '');
  assert.equal(normalized.evaluationApiKey, '');
  assert.deepEqual(requiredApiOrigins(normalized), []);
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
