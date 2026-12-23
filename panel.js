import { DEFAULT_SETTINGS, normalizeSettings, parseLanguages, parseNotebookUrl, isNotebookSite, videoUrl, sortVideosByRelevance } from './core/search.js';
import { runDiscovery } from './core/pipeline.js';
import { buildImportQueue, findNotebookTab, recordBatchImportOutcome, shouldPauseImport, markImportConfirmed } from './core/imports.js';
import { SettingsPanel, requestApiPermissions } from './settings.js';
import { checkForUpdate } from './core/update.js';
import { isLocalHostname, sanitizeError } from './core/connections.js';
import { mergeDiscoveryResults, selectionForResult, selectionAfterContinuation, selectedVideoLinks } from './core/continuation.js';
import { createHistoryEntry, addHistoryEntry, removeHistoryEntry, findHistoryEntry } from './core/history.js';

const $ = id => document.getElementById(id);
const state = { settings: { ...DEFAULT_SETTINGS }, result: null, selected: new Set(), activeId: null, filter: 'approved', controller: null, importing: false, reviewing: false, importQueue: null, history: [] };
const settingsPanel = new SettingsPanel();
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
let selectionWrite = Promise.resolve();
let settingsWrite = Promise.resolve();
const languageChoices = new Set(['pt', 'en', 'es', 'fr', 'de', 'it', 'ja', 'zh']);
const languageNames = new Intl.DisplayNames(['en'], { type: 'language' });

function persistSettings() {
  const settings = { ...state.settings };
  settingsWrite = settingsWrite.catch(() => {}).then(() => chrome.storage.local.set({ settings }));
  return settingsWrite;
}

function renderLanguageChoices() {
  const selected = parseLanguages(state.settings.languages);
  selected.forEach(code => languageChoices.add(code));
  const options = [...languageChoices].map(code => {
    const label = element('label', 'language-option');
    const checkbox = element('input');
    checkbox.type = 'checkbox';
    checkbox.name = 'searchLanguage';
    checkbox.value = code;
    checkbox.checked = selected.includes(code);
    const name = languageNames.of(code);
    label.append(checkbox, element('span', '', name.charAt(0).toUpperCase() + name.slice(1)));
    return label;
  });
  $('languageOptions').replaceChildren(...options);
  updateLanguageControls();
}

function updateLanguageControls() {
  const count = parseLanguages(state.settings.languages).length;
  $('languagePicker').disabled = Boolean(state.controller);
  $('languageOptions').querySelectorAll('input').forEach(checkbox => {
    checkbox.disabled = checkbox.checked ? count === 1 : count >= 20;
  });
}

function persistSelection() {
  const ids = [...state.selected];
  selectionWrite = selectionWrite.catch(() => {}).then(() => chrome.storage.local.set({ selectedVideoIds: ids }));
  return selectionWrite;
}

function persistHistory() {
  return chrome.storage.local.set({ searchHistory: state.history });
}

function isCurrentSearchSaved() {
  if (!state.result?.topic) return false;
  return state.history.some(item => item.topic.trim().toLowerCase() === state.result.topic.trim().toLowerCase());
}

function renderHistory() {
  const count = state.history.length;
  $('historyBadge').textContent = String(count);
  $('historyBadge').classList.toggle('hidden', count === 0);
  const list = $('historyList');
  list.replaceChildren();
  if (!count) {
    list.append(element('div', 'empty-results', 'No saved searches in history.'));
    return;
  }
  state.history.forEach(entry => {
    const card = element('div', 'history-item');
    const info = element('div', 'history-info');
    const topic = element('div', 'history-topic', entry.topic);
    topic.title = entry.topic;
    const approvedCount = entry.videos.filter(v => v.status === 'approved').length;
    const meta = element('div', 'history-meta', `${entry.dateFormatted} · ${approvedCount} relevant of ${entry.videos.length} videos`);
    info.append(topic, meta);

    const actions = element('div', 'history-actions');
    const openBtn = element('button', 'secondary-button', 'Open');
    openBtn.type = 'button';
    openBtn.title = 'Load this search on screen';
    openBtn.addEventListener('click', () => loadFromHistory(entry.id));

    const delBtn = element('button', 'text-button history-delete');
    delBtn.type = 'button';
    delBtn.title = 'Delete this search';
    delBtn.setAttribute('aria-label', 'Delete this search');
    const delSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    delSvg.setAttribute('class', 'ico');
    delSvg.setAttribute('viewBox', '0 0 24 24');
    delSvg.setAttribute('aria-hidden', 'true');
    delSvg.innerHTML = '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>';
    delBtn.append(delSvg);
    delBtn.addEventListener('click', () => deleteFromHistory(entry.id));

    actions.append(openBtn, delBtn);
    card.append(info, actions);
    list.append(card);
  });
}

