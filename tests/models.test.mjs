import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseModelCatalog,
  modelsForConnection,
  ModelCatalog,
  modelStatus,
  fetchLiveProviderModels,
  pickDefaultModel,
  isChatModelId
} from '../core/models.js';

const now = Date.parse('2026-10-02T12:00:00Z');
const raw = {
  'gpt-5-mini': { litellm_provider: 'openai', mode: 'chat' },
  'openai/gpt-5-mini': { litellm_provider: 'openai', mode: 'chat' },
  'groq/openai/gpt-oss-120b': { litellm_provider: 'groq', mode: 'chat' },
  'deepseek/deepseek-chat': { litellm_provider: 'deepseek', mode: 'chat' },
  'openrouter/google/gemini-2.5-flash': { litellm_provider: 'openrouter', mode: 'chat' },
  'openrouter/typesafe/jev-1.13': { litellm_provider: 'openrouter', mode: 'evaluation' },
  'openrouter/typesafe/jev-router': { litellm_provider: 'openrouter', mode: 'chat' },
  'typesafe/jev-latest': { litellm_provider: 'typesafe', mode: 'evaluation' },
  'text-embedding-3-small': { litellm_provider: 'openai', mode: 'embedding' },
  'responses-only': { litellm_provider: 'openai', mode: 'chat', supported_endpoints: ['/v1/responses'] },
  'retired': { litellm_provider: 'openai', mode: 'chat', deprecation_date: '2026-01-01' },
  'future': { litellm_provider: 'openai', mode: 'chat', deprecation_date: '2026-10-10' },
  'ft:gpt-4o': { litellm_provider: 'openai', mode: 'chat' }
};
const snapshot = () => parseModelCatalog(raw, now);

test('catalog filters by provider and format and removes only the LiteLLM prefix', () => {
  const catalog = snapshot();
  assert.deepEqual(modelsForConnection(catalog, 'https://api.groq.com/openai/v1', 'chat', now), ['openai/gpt-oss-120b']);
  assert.deepEqual(modelsForConnection(catalog, 'https://api.deepseek.com/v1', 'chat', now), ['deepseek-chat']);
  assert.deepEqual(modelsForConnection(catalog, 'https://openrouter.ai/api/v1', 'chat', now), ['google/gemini-2.5-flash']);
  assert.deepEqual(modelsForConnection(catalog, 'https://openrouter.ai/api/alpha', 'decisions', now), ['openai/gpt-6-luna-decisions', 'perplexity/pplx-decider-v1.1-27b', 'typesafe/jev-1.13']);
  assert.deepEqual(modelsForConnection(catalog, 'https://api.typesafe.ai', 'systemone', now), ['jev-1.13.0', 'jev-latest']);
});

test('suggestions exclude incompatible and expired models without restricting custom names', () => {
  assert.deepEqual(modelsForConnection(snapshot(), 'https://api.openai.com/v1', 'chat', now), ['future', 'gpt-5-mini']);
  assert.deepEqual(modelsForConnection(snapshot(), 'https://api.openai.com/v1', 'chat', now + 10 * 86400000), ['gpt-5-mini']);
  assert.deepEqual(modelsForConnection(snapshot(), 'https://custom.example/v1', 'chat', now), []);
  assert.throws(() => parseModelCatalog({ sample_spec: {} }, now), /catalog/i);
});

test('refresh sends no credentials and saves only the compact catalog', async () => {
  const writes = [];
  const service = new ModelCatalog({ now: () => now, storage: { get: async () => ({}), set: async value => writes.push(value) }, fetchImpl: async (url, options) => {
    assert.equal(url, 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers?.Authorization, undefined);
    return new Response(JSON.stringify(raw));
  } });
  const catalog = await service.refresh();
  assert.equal(catalog.fetchedAt, now);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].modelCatalog.version, 2);
  assert.equal(JSON.stringify(writes).includes('supported_endpoints'), false);
});

