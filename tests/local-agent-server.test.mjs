import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AGENT_IDS,
  parseAgentModel,
  messagesToPrompt,
  buildAgentInvocation,
  createLocalAgentServer
} from '../scripts/local-agent-server.mjs';
import { LLM_PRESETS, EVALUATION_PRESETS, LOCAL_AGENTS_URL, LOCAL_AGENT_MODELS } from '../core/connections.js';
import { modelsForConnection, inferEvaluationProtocol } from '../core/models.js';

test('local presets and model catalog expose all 5 local agents', () => {
  assert.equal(LLM_PRESETS.local.baseUrl, LOCAL_AGENTS_URL);
  assert.equal(EVALUATION_PRESETS.local.baseUrl, LOCAL_AGENTS_URL);
  assert.equal(EVALUATION_PRESETS.local.protocol, 'chat');
  assert.deepEqual(modelsForConnection(null, LOCAL_AGENTS_URL, 'chat'), [...LOCAL_AGENT_MODELS]);
  assert.equal(inferEvaluationProtocol(null, LOCAL_AGENTS_URL, 'codex'), 'chat');
  assert.deepEqual(AGENT_IDS, ['codex', 'claude', 'opencode', 'pi', 'agy']);
});

test('parseAgentModel handles default, explicit agent, and agent:model', () => {
  assert.deepEqual(parseAgentModel(''), { agent: 'codex', model: '' });
  assert.deepEqual(parseAgentModel('claude'), { agent: 'claude', model: '' });
  assert.deepEqual(parseAgentModel('Codex:gpt-5-mini'), { agent: 'codex', model: 'gpt-5-mini' });
  assert.throws(() => parseAgentModel('unknown-cli'), /Unknown local agent/);
});

test('messagesToPrompt converts single and multi-message payloads', () => {
  assert.equal(messagesToPrompt([{ role: 'user', content: 'hello' }]), 'hello');
  assert.equal(
    messagesToPrompt([{ role: 'system', content: 'be concise' }, { role: 'user', content: 'hi' }]),
    '[SYSTEM]\nbe concise\n\n[USER]\nhi'
  );
  assert.throws(() => messagesToPrompt([]), /non-empty/);
});

test('buildAgentInvocation uses safe non-interactive flags for all 5 CLIs', () => {
  const codex = buildAgentInvocation('codex', 'hi', { model: 'gpt-5', outputFile: '/tmp/out.txt' });
  assert.deepEqual(codex.args, ['exec', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only', '-m', 'gpt-5', '-o', '/tmp/out.txt', '-']);
  assert.equal(codex.stdin, 'hi');
  assert.equal(codex.readOutputFile, true);

  const claude = buildAgentInvocation('claude', 'hi', { model: 'sonnet' });
  assert.deepEqual(claude.args, ['-p', '--no-session-persistence', '--tools', '', '--output-format', 'text', '--model', 'sonnet']);
  assert.equal(claude.stdin, 'hi');

  const opencode = buildAgentInvocation('opencode', 'hi', { model: 'provider/model' });
  assert.deepEqual(opencode.args, ['run', '--archived', '--format', 'default', '-m', 'provider/model', '--', 'hi']);

  const pi = buildAgentInvocation('pi', 'hi', { model: 'claude' });
  assert.deepEqual(pi.args, ['-p', '--no-session', '--no-tools', '--model', 'claude', '--', 'hi']);

  const agy = buildAgentInvocation('agy', 'hi', { model: 'gemini' });
  assert.deepEqual(agy.args, ['-p', '--no-server', '--disable-slash-commands', '--output-format', 'text', '--model', 'gemini', 'hi']);
});

test('local agent server serves /health, /v1/models, and /v1/chat/completions', async () => {
  const server = createLocalAgentServer({
    listAgents: () => [
      { id: 'codex', label: 'Codex CLI', available: true, path: '/usr/bin/codex' },
      { id: 'claude', label: 'Claude Code', available: false, path: null }
    ],
    runAgent: async ({ agent, model, prompt }) => JSON.stringify({ agent, model, prompt })
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    const health = await fetch(`${base}/health`).then(r => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.agents.length, 2);

    const models = await fetch(`${base}/v1/models`).then(r => r.json());
    assert.deepEqual(models.data.map(m => m.id), ['codex']);

    const completion = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'codex:gpt-5-mini', messages: [{ role: 'user', content: 'ping' }] })
    }).then(r => r.json());
    assert.equal(completion.object, 'chat.completion');
    assert.deepEqual(JSON.parse(completion.choices[0].message.content), {
      agent: 'codex',
      model: 'gpt-5-mini',
      prompt: 'ping'
    });

    const bad = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'nope', messages: [{ role: 'user', content: 'ping' }] })
    });
    assert.equal(bad.status, 400);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