async function loadFromHistory(id) {
  const entry = findHistoryEntry(state.history, id);
  if (!entry) return;
  if (state.controller || state.importing || state.reviewing) {
    showMessage('Finish the current operation before loading another search.');
    return;
  }
  state.result = {
    topic: entry.topic,
    terms: entry.terms,
    videos: entry.videos,
    discoveredCount: entry.discoveredCount,
    discoveredIds: entry.discoveredIds,
    warnings: entry.warnings,
    rounds: entry.rounds,
    historyId: entry.id
  };
  state.selected = new Set(entry.selectedVideoIds || entry.videos.filter(v => v.status === 'approved').map(v => v.id));
  state.filter = 'approved';
  $('topic').value = entry.topic;
  $('historyDrawer').classList.add('hidden');
  $('historyToggle').setAttribute('aria-expanded', 'false');
  await chrome.storage.local.set({ lastSearch: state.result, selectedVideoIds: [...state.selected] });
  renderResults();
  showMessage(`Search "${entry.topic}" loaded from history.`, true);
}

async function deleteFromHistory(id) {
  state.history = removeHistoryEntry(state.history, id);
  await persistHistory();
  renderHistory();
  renderResults();
  showMessage('Search removed from history.', true);
}

async function clearAllHistory() {
  if (!state.history.length) return;
  state.history = [];
  await persistHistory();
  renderHistory();
  renderResults();
  showMessage('Search history cleared.', true);
}

async function saveCurrentSearchToHistory() {
  if (!state.result) return;
  const entry = createHistoryEntry(state.result, state.selected);
  state.history = addHistoryEntry(state.history, entry);
  await persistHistory();
  renderHistory();
  renderResults();
  showMessage(`Search "${entry.topic}" saved to history`, true);
}

function setView(name) {
  $('researchView').classList.toggle('hidden', name !== 'research');
  $('settingsView').classList.toggle('hidden', name !== 'settings');
  $('importDock').classList.toggle('hidden', name !== 'research' || state.selected.size === 0);
  $('settingsToggle').setAttribute('aria-label', name === 'settings' ? 'Back to search' : 'Open settings');
  if (name === 'settings') settingsPanel.onViewOpen();
  window.scrollTo({ top: 0, behavior: 'instant' });
}

function showMessage(message, success = false) {
  const box = $('messageBox');
  box.textContent = message ? sanitizeError(message, [state.settings.llmApiKey, state.settings.evaluationApiKey, state.settings.youtubeKey]) : '';
  box.classList.toggle('hidden', !message);
  box.classList.toggle('success', success);
}

function showSettingsError(message) {
  $('settingsError').textContent = message || '';
  $('settingsError').classList.toggle('hidden', !message);
}

function showProgress({ phase, completed, total }) {
  const titles = { expanding: 'Preparing the search', searching: 'Searching videos', details: 'Reading video details', evaluating: 'Evaluating videos', done: 'Search complete' };
  const order = ['expanding', 'searching', 'details', 'evaluating'];
  const currentIdx = phase === 'done' ? order.length : order.indexOf(phase);
  $('statusBox').classList.remove('hidden');
  $('statusTitle').textContent = titles[phase] || 'Working';
  $('statusDetail').textContent = phase === 'expanding' ? 'Varying terms by language…' : `${completed} of ${total}`;
  $('progressBar').style.width = `${total ? Math.round(completed / total * 100) : 10}%`;
  document.querySelectorAll('#statusSteps .pipeline-step').forEach(step => {
    const idx = order.indexOf(step.dataset.phase);
    step.classList.toggle('done', idx !== -1 && idx < currentIdx);
    step.classList.toggle('active', idx !== -1 && idx === currentIdx);
  });
}

function fillSettings() {
  settingsPanel.fill(state.settings);
  renderLanguageChoices();
}

function readSettings() {
  return settingsPanel.read(state.settings.languages, { allowEmpty: true });
}

function updateSetup() {
  $('setupNotice').classList.toggle('hidden', connectionsReady());
}

function connectionsReady() {
  const hasKey = (base, key) => {
    if (key) return true;
    try { return isLocalHostname(new URL(base).hostname); }
    catch { return false; }
  };
  return hasKey(state.settings.llmBaseUrl, state.settings.llmApiKey) && hasKey(state.settings.evaluationBaseUrl, state.settings.evaluationApiKey) && (state.settings.youtubeMode !== 'api' || Boolean(state.settings.youtubeKey));
}

function element(tag, className, textValue) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (textValue != null) node.textContent = String(textValue);
  return node;
}

function renderTerms(terms) {
  const container = $('termList');
  container.replaceChildren();
  for (const term of terms) {
    const chip = element('span', 'term-chip');
    chip.append(element('b', '', term.language.toUpperCase()), document.createTextNode(term.query));
    container.append(chip);
  }
}