test('the local catalog works offline and an invalid refresh keeps the previous list', async () => {
  const service = new ModelCatalog({ now: () => now, storage: { get: async () => ({}), set: async () => {} }, fetchImpl: async url => {
    if (url.startsWith('file:')) return new Response(JSON.stringify(snapshot()));
    throw new Error('offline');
  } });
  await service.load();
  assert.equal(service.needsRefresh, true);
  await assert.rejects(service.refresh(), /offline/);
  assert.deepEqual(modelsForConnection(service.catalog, 'https://api.groq.com/openai/v1', 'chat', now), ['openai/gpt-oss-120b']);
});

test('a recent cache avoids downloading again and an invalid cache falls back to the bundled copy', async () => {
  let calls = 0;
  const cached = { ...snapshot(), fetchedAt: now - 1000 };
  const service = new ModelCatalog({ now: () => now, storage: { get: async () => ({ modelCatalog: cached }) }, fetchImpl: async () => { calls++; throw new Error('should not download'); } });
  await service.load();
  assert.equal(calls, 0);
  assert.equal(service.needsRefresh, false);
  const broken = new ModelCatalog({ now: () => now, storage: { get: async () => ({ modelCatalog: { version: 1, fetchedAt: now, providers: {} } }) }, fetchImpl: async () => new Response(JSON.stringify(snapshot())) });
  await broken.load();
  assert.equal(broken.needsRefresh, true);
  assert.equal(broken.catalog.providers.groq.length, 1);
});

test('an invalid, oversized or model-less download does not replace the cache', async () => {
  for (const response of [new Response('{}'), new Response('not JSON'), new Response('{}', { status: 503 }), new Response('{}', { headers: { 'content-length': '10000000' } })]) {
    let written = false;
    const service = new ModelCatalog({ now: () => now, storage: { set: async () => { written = true; } }, fetchImpl: async () => response });
    service.catalog = snapshot();
    await assert.rejects(service.refresh());
    assert.equal(written, false);
    assert.equal(service.catalog.providers.groq.length, 1);
  }
});

test('fetch is called without binding this to the catalog instance', async () => {
  const service = new ModelCatalog({ storage: { set: async () => {} }, now: () => now, fetchImpl: function () {
    assert.equal(this, undefined);
    return Promise.resolve(new Response(JSON.stringify(raw)));
  } });
  await service.refresh();
});

test('OpenRouter loads text models for generation and decision models for evaluation', async () => {
  const requested = [];
  const service = new ModelCatalog({ now: () => now, storage: { set: async () => {} }, fetchImpl: async url => {
    const modality = new URL(url).searchParams.get('output_modalities');
    if (modality) requested.push(modality);
    if (!modality) return new Response(JSON.stringify(raw));
    const data = modality === 'decisions'
      ? [{ id: 'nace-ai/drex-v2.0', architecture: { output_modalities: ['decisions'] } }]
      : [{ id: 'google/gemini-2.5-flash', architecture: { output_modalities: ['text'] } }];
    return new Response(JSON.stringify({ data }));
  } });
  const catalog = await service.refresh();
  assert.deepEqual(requested.sort(), ['decisions', 'text']);
  assert.ok(modelsForConnection(catalog, 'https://openrouter.ai/api/alpha', 'decisions', now).includes('nace-ai/drex-v2.0'));
  assert.ok(modelsForConnection(catalog, 'https://openrouter.ai/api/v1', 'chat', now).includes('google/gemini-2.5-flash'));
});

test('live provider lists flag a model they no longer include and suggest a replacement', () => {
  const live = { ...snapshot(), liveProviders: ['openrouter'] };
  live.providers.openrouter = [{ id: 'google/gemini-2.5-flash', mode: 'chat' }];
  assert.deepEqual(modelStatus(live, 'https://openrouter.ai/api/v1', 'retired/model', 'chat', now), { replacement: 'google/gemini-2.5-flash' });
  assert.equal(modelStatus(live, 'https://openrouter.ai/api/v1', 'google/gemini-2.5-flash', 'chat', now), null);
  assert.equal(modelStatus(snapshot(), 'https://api.openai.com/v1', 'anything', 'chat', now), null);
  assert.deepEqual(modelStatus(snapshot(), 'https://generativelanguage.googleapis.com/v1beta/openai', 'old-gemini', 'chat', now, ['gemini-3-pro']), { replacement: 'gemini-3-pro' });
});

