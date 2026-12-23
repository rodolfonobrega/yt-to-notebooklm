#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 4319;
export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_CONCURRENCY = 2;
export const MAX_BODY_BYTES = 2 * 1024 * 1024;

export const AGENT_DEFS = Object.freeze({
  codex: {
    id: 'codex',
    label: 'Codex CLI',
    bin: 'codex',
    description: 'OpenAI Codex CLI (local, read-only, ephemeral)'
  },
  claude: {
    id: 'claude',
    label: 'Claude Code',
    bin: 'claude',
    description: 'Anthropic Claude Code CLI (local, no tools, ephemeral)'
  },
  opencode: {
    id: 'opencode',
    label: 'OpenCode',
    bin: 'opencode',
    description: 'OpenCode CLI (local, archived run)'
  },
  pi: {
    id: 'pi',
    label: 'Pi',
    bin: 'pi',
    description: 'Pi coding assistant CLI (local, no tools, ephemeral)'
  },
  agy: {
    id: 'agy',
    label: 'Antigravity (agy)',
    bin: 'agy',
    description: 'Antigravity CLI (local, print mode, no server)'
  }
});

export const AGENT_IDS = Object.freeze(Object.keys(AGENT_DEFS));

function extraSearchDirs() {
  const home = os.homedir();
  return [
    path.join(home, '.local', 'bin'),
    path.join(home, '.opencode', 'bin'),
    path.join(home, '.npm-global', 'bin'),
    '/usr/local/bin'
  ];
}