function renderPreview(video) {
  const pane = $('previewPane');
  if (!pane) return;
  if (!video) {
    pane.replaceChildren(element('div', 'empty-results', 'Select a video to inspect its relevance and details.'));
    return;
  }
  const img = element('img', 'preview-thumb');
  img.src = `https://i.ytimg.com/vi/${video.id}/hqdefault.jpg`;
  img.alt = '';
  const title = element('h3', 'preview-title', video.title);
  const date = video.publishedAt ? new Date(video.publishedAt).toLocaleDateString('en-US') : '';
  const meta = element('div', 'preview-meta', [video.channel, date, video.transcript ? 'Transcript available' : 'Video details'].filter(Boolean).join(' · '));
  const scoreRow = element('div', 'preview-score');
  const scoreLabel = element('span', '', 'AI relevance');
  const scoreVal = element('span', `score-pill ${video.status}`, video.status === 'error' ? '—' : `${Math.round(video.probability * 100)}`);
  scoreRow.append(scoreLabel, scoreVal);
  const actions = element('div', 'preview-actions');
  const toggleBtn = element('button', 'primary-button', state.selected.has(video.id) ? 'Selected' : 'Select source');
  toggleBtn.type = 'button';
  toggleBtn.addEventListener('click', () => {
    if (state.importQueue || state.importing || state.controller) return;
    if (state.selected.has(video.id)) state.selected.delete(video.id); else state.selected.add(video.id);
    updateDock();
    renderResults();
    persistSelection().catch(error => showMessage(error.message));
  });
  const watch = element('a', 'secondary-button', 'Open on YouTube');
  watch.href = videoUrl(video.id);
  watch.target = '_blank';
  watch.rel = 'noopener noreferrer';
  actions.append(toggleBtn, watch);
  pane.replaceChildren(img, title, meta, scoreRow, actions);
}

function renderVideo(video) {
  const isActive = state.activeId === video.id;
  const card = element('article', `video-card${state.selected.has(video.id) ? ' selected' : ''}${isActive ? ' active' : ''}`);
  card.dataset.videoId = video.id;
  const top = element('div', 'video-top');
  const thumbWrap = element('div', 'thumb-wrap');
  const image = element('img', 'thumbnail');
  image.src = `https://i.ytimg.com/vi/${video.id}/mqdefault.jpg`;
  image.alt = '';
  image.loading = 'lazy';
  thumbWrap.append(image);
  const info = element('div', 'video-info');
  const title = element('h3', '', video.title);
  const date = video.publishedAt ? new Date(video.publishedAt).toLocaleDateString('en-US') : '';
  info.append(title, element('div', 'video-meta', [video.channel, date].filter(Boolean).join(' · ')));
  const scoreBadge = element('span', `score-pill ${video.status}`, video.status === 'error' ? '—' : String(Math.round(video.probability * 100)));
  scoreBadge.title = video.status === 'error' ? 'Not evaluated' : `${Math.round(video.probability * 100)}% relevant`;
  top.append(thumbWrap, info, scoreBadge);
  const bottom = element('div', 'video-bottom');
  const checkbox = element('input', 'select-video');
  checkbox.type = 'checkbox';
  checkbox.checked = state.selected.has(video.id);
  checkbox.disabled = Boolean(state.importQueue) || state.importing || Boolean(state.controller);
  checkbox.setAttribute('aria-label', `Select ${video.title}`);
  checkbox.addEventListener('click', event => event.stopPropagation());
  checkbox.addEventListener('change', () => {
    if (checkbox.checked) state.selected.add(video.id); else state.selected.delete(video.id);
    card.classList.toggle('selected', checkbox.checked);
    updateDock();
    renderPreview(video);
    persistSelection().catch(error => showMessage(error.message));
  });
  const evidence = element('span', 'evidence', video.evaluationError || (video.transcript ? 'Transcript available' : 'Video details'));
  evidence.title = evidence.textContent;
  const link = element('a', '', 'Watch');
  link.href = videoUrl(video.id);
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.addEventListener('click', event => event.stopPropagation());
  bottom.append(checkbox, evidence, link);
  card.append(top, bottom);
  card.addEventListener('click', () => {
    state.activeId = video.id;
    document.querySelectorAll('.video-card').forEach(el => el.classList.toggle('active', el.dataset.videoId === video.id));
    renderPreview(video);
  });
  return card;
}

function renderResults() {
  const result = state.result;
  $('resultsSection').classList.toggle('hidden', !result);
  const saveBtn = $('saveCurrentSearch');
  if (saveBtn) {
    saveBtn.classList.toggle('hidden', !result);
    if (result) {
      const saved = isCurrentSearchSaved();
      saveBtn.textContent = saved ? 'Saved to history' : 'Save search';
      saveBtn.disabled = saved;
    }
  }
  if (!result) { updateDock(); return; }
  $('resultTitle').textContent = result.topic;
  const approved = result.videos.filter(v => v.status === 'approved').length;
  $('resultSummary').textContent = `${approved} relevant · ${result.videos.length} evaluated · ${result.discoveredCount} found`;
  renderTerms(result.terms);
  const list = $('videoList');
  list.replaceChildren();
  const videos = sortVideosByRelevance(state.filter === 'approved' ? result.videos.filter(v => v.status === 'approved') : result.videos);
  if (!videos.length) {
    state.activeId = null;
    list.append(element('div', 'empty-results', state.filter === 'approved' ? 'No videos reached the minimum relevance. Check all results or adjust the search.' : 'No videos to show.'));
    renderPreview(null);
  } else {
    if (!state.activeId || !videos.some(v => v.id === state.activeId)) state.activeId = videos[0].id;
    videos.forEach(video => list.append(renderVideo(video)));
    renderPreview(videos.find(v => v.id === state.activeId));
  }
  const warningBox = $('warnings');
  warningBox.replaceChildren(...result.warnings.map(warning => element('div', '', warning)));
  warningBox.classList.toggle('hidden', !result.warnings.length);
  document.querySelectorAll('[data-filter]').forEach(button => button.classList.toggle('active', button.dataset.filter === state.filter));
  updateDock();
}

