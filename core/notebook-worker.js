import { validNotebookSender, LOCATOR_ACTIONS, sanitizeCandidates, sanitizeLocatorDescriptor } from './element-locator.js';
import { selectNotebookElement } from './providers.js';
import { normalizeSettings } from './search.js';
import { isLocalHostname, sanitizeError } from './connections.js';

const CACHE_KEY = 'notebookLocatorCache';

export function createNotebookLocatorHandler(api, select = selectNotebookElement, { timeoutMs = 25000 } = {}) {
  const inFlight = new Set();
  let writes = Promise.resolve();
  return async function handle(message, sender) {
    if (!validNotebookSender(sender, api.runtime.id)) return { ok: false, message: 'Invalid notebook origin.' };
    let settings;
    try {
      if (message.type === 'YT_NB_LOCATE_ELEMENT') {
        const candidates = sanitizeCandidates(message.action, message.candidates);
        const token = `${sender.tab.id}:${message.action}`;
        if (inFlight.has(token)) throw new Error('Control identification is already in progress.');
        settings = normalizeSettings((await api.storage.local.get('settings')).settings);
        const base = new URL(settings.evaluationBaseUrl);
        if (!settings.evaluationApiKey && !isLocalHostname(base.hostname)) throw new Error('Set the evaluation key to identify the notebook controls.');
        if (!await api.permissions.contains({ origins: [`${base.protocol}//${base.hostname}/*`] })) throw new Error('Save the evaluation settings to allow calls to the provider.');
        inFlight.add(token);
        // Respond before Chrome's 30-second fetch deadline can terminate this worker.
        try { return { ok: true, id: await select(message.action, candidates, settings, fetch, AbortSignal.timeout(timeoutMs)) }; }
        finally { inFlight.delete(token); }
      }
      if (message.type !== 'YT_NB_LOCATOR_CACHE' || !/^[a-zA-Z0-9_-]{1,32}$/.test(message.locale || '')) throw new Error('Invalid control request.');
      const scope = `${new URL(sender.url).hostname}:${message.locale}`;
      if (message.op === 'get') {
        const saved = (await api.storage.local.get(CACHE_KEY))[CACHE_KEY];
        return { ok: true, cache: saved?.version === 1 ? saved.scopes?.[scope]?.entries || {} : {} };
      }
      if (message.op !== 'put') throw new Error('Invalid cache operation.');
      const entries = {};
      for (const [action, descriptor] of Object.entries(message.entries || {})) {
        if (!LOCATOR_ACTIONS[action]) throw new Error('Invalid cache action.');
        const cleaned = sanitizeLocatorDescriptor(descriptor);
        if ((action === 'url') !== (cleaned.kind === 'field')) throw new Error('Incompatible cache control.');
        entries[action] = cleaned;
      }
      writes = writes.catch(() => {}).then(async () => {
        const saved = (await api.storage.local.get(CACHE_KEY))[CACHE_KEY];
        const scopes = saved?.version === 1 ? { ...saved.scopes } : {};
        scopes[scope] = { updatedAt: Date.now(), entries: { ...scopes[scope]?.entries, ...entries } };
        const recent = Object.fromEntries(Object.entries(scopes).sort((a, b) => b[1].updatedAt - a[1].updatedAt).slice(0, 12));
        await api.storage.local.set({ [CACHE_KEY]: { version: 1, scopes: recent } });
      });
      await writes;
      return { ok: true };
    } catch (error) {
      return { ok: false, message: sanitizeError(error.message, [settings?.llmApiKey, settings?.evaluationApiKey, settings?.youtubeKey].filter(Boolean)) };
    }
  };
}