export function resolveExecutable(bin, env = process.env) {
  const pathDirs = String(env.PATH || '').split(path.delimiter).filter(Boolean);
  const dirs = [...new Set([...pathDirs, ...extraSearchDirs()])];
  const exts = process.platform === 'win32' ? ['.cmd', '.exe', '.bat', ''] : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${bin}${ext}`);
      try {
        fs.accessSync(candidate, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // continue searching
      }
    }
  }
  return null;
}

export function getVersion(executable) {
  try {
    const result = spawnSync(executable, ['--version'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const line = `${result.stdout || ''}\n${result.stderr || ''}`.split(/\r?\n/).find(l => l.trim());
    return line ? line.trim().slice(0, 120) : '';
  } catch {
    return '';
  }
}

export function detectAgents({ includeVersion = false, env = process.env } = {}) {
  return AGENT_IDS.map(id => {
    const def = AGENT_DEFS[id];
    const executable = resolveExecutable(def.bin, env);
    const info = {
      id: def.id,
      label: def.label,
      description: def.description,
      available: Boolean(executable),
      path: executable
    };
    if (includeVersion && executable) info.version = getVersion(executable);
    return info;
  });
}

/**
 * Parse a model string like "codex" or "codex:gpt-5-mini" or "claude:sonnet".
 */
export function parseAgentModel(rawModel) {
  const value = String(rawModel || '').trim();
  if (!value) return { agent: 'codex', model: '' };
  const sep = value.indexOf(':');
  const agent = (sep === -1 ? value : value.slice(0, sep)).trim().toLowerCase();
  const model = sep === -1 ? '' : value.slice(sep + 1).trim();
  if (!AGENT_DEFS[agent]) {
    throw new Error(`Unknown local agent "${agent}". Choose one of: ${AGENT_IDS.join(', ')}.`);
  }
  return { agent, model };
}

export function messagesToPrompt(messages) {
  if (!Array.isArray(messages) || !messages.length) {
    throw new Error('Request must include a non-empty "messages" array.');
  }
  if (messages.length === 1 && typeof messages[0]?.content === 'string') {
    return messages[0].content;
  }
  return messages.map(msg => {
    const role = String(msg?.role || 'user').toUpperCase();
    const content = Array.isArray(msg?.content)
      ? msg.content.map(part => (typeof part === 'string' ? part : part?.text || '')).join('\n')
      : String(msg?.content || '');
    return `[${role}]\n${content}`;
  }).join('\n\n');
}

/**
 * Build safe non-interactive CLI invocation for each supported local agent.
 */
export function buildAgentInvocation(agent, prompt, { model = '', outputFile = '' } = {}) {
  const text = String(prompt || '');
  switch (agent) {
    case 'codex': {
      const args = ['exec', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only'];
      if (model) args.push('-m', model);
      if (outputFile) args.push('-o', outputFile);
      args.push('-');
      return { args, stdin: text, readOutputFile: Boolean(outputFile) };
    }
    case 'claude': {
      const args = ['-p', '--no-session-persistence', '--tools', '', '--output-format', 'text'];
      if (model) args.push('--model', model);
      return { args, stdin: text, readOutputFile: false };
    }
    case 'opencode': {
      const args = ['run', '--archived', '--format', 'default'];
      if (model) args.push('-m', model);
      args.push('--', text);
      return { args, stdin: '', readOutputFile: false };
    }
    case 'pi': {
      const args = ['-p', '--no-session', '--no-tools'];
      if (model) args.push('--model', model);
      args.push('--', text);
      return { args, stdin: '', readOutputFile: false };
    }
    case 'agy': {
      const args = ['-p', '--no-server', '--disable-slash-commands', '--output-format', 'text'];
      if (model) args.push('--model', model);
      args.push(text);
      return { args, stdin: '', readOutputFile: false };
    }
    default:
      throw new Error(`Unsupported local agent: ${agent}`);
  }
}

function defaultRunAgent({ agent, model, prompt, signal, timeoutMs = DEFAULT_TIMEOUT_MS, env = process.env }) {
  const def = AGENT_DEFS[agent];
  const executable = resolveExecutable(def.bin, env);
  if (!executable) {
    const error = new Error(`Local agent "${agent}" (${def.bin}) is not installed or not in PATH.`);
    error.status = 404;
    return Promise.reject(error);
  }

  let tempDir = '';
  let outputFile = '';
  if (agent === 'codex') {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-nb-codex-'));
    outputFile = path.join(tempDir, 'last-message.txt');
  }

  const cleanup = () => {
    if (tempDir) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  };

  const invocation = buildAgentInvocation(agent, prompt, { model, outputFile });

  return new Promise((resolve, reject) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let child;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      cleanup();
      if (err) reject(err);
      else resolve(value);
    };

    const onAbort = () => {
      try { child?.kill('SIGTERM'); } catch { /* ignore */ }
      const error = new Error('Request aborted by client.');
      error.status = 499;
      finish(error);
    };

    const timer = setTimeout(() => {
      try { child?.kill('SIGTERM'); } catch { /* ignore */ }
      const error = new Error(`Local agent "${agent}" timed out after ${Math.round(timeoutMs / 1000)}s.`);
      error.status = 504;
      finish(error);
    }, timeoutMs);

    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      child = spawn(executable, invocation.args, {
        env,
        cwd: os.tmpdir(),
        stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch (error) {
      finish(error);
      return;
    }

    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.on('error', err => finish(err));
    child.on('close', code => {
      let text = '';
      if (invocation.readOutputFile && outputFile && fs.existsSync(outputFile)) {
        try { text = fs.readFileSync(outputFile, 'utf8').trim(); } catch { /* fallback to stdout */ }
      }
      if (!text) text = stdout.trim();
      if (code !== 0) {
        const detail = stderr.trim() || text || `Exit code ${code}`;
        const error = new Error(`${def.label} failed: ${detail.slice(0, 400)}`);
        error.status = 502;
        finish(error);
        return;
      }
      if (!text) {
        const error = new Error(`${def.label} returned empty output.`);
        error.status = 502;
        finish(error);
        return;
      }
      finish(null, text);
    });

    if (invocation.stdin) child.stdin.write(invocation.stdin);
    child.stdin.end();
  });
}

function createSemaphore(limit) {
  let active = 0;
  const queue = [];
  const next = () => {
    while (active < limit && queue.length) {
      active++;
      const resolve = queue.shift();
      resolve(() => { active--; next(); });
    }
  };
  return signal => new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('Request aborted.')); return; }
    const entry = release => {
      signal?.removeEventListener('abort', onAbort);
      resolve(release);
    };
    const onAbort = () => {
      const idx = queue.indexOf(entry);
      if (idx !== -1) queue.splice(idx, 1);
      reject(new Error('Request aborted.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    queue.push(entry);
    next();
  });
}

function isAllowedOrigin(origin) {
  if (!origin) return false;
  return origin.startsWith('chrome-extension://')
    || origin.startsWith('http://localhost')
    || origin.startsWith('http://127.0.0.1');
}

function setCors(req, res) {
  const origin = req.headers.origin;
  if (isAllowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  } else if (!origin) {
    res.setHeader('Access-Control-Allow-Origin', 'http://127.0.0.1');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        const error = new Error('Request body too large.');
        error.status = 413;
        reject(error);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export function createLocalAgentServer({
  runAgent = defaultRunAgent,
  listAgents = detectAgents,
  concurrency = DEFAULT_CONCURRENCY,
  timeoutMs = DEFAULT_TIMEOUT_MS
} = {}) {
  const acquire = createSemaphore(Math.max(1, Number(concurrency) || DEFAULT_CONCURRENCY));

  return http.createServer(async (req, res) => {
    setCors(req, res);
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === 'GET' && url.pathname === '/health') {
      const agents = listAgents({ includeVersion: url.searchParams.get('versions') === '1' });
      sendJson(res, 200, { ok: true, service: 'yt-to-notebooklm-local-agents', agents });
      return;
    }

    if (req.method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/models')) {
      const agents = listAgents().filter(a => a.available);
      sendJson(res, 200, {
        object: 'list',
        data: agents.map(a => ({
          id: a.id,
          object: 'model',
          created: 0,
          owned_by: 'local-cli'
        }))
      });
      return;
    }

    if (req.method === 'POST' && (url.pathname === '/v1/chat/completions' || url.pathname === '/chat/completions')) {
      const controller = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) controller.abort();
      });

      let payload;
      try {
        const raw = await readBody(req);
        payload = JSON.parse(raw || '{}');
      } catch (error) {
        sendJson(res, error.status || 400, { error: { message: error.message || 'Invalid JSON body.' } });
        return;
      }

      let target;
      let prompt;
      try {
        target = parseAgentModel(payload.model);
        prompt = messagesToPrompt(payload.messages);
      } catch (error) {
        sendJson(res, 400, { error: { message: error.message } });
        return;
      }

      let release;
      try {
        release = await acquire(controller.signal);
        const content = await runAgent({
          agent: target.agent,
          model: target.model,
          prompt,
          signal: controller.signal,
          timeoutMs
        });
        sendJson(res, 200, {
          id: `local-${target.agent}-${Date.now()}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: payload.model || target.agent,
          choices: [{
            index: 0,
            message: { role: 'assistant', content },
            finish_reason: 'stop'
          }]
        });
      } catch (error) {
        if (!res.writableEnded) {
          sendJson(res, error.status || 500, { error: { message: error.message || 'Local agent failed.' } });
        }
      } finally {
        release?.();
      }
      return;
    }

    sendJson(res, 404, { error: { message: `Not found: ${req.method} ${url.pathname}` } });
  });
}