function updatePendingNotice() {
  const queue = state.importQueue;
  const uncertain = queue?.failures?.find(item => item.status === 'uncertain');
  const reviewTitle = state.result?.videos.find(video => video.id === uncertain?.id)?.title || uncertain?.id;
  $('pendingNotice').classList.toggle('hidden', !queue);
  if (queue) $('pendingDetail').textContent = state.result?.topic === queue.topic
    ? uncertain
      ? `${queue.completed.length}/${queue.ids.length} confirmed · destination: ${queue.notebookUrl.split('/').at(-1)}. Source to review: “${reviewTitle}”. Check whether it is already in and mark it as present or allow a new attempt. ${queue.failures.filter(item => item.status === 'uncertain').length} item(s) waiting for review.`
      : `${queue.completed.length}/${queue.ids.length} confirmed · destination: ${queue.notebookUrl.split('/').at(-1)}. Finish or discard before starting another search.`
    : 'The original results are not available. Discard this queue to start another search.';
  $('pendingResume').disabled = !queue || Boolean(uncertain) || state.result?.topic !== queue.topic || state.importing || state.reviewing;
  $('pendingConfirm').classList.toggle('hidden', !uncertain);
  $('pendingRetry').classList.toggle('hidden', !uncertain);
  $('pendingConfirm').disabled = state.importing || state.reviewing;
  $('pendingRetry').disabled = state.importing || state.reviewing;
  $('pendingDiscard').disabled = !queue || state.importing || state.reviewing;
}

function queueResultsAvailable() {
  return !state.importQueue || (state.result?.topic === state.importQueue.topic && state.importQueue.ids.every(id => state.result.videos.some(video => video.id === id)));
}

function updateDock() {
  const visible = !$('researchView').classList.contains('hidden') && state.selected.size > 0;
  $('importDock').classList.toggle('hidden', !visible);
  document.body.classList.toggle('has-selection', visible);
  $('selectedCount').textContent = String(state.selected.size);
  const locked = state.importing || state.reviewing || Boolean(state.controller) || Boolean(state.importQueue);
  $('importButton').disabled = state.importing || state.reviewing || Boolean(state.controller) || state.selected.size === 0 || !queueResultsAvailable() || Boolean(state.importQueue?.failures.some(item => item.status === 'uncertain'));
  $('continueSearch').disabled = locked || !state.result;
  $('selectAll').disabled = locked;
  $('deselectAll').disabled = locked || state.selected.size === 0;
  $('clearResults').disabled = locked;
  $('dockClose').disabled = locked;
  $('copyLinks').disabled = !state.result || state.selected.size === 0;
  updateLanguageControls();
  updatePendingNotice();
}

async function pingTab(tabId) {
  try { return (await chrome.tabs.sendMessage(tabId, { type: 'YT_NB_PING' }))?.ok === true; }
  catch { return false; }
}

async function ensureTabReady(tabId) {
  if (await pingTab(tabId)) return true;
  // Tabs opened before the extension loaded do not receive the content script automatically.
  try { await chrome.scripting.executeScript({ target: { tabId }, files: ['content/notebook.js'] }); }
  catch { /* Tab still loading or without permission; the attempts below decide. */ }
  for (let attempt = 0; attempt < 8; attempt++) {
    if (await pingTab(tabId)) return true;
    await wait(300);
  }
  throw new Error('Could not connect to the NotebookLM tab. Reload the notebook page (F5) and try again.');
}