test('isChatModelId excludes embeddings, image, audio, and fine-tune models', () => {
  assert.equal(isChatModelId('gemini-2.5-flash'), true);
  assert.equal(isChatModelId('claude-sonnet-4-5'), true);
  assert.equal(isChatModelId('gpt-5-mini'), true);
  assert.equal(isChatModelId('text-embedding-004'), false);
  assert.equal(isChatModelId('imagen-3.0-generate-002'), false);
  assert.equal(isChatModelId('whisper-1'), false);
  assert.equal(isChatModelId('tts-1'), false);
  assert.equal(isChatModelId('dall-e-3'), false);
  assert.equal(isChatModelId('omni-moderation-latest'), false);
  assert.equal(isChatModelId('ft:gpt-4o-mini'), false);
});

test('fetchLiveProviderModels fetches Gemini OpenAI-compat models and strips models/ prefix', async () => {
  const result = await fetchLiveProviderModels(
    { id: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', apiKey: 'AIzaTestKey123456' },
    {
      now: () => now,
      fetchImpl: async (url, options) => {
        assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/openai/models');
        assert.equal(options.headers.Authorization, 'Bearer AIzaTestKey123456');
        return new Response(JSON.stringify({
          data: [
            { id: 'models/gemini-2.5-flash' },
            { id: 'models/gemini-3-pro' },
            { id: 'models/text-embedding-004' },
            { id: 'models/imagen-3.0-generate-002' }
          ]
        }));
      }
    }
  );
  assert.equal(result.live, true);
  assert.deepEqual(result.chat, ['gemini-2.5-flash', 'gemini-3-pro']);
  assert.deepEqual(result.evaluation, ['gemini-2.5-flash', 'gemini-3-pro']);
});

test('fetchLiveProviderModels fetches Gemini native models and requires generateContent', async () => {
  const result = await fetchLiveProviderModels(
    { id: 'gemini-native', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'AIzaTestKey123456' },
    {
      now: () => now,
      fetchImpl: async (url, options) => {
        assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/models');
        assert.equal(options.headers['x-goog-api-key'], 'AIzaTestKey123456');
        return new Response(JSON.stringify({
          models: [
            { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] }
          ]
        }));
      }
    }
  );
  assert.deepEqual(result.chat, ['gemini-2.5-pro']);
});