function parseCliArgs(argv) {
  const args = { host: DEFAULT_HOST, port: DEFAULT_PORT, concurrency: DEFAULT_CONCURRENCY, timeoutMs: DEFAULT_TIMEOUT_MS };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--port' && argv[i + 1]) args.port = Number(argv[++i]);
    else if (token === '--host' && argv[i + 1]) args.host = argv[++i];
    else if (token === '--concurrency' && argv[i + 1]) args.concurrency = Number(argv[++i]);
    else if (token === '--timeout' && argv[i + 1]) args.timeoutMs = Number(argv[++i]) * 1000;
  }
  if (process.env.PORT) args.port = Number(process.env.PORT);
  if (process.env.LOCAL_AGENTS_CONCURRENCY) args.concurrency = Number(process.env.LOCAL_AGENTS_CONCURRENCY);
  return args;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const config = parseCliArgs(process.argv.slice(2));
  const server = createLocalAgentServer({ concurrency: config.concurrency, timeoutMs: config.timeoutMs });
  const agents = detectAgents({ includeVersion: true });
  server.listen(config.port, config.host, () => {
    console.log(`yt-to-notebooklm local agents listening at http://${config.host}:${config.port}/v1 (concurrency: ${config.concurrency})`);
    for (const agent of agents) {
      console.log(`  ${agent.available ? '✓' : '✗'} ${agent.id.padEnd(9)} ${agent.available ? `${agent.path}${agent.version ? ` (${agent.version})` : ''}` : 'not installed'}`);
    }
  });
}