async function targetTab() {
  const allTabs = await chrome.tabs.query({});

  // 1. If there is a pending import queue, continue in the same notebook
  if (state.importQueue) {
    const tab = findNotebookTab(allTabs, state.importQueue);
    if (!tab) throw new Error('The original notebook of the pending import is not open. Open it in Chrome to continue, or discard the pending queue.');
    await ensureTabReady(tab.id);
    return tab;
  }

  // 2. Priority 1: Active tab in the focused window (where the user is browsing next to the side panel)
  const activeTabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const activeTab = activeTabs[0];
  if (activeTab && parseNotebookUrl(activeTab.url)) {
    await ensureTabReady(activeTab.id);
    return activeTab;
  }

  // 3. Priority 2: Any open tab that is on a notebook (/notebook/ID)
  const projectTabs = allTabs.filter(tab => parseNotebookUrl(tab.url));
  if (projectTabs.length > 0) {
    const chosen = projectTabs.find(t => t.windowId === activeTab?.windowId) || projectTabs[0];
    await ensureTabReady(chosen.id);
    await chrome.tabs.update(chosen.id, { active: true }).catch(() => {});
    return chosen;
  }

  // 4. Priority 3: If there is a NotebookLM site tab, but still on the home page (no notebook open)
  const siteTab = allTabs.find(tab => isNotebookSite(tab.url));
  if (siteTab) {
    await chrome.tabs.update(siteTab.id, { active: true }).catch(() => {});
    if (siteTab.windowId) await chrome.windows.update(siteTab.windowId, { focused: true }).catch(() => {});
    throw new Error('You are on NotebookLM, but no notebook is open. Open the project you want to add the sources to.');
  }

  // 5. No NotebookLM tab found
  throw new Error('No NotebookLM tab is open in Chrome. Click "Open NotebookLM" to sign in.');
}

async function sendToNotebook(tabId, videos, notebookUrl) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await chrome.tabs.sendMessage(tabId, {
        type: 'YT_NB_IMPORT_BATCH',
        notebookUrl,
        videos: videos.map(video => ({ url: videoUrl(video.id), title: video.title }))
      });
    } catch (error) {
      if (!/Receiving end does not exist|Could not establish connection/i.test(error.message)) throw error;
      await wait(800);
    }
  }
  throw new Error('Could not connect to the NotebookLM tab. Reload the notebook page and try again.');
}

async function importSelected() {
  if (state.importing || state.reviewing || !state.result || !state.selected.size) return;
  if (!queueResultsAvailable()) { showMessage('The pending queue results are not available. Discard the queue before adding other sources.'); return; }
  if (state.importQueue?.failures.some(item => item.status === 'uncertain')) { showMessage('Review the unconfirmed sources before resuming the import.'); return; }
  state.importing = true;
  renderResults();
  $('importButton').disabled = true;
  $('importProgress').classList.remove('hidden');
  showMessage('');
  try {
    const tab = await targetTab();
    const videos = state.result.videos.filter(video => state.selected.has(video.id));
    if (!videos.length) throw new Error('Select at least one video.');
    let queue = buildImportQueue(state.result.topic, videos, tab.url, state.importQueue);
    state.importQueue = queue;
    const additions = videos.filter(video => !queue.completed.includes(video.id));
    if (additions.length) {
      queue = recordBatchImportOutcome(queue, { status: 'uncertain', message: 'The send of this batch is not confirmed yet. Check this source in the notebook before retrying.' });
      state.importQueue = queue;
      await chrome.storage.local.set({ importQueue: queue });
      $('importProgress').textContent = `Adding ${additions.length} link(s) in a single send. Waiting for the sources to be confirmed…`;
      let response;
      try { response = await sendToNotebook(tab.id, additions, queue.notebookUrl); }
      catch (error) { response = { status: 'uncertain', message: `${error.message} Check the notebook before retrying the batch.` }; }
      queue = recordBatchImportOutcome(queue, response);
      state.importQueue = queue;
      await chrome.storage.local.set({ importQueue: queue });
    }
    const paused = queue.failures.some(shouldPauseImport);
    const count = queue.completed.length;
    const failed = queue.failures.length;
    $('importProgress').textContent = `${count} source(s) confirmed.${failed ? ` ${failed} need review.` : ''}`;
    const failureMessages = [...new Set(queue.failures.map(item => item.message).filter(Boolean))].slice(0, 3).join(' | ');
    const layoutFailure = queue.failures.some(item => item.reason === 'layout');
    showMessage(paused
      ? layoutFailure ? `Import paused because a notebook control could not be found. ${failureMessages} Reopen the notebook and resume the queue.` : `${count} source(s) confirmed. ${failed} item(s) in the batch need review in the notebook before retrying.`
      : failed ? `${failed} video(s) were not confirmed in the notebook. ${failureMessages}` : `${count} source(s) confirmed in NotebookLM.`, !failed);
    if (!failed) { state.selected.clear(); state.importQueue = null; await chrome.storage.local.remove('importQueue'); await persistSelection(); renderResults(); }
    else { updatePendingNotice(); renderResults(); }
  } catch (error) {
    $('importProgress').textContent = error.message;
    showMessage(error.message);
  } finally {
    state.importing = false;
    renderResults();
  }
}