test('fetchLiveProviderModels sends Anthropic headers and parses live Claude models', async () => {
  const result = await fetchLiveProviderModels(
    { id: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', apiKey: 'sk-ant-test-1234567890' },
    {
      now: () => now,
      fetchImpl: async (url, options) => {
        assert.equal(url, 'https://api.anthropic.com/v1/models?limit=100');
        assert.equal(options.headers['x-api-key'], 'sk-ant-test-1234567890');
        assert.equal(options.headers['anthropic-version'], '2023-06-01');
        return new Response(JSON.stringify({
          data: [{ id: 'claude-sonnet-4-5' }, { id: 'claude-haiku-4-5' }]
        }));
      }
    }
  );
  assert.deepEqual(result.chat, ['claude-haiku-4-5', 'claude-sonnet-4-5']);
});

test('fetchLiveProviderModels fetches OpenAI and local Ollama models without key', async () => {
  const openai = await fetchLiveProviderModels(
    { id: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test-1234567890' },
    {
      now: () => now,
      fetchImpl: async (url, options) => {
        assert.equal(url, 'https://api.openai.com/v1/models');
        assert.equal(options.headers.Authorization, 'Bearer sk-test-1234567890');
        return new Response(JSON.stringify({
          data: [{ id: 'gpt-5-mini' }, { id: 'text-embedding-3-small' }, { id: 'whisper-1' }, { id: 'dall-e-3' }]
        }));
      }
    }
  );
  assert.deepEqual(openai.chat, ['gpt-5-mini']);

  const local = await fetchLiveProviderModels(
    { id: 'ollama', baseUrl: 'http://localhost:11434/v1', apiKey: '' },
    {
      now: () => now,
      fetchImpl: async (url, options) => {
        assert.equal(url, 'http://localhost:11434/v1/models');
        assert.equal(options.headers.Authorization, undefined);
        return new Response(JSON.stringify({ data: [{ id: 'llama3.3:latest' }] }));
      }
    }
  );
  assert.deepEqual(local.chat, ['llama3.3:latest']);
});

test('pickDefaultModel selects from live list instead of stale hardcoded IDs', () => {
  assert.equal(pickDefaultModel(['gemini-3-flash', 'gemini-3-pro'], 'gemini', 'chat'), 'gemini-3-flash');
  assert.equal(pickDefaultModel(['gemini-2.5-pro', 'gemini-2.5-flash'], 'gemini', 'chat'), 'gemini-2.5-flash');
  assert.equal(pickDefaultModel(['claude-opus-4-6', 'claude-haiku-4-6'], 'anthropic', 'chat'), 'claude-haiku-4-6');
  assert.equal(pickDefaultModel(['gpt-4o-mini', 'gpt-5-mini'], 'openai', 'chat'), 'gpt-5-mini');
  assert.equal(pickDefaultModel(['custom-a', 'custom-b'], 'custom', 'chat'), 'custom-a');
  assert.equal(pickDefaultModel([], 'gemini', 'chat'), '');
});

test('ModelCatalog.refreshProvider caches live models and removes them on delete', async () => {
  const store = {};
  const storage = {
    get: async keys => {
      const out = {};
      for (const k of (Array.isArray(keys) ? keys : [keys])) if (k in store) out[k] = store[k];
      return out;
    },
    set: async values => { Object.assign(store, values); }
  };
  const provider = { id: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', apiKey: 'AIzaTest123456' };
  const service = new ModelCatalog({
    storage,
    now: () => now,
    fetchImpl: async () => new Response(JSON.stringify({ data: [{ id: 'models/gemini-3-flash' }] }))
  });
  await service.refreshProvider(provider);
  assert.deepEqual(service.getLiveModels(provider, 'chat'), ['gemini-3-flash']);
  assert.equal(service.isLiveStale(provider), false);
  await service.removeProviderCache('gemini');
  assert.equal(service.getLiveModels(provider, 'chat'), null);
});

test('fetchLiveProviderModels fetches OpenRouter and TypeSafe decision models live without hardcoded stale IDs', async () => {
  const openrouter = await fetchLiveProviderModels(
    { id: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', apiKey: '' },
    {
      now: () => now,
      fetchImpl: async url => {
        const modality = new URL(url).searchParams.get('output_modalities');
        const data = modality === 'decisions'
          ? [
              { id: 'typesafe/jev-1.16', architecture: { output_modalities: ['decisions'] } },
              { id: '~typesafe/jev-latest', architecture: { output_modalities: ['decisions'] } },
              { id: 'perplexity/pplx-decider-v1.3:free', architecture: { output_modalities: ['decisions'] } }
            ]
          : [{ id: 'google/gemini-2.5-flash', architecture: { output_modalities: ['text'] } }];
        return new Response(JSON.stringify({ data }));
      }
    }
  );
  assert.equal(openrouter.live, true);
  assert.deepEqual(openrouter.evaluation, ['~typesafe/jev-latest', 'perplexity/pplx-decider-v1.3:free', 'typesafe/jev-1.16']);
  assert.equal(openrouter.evaluation.includes('perplexity/pplx-decider-v1.1-27b'), false);

  const typesafe = await fetchLiveProviderModels(
    { id: 'typesafe', baseUrl: 'https://api.typesafe.ai', apiKey: '' },
    {
      now: () => now,
      fetchImpl: async url => {
        assert.equal(url, 'https://openrouter.ai/api/v1/models?output_modalities=decisions');
        return new Response(JSON.stringify({
          data: [
            { id: 'typesafe/jev-1.16', architecture: { output_modalities: ['decisions'] } },
            { id: 'typesafe/jev-1.14', architecture: { output_modalities: ['decisions'] } },
            { id: '~typesafe/jev-latest', architecture: { output_modalities: ['decisions'] } },
            { id: 'google/gemini-decision-2', architecture: { output_modalities: ['decisions'] } }
          ]
        }));
      }
    }
  );
  assert.equal(typesafe.live, true);
  assert.deepEqual(typesafe.evaluation, ['jev-1.14', 'jev-1.16', 'jev-latest']);
});