async function startSearch(event, continuing = false) {
  event?.preventDefault();
  if (state.controller || state.importing || state.reviewing) return;
  if (state.importQueue) { showMessage('Finish or discard the pending import before starting another search.'); return; }
  const previous = continuing ? state.result : null;
  if (continuing && !previous) return;
  const topic = continuing ? previous.topic : $('topic').value.trim();
  if (!topic) { showMessage('Enter a topic before searching.'); return; }
  if (!connectionsReady()) { showMessage('Set up the search and evaluation connections to get started.'); setView('settings'); return; }
  showMessage('');
  state.controller = new AbortController();
  $('searchButton').disabled = true;
  $('topic').disabled = true;
  $('cancelButton').classList.remove('hidden');
  renderResults();
  try {
    await requestApiPermissions(state.settings);
    state.controller.signal.throwIfAborted();
    const settings = { ...state.settings, languageList: parseLanguages(state.settings.languages) };
    const batch = await runDiscovery({ topic, settings, previousResult: previous, signal: state.controller.signal, onProgress: showProgress });
    state.controller.signal.throwIfAborted();
    const result = mergeDiscoveryResults(previous, batch);
    const selected = previous ? selectionAfterContinuation(previous, result, state.selected) : selectionForResult(result);
    await selectionWrite.catch(() => {});
    await chrome.storage.local.set({ lastSearch: result, selectedVideoIds: [...selected] });
    state.result = result;
    state.selected = selected;
    state.filter = 'approved';
    $('topic').value = result.topic;
    const shouldSave = $('saveSearchToggle')?.checked ?? true;
    if (shouldSave) {
      const entry = createHistoryEntry(result, selected);
      state.history = addHistoryEntry(state.history, entry);
      await persistHistory();
      renderHistory();
    }
    if (continuing) showMessage(batch.videos.length ? `${batch.videos.length} new video(s) evaluated. The relevant ones were selected.` : 'No new videos in this round. Your results and selection were kept.', batch.videos.length > 0);
    renderResults();
  } catch (error) {
    if (error.name !== 'AbortError') showMessage(error.message || 'Search failed.');
    else showMessage('Search cancelled.');
  } finally {
    state.controller = null;
    $('searchButton').disabled = false;
    $('topic').disabled = false;
    $('statusBox').classList.add('hidden');
    renderResults();
  }
}

function installEvents() {
  new ResizeObserver(() => {
    document.documentElement.style.setProperty('--import-dock-height', `${Math.ceil($('importDock').getBoundingClientRect().height)}px`);
  }).observe($('importDock'));
  $('settingsToggle').addEventListener('click', () => setView($('settingsView').classList.contains('hidden') ? 'settings' : 'research'));
  $('setupOpen').addEventListener('click', () => setView('settings'));
  $('settingsBack').addEventListener('click', () => setView('research'));
  $('searchForm').addEventListener('submit', startSearch);
  $('cancelButton').addEventListener('click', () => state.controller?.abort());
  $('historyToggle').addEventListener('click', () => {
    const drawer = $('historyDrawer');
    const isHidden = drawer.classList.toggle('hidden');
    $('historyToggle').setAttribute('aria-expanded', String(!isHidden));
  });
  $('clearAllHistory').addEventListener('click', clearAllHistory);
  $('saveCurrentSearch').addEventListener('click', saveCurrentSearchToHistory);
  $('languageOptions').addEventListener('change', event => {
    if (!event.target.matches('input[name="searchLanguage"]')) return;
    const languages = [...$('languageOptions').querySelectorAll('input:checked')].map(input => input.value);
    if (state.controller || !languages.length || languages.length > 20) { renderLanguageChoices(); return; }
    state.settings = { ...state.settings, languages: languages.join(',') };
    settingsPanel.languages = state.settings.languages;
    updateLanguageControls();
    persistSettings().catch(error => showMessage(`Could not save the languages: ${error.message}`));
  });
  const addCustomLanguage = () => {
    const input = $('customLanguageInput');
    if (!input || state.controller) return;
    const codes = parseLanguages(input.value);
    if (!codes.length) {
      showMessage('Enter a valid language code like ko, ru, ar, or zh-br.');
      return;
    }
    const merged = [...new Set([...parseLanguages(state.settings.languages), ...codes])].slice(0, 20);
    merged.forEach(code => languageChoices.add(code));
    state.settings = { ...state.settings, languages: merged.join(',') };
    settingsPanel.languages = state.settings.languages;
    input.value = '';
    renderLanguageChoices();
    persistSettings().catch(error => showMessage(`Could not save the languages: ${error.message}`));
    showMessage('');
  };
  $('addLanguageButton')?.addEventListener('click', addCustomLanguage);
  $('customLanguageInput')?.addEventListener('keydown', event => {
    if (event.key === 'Enter') { event.preventDefault(); addCustomLanguage(); }
  });
  settingsPanel.install();
  $('settingsForm').addEventListener('submit', async event => {
    event.preventDefault();
    try {
      const settings = readSettings();
      await requestApiPermissions(settings);
      state.settings = settings;
      state.settings.languages = parseLanguages(settings.languages).join(',');
      await persistSettings();
      renderLanguageChoices();
      showSettingsError('');
      updateSetup();
      setView('research');
      showMessage('Settings saved in this Chrome.', true);
    } catch (error) { showSettingsError(error.message); setView('settings'); }
  });
  document.querySelectorAll('[data-filter]').forEach(button => button.addEventListener('click', () => { state.filter = button.dataset.filter; renderResults(); }));
  const selectionLocked = () => state.importQueue || state.importing || state.reviewing || state.controller;
  $('selectAll').addEventListener('click', () => {
    if (selectionLocked() || !state.result) return;
    const targets = state.filter === 'approved'
      ? state.result.videos.filter(v => v.status === 'approved')
      : state.result.videos;
    targets.forEach(v => state.selected.add(v.id));
    renderResults();
    persistSelection().catch(error => showMessage(error.message));
  });
  const deselect = () => { if (selectionLocked()) return; state.selected.clear(); renderResults(); persistSelection().catch(error => showMessage(error.message)); };
  $('deselectAll').addEventListener('click', deselect);
  $('dockClose').addEventListener('click', deselect);
  $('continueSearch').addEventListener('click', event => startSearch(event, true));
  $('copyLinks').addEventListener('click', async () => {
    const links = selectedVideoLinks(state.result, state.selected);
    if (!links) return;
    try { await navigator.clipboard.writeText(links); showMessage(`${links.split('\n').length} link(s) copied.`, true); }
    catch { showMessage('Could not copy the links. Keep the panel active and try again.'); }
  });
  $('clearResults').addEventListener('click', async () => {
    if (selectionLocked()) { showMessage('Finish the search or discard the pending queue before clearing the results.'); return; }
    state.result = null;
    state.selected.clear();
    state.activeId = null;
    await selectionWrite.catch(() => {});
    await chrome.storage.local.remove(['lastSearch', 'selectedVideoIds']);
    renderResults();
    showMessage('Search cleared from the screen. Your saved searches are still available in History.');
  });
  // Back to the first-open state: empty topic, no results, no messages. Saved searches and settings are kept.
  $('clearSearch').addEventListener('click', async () => {
    if (selectionLocked()) { showMessage('Finish the search or discard the pending queue before clearing it.'); return; }
    $('topic').value = '';
    state.result = null;
    state.selected.clear();
    state.activeId = null;
    state.filter = 'approved';
    await selectionWrite.catch(() => {});
    await chrome.storage.local.remove(['lastSearch', 'selectedVideoIds']);
    renderResults();
    showMessage('');
  });
  $('pendingResume').addEventListener('click', () => { if (!state.result || state.importing || state.reviewing || !state.importQueue) return; state.selected = new Set(state.importQueue.ids); state.filter = 'approved'; renderResults(); persistSelection().catch(error => showMessage(error.message)); importSelected(); });
  const reviewPendingSource = async confirmed => {
    if (state.importing || state.reviewing) return;
    const uncertain = state.importQueue?.failures?.find(item => item.status === 'uncertain');
    if (!uncertain) return;
    state.reviewing = true;
    updateDock();
    try {
      const tab = findNotebookTab(await chrome.tabs.query({}), state.importQueue);
      if (!tab) throw new Error('Open the destination notebook before confirming the review.');
      const response = await chrome.tabs.sendMessage(tab.id, { type: 'YT_NB_IMPORT_REVIEW', url: videoUrl(uncertain.id), ...(confirmed ? { confirmed: true } : { retry: true }) });
      if (response?.status !== 'ok') throw new Error(response?.message || 'The notebook did not confirm the review. Reload the tab and try again.');
      state.importQueue = confirmed ? markImportConfirmed(state.importQueue, uncertain.id) : { ...state.importQueue, failures: state.importQueue.failures.filter(item => item.id !== uncertain.id) };
      await chrome.storage.local.set({ importQueue: state.importQueue });
      showMessage(confirmed ? 'Source marked as present in the notebook. Review the other pending items or resume.' : 'Review recorded. Review the other pending items and resume to send the remaining links.', true);
    } catch (error) { showMessage(error.message || 'Could not record the review.'); }
    finally { state.reviewing = false; updateDock(); }
  };
  $('pendingConfirm').addEventListener('click', () => reviewPendingSource(true));
  $('pendingRetry').addEventListener('click', () => reviewPendingSource(false));
  $('pendingDiscard').addEventListener('click', async () => { if (state.importing || state.reviewing) return; state.importQueue = null; state.selected.clear(); await chrome.storage.local.remove('importQueue'); await persistSelection(); showMessage('Queue discarded. The search results are still available.', true); renderResults(); });
  $('openNotebook').addEventListener('click', async () => {
    const tabs = await chrome.tabs.query({});
    const existing = tabs.find(tab => isNotebookSite(tab.url));
    if (existing) {
      await chrome.tabs.update(existing.id, { active: true }).catch(() => {});
      if (existing.windowId) await chrome.windows.update(existing.windowId, { focused: true }).catch(() => {});
    } else {
      await chrome.tabs.create({ url: state.importQueue?.notebookUrl || 'https://notebooklm.google.com/', active: true });
    }
  });
  $('importButton').addEventListener('click', importSelected);
}

async function init() {
  const stored = await chrome.storage.local.get(['settings', 'lastSearch', 'importQueue', 'selectedVideoIds', 'searchHistory']);
  state.settings = normalizeSettings(stored.settings || {});
  state.settings.languages = (parseLanguages(state.settings.languages).length ? parseLanguages(state.settings.languages) : parseLanguages(DEFAULT_SETTINGS.languages)).join(',');
  state.history = Array.isArray(stored.searchHistory) ? stored.searchHistory : [];
  state.result = stored.lastSearch || null;
  state.importQueue = stored.importQueue || null;
  state.selected = selectionForResult(state.result, stored.selectedVideoIds);
  if (state.result) $('topic').value = state.result.topic;
  if (state.importQueue && state.result?.topic === state.importQueue.topic) {
    state.selected = new Set(state.importQueue.ids);
    if (state.selected.size) showMessage('There is a pending import. Review the selection and click Add sources to resume.');
  }
  renderHistory();
  fillSettings();
  updateSetup();
  renderResults();
  installEvents();
  checkUpdates().catch(() => { /* Offline or GitHub unavailable: the update notice stays hidden. */ });
}

// Checks GitHub at most once a day. The result is cached so the app does not hit the API on every open.
const UPDATE_CHECK_INTERVAL = 24 * 60 * 60 * 1000;
let availableUpdate = null;

async function checkUpdates() {
  const currentVersion = chrome.runtime.getManifest().version;
  const cached = (await chrome.storage.local.get('updateCheck')).updateCheck;
  let asset = cached && Date.now() - cached.checkedAt < UPDATE_CHECK_INTERVAL ? cached.asset : undefined;
  if (asset === undefined) {
    asset = await checkForUpdate(currentVersion);
    await chrome.storage.local.set({ updateCheck: { checkedAt: Date.now(), asset } });
  }
  showUpdateNotice(asset);
}

function showUpdateNotice(asset) {
  availableUpdate = asset;
  $('updateNotice').classList.toggle('hidden', !asset);
  if (!asset) return;
  $('updateTitle').textContent = `yt-to-notebooklm ${asset.version} is available`;
  $('updateDetail').textContent = `You have ${chrome.runtime.getManifest().version}. Download the zip, extract it into this same folder (replacing the files), then reload yt-to-notebooklm at chrome://extensions.`;
}

// The manual button always asks GitHub, ignoring the daily cache.
async function checkUpdatesNow() {
  const button = $('checkUpdates');
  button.disabled = true;
  $('updateStatus').textContent = 'Checking…';
  try {
    const asset = await checkForUpdate(chrome.runtime.getManifest().version);
    await chrome.storage.local.set({ updateCheck: { checkedAt: Date.now(), asset } });
    showUpdateNotice(asset);
    $('updateStatus').textContent = asset ? `Version ${asset.version} is available. Use the notice on the search screen.` : `You have the latest version (${chrome.runtime.getManifest().version}).`;
  } catch (error) {
    $('updateStatus').textContent = `Could not check for updates: ${error.message}`;
  } finally {
    button.disabled = false;
  }
}

async function downloadUpdate() {
  if (!availableUpdate) return;
  try {
    await chrome.downloads.download({ url: availableUpdate.url, filename: availableUpdate.name, saveAs: false });
    showMessage(`Downloading ${availableUpdate.name} to your Downloads folder.`, true);
  } catch (error) {
    showMessage(`Could not start the download: ${error.message}`);
  }
}

$('updateDownload').addEventListener('click', downloadUpdate);
$('checkUpdates').addEventListener('click', checkUpdatesNow);
$('expandDeck')?.addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('panel.html'), active: true });
});
document.addEventListener('keydown', event => {
  const tag = event.target?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON' || tag === 'A' || event.target?.isContentEditable) return;
  if (!state.result || $('researchView').classList.contains('hidden')) return;
  const list = sortVideosByRelevance(state.filter === 'approved' ? state.result.videos.filter(v => v.status === 'approved') : state.result.videos);
  if (!list.length) return;
  const idx = Math.max(0, list.findIndex(v => v.id === state.activeId));
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    const next = list[(idx + (event.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length];
    state.activeId = next.id;
    let activeEl = null;
    document.querySelectorAll('.video-card').forEach(el => {
      const isActive = el.dataset.videoId === next.id;
      el.classList.toggle('active', isActive);
      if (isActive) activeEl = el;
    });
    activeEl?.scrollIntoView({ block: 'nearest' });
    renderPreview(next);
  } else if (event.key === ' ' && !state.importQueue && !state.importing && !state.controller) {
    event.preventDefault();
    const current = list[idx];
    const isSelected = !state.selected.has(current.id);
    if (isSelected) state.selected.add(current.id); else state.selected.delete(current.id);
    document.querySelectorAll('.video-card').forEach(el => {
      if (el.dataset.videoId !== current.id) return;
      el.classList.toggle('selected', isSelected);
      const checkbox = el.querySelector('input[type="checkbox"]');
      if (checkbox) checkbox.checked = isSelected;
    });
    updateDock();
    renderPreview(current);
    persistSelection().catch(error => showMessage(error.message));
  }
});

init().catch(error => showMessage(`Could not start the extension: ${error.message}`));
