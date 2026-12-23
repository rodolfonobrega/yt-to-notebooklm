# yt-to-notebooklm

![yt-to-notebooklm](docs/img/hero.png)

**Still searching YouTube one term at a time? What if you let an LLM search for you?**

Stop typing query after query, skimming clickbait, and pasting links into NotebookLM by hand. Give **yt-to-notebooklm** a topic once — it writes the search terms across multiple languages, ranks every video against what you actually want to learn, and lets **you pick the exact videos** before dropping them straight into your notebook in one click. It goes way further than NotebookLM's built-in search. No server, no Python, no build step. It runs entirely in your browser.

![How yt-to-notebooklm works: topic to multilingual YouTube search, AI relevance scoring, and one-click NotebookLM import](docs/img/workflow.gif)

NotebookLM is excellent at answering questions about sources. yt-to-notebooklm finds the sources for you, so you spend your time on the research itself.

---

## Why yt-to-notebooklm

- **Search in many languages at once.** yt-to-notebooklm writes search terms in each language you pick (up to 20), so you reach videos a single-language search would miss.
- **Relevance, not guesswork.** Every candidate is scored by an AI evaluator against your topic. The list is sorted from most to least relevant, and the strong matches come pre-selected.
- **One click into NotebookLM.** Pick your videos, click **Add sources**, and yt-to-notebooklm pastes the links into your notebook and confirms each source on the page.
- **Nothing gets lost.** Searches are saved in your local history. Interrupted imports can be resumed, and nothing is marked as added until NotebookLM confirms it.
- **Keep the models you want.** Use OpenAI, Groq, DeepSeek, OpenRouter, or any compatible service. Generation and evaluation use separate providers and keys.
- **Designed to save you money.** Connection tests skip checks that already passed, and yt-to-notebooklm sets the right call format for each model automatically.
- **Private by design.** Your keys stay in your Chrome profile. There is no yt-to-notebooklm server and no telemetry.

---

See [CHANGELOG.md](CHANGELOG.md) for release notes (latest: **2.0.0**).

---

## Install in 60 seconds

1. Download `yt-to-notebooklm-2.0.0.zip` from the [latest release](https://github.com/rodolfonobrega/yt-to-notebooklm/releases/latest) and extract it to a permanent folder.
2. Open `chrome://extensions` in Google Chrome.
3. Turn on **Developer mode** and click **Load unpacked**.
4. Select the extracted folder that contains `manifest.json`.
5. Pin yt-to-notebooklm to your toolbar and click it to open the side panel.

You can also clone this repository and load its root folder as an unpacked extension. No dependencies to install.

**Requires:** Google Chrome 116 or later.

**Updating:** replace the files in the same folder, reload the extension at `chrome://extensions`, and reload any open NotebookLM tabs. Your settings are kept.

---

## Quick start

1. Click the gear icon and fill in the **search generation** and **video evaluation** connections. Pick a provider and paste its key.
2. Click **Test connections**, then **Save**.
3. Type a topic, choose your languages, and click **Search**.
4. Review the ranked videos, open your notebook in Chrome, and click **Add sources**.

That's it. Your first search is ready in about a minute.

---

## Connections

Each connection has its own **base URL**, **key**, and **model**, so you can mix providers freely.

| Connection | Options |
| --- | --- |
| **Search generation** | OpenAI, Groq, DeepSeek, OpenRouter, or any service compatible with Chat Completions |
| **Video evaluation** | OpenRouter Decisions, TypeSafe System One, or Chat Completions |
| **YouTube** | Public search with no key (on by default), or the official YouTube Data API |

**Providers** are configured once and reused for both search generation and video evaluation (Gemini, OpenAI, Anthropic, OpenRouter, Groq, DeepSeek, TypeSafe, or any local/custom server).

**Model lists** are loaded live directly from each provider API (cached for 1 hour). OpenRouter and TypeSafe decision models (including `~` aliases like `~typesafe/jev-latest`) are fetched live from OpenRouter's public `output_modalities=decisions` endpoint with no API key required. You can still type any model name yourself.

**Test connections** runs one real call per service, so you know each part works before you search. It uses the values in the fields, even before you save. Any check that already passed and has unchanged settings is skipped, so repeat tests cost nothing. Failed checks are always retried. Model calls may use credits.

For Jev, choose **Decisions** on OpenRouter (`https://openrouter.ai/api/alpha`) or **System One** on TypeSafe (`https://api.typesafe.ai`). For OpenAI-compatible generative models, choose **Chat Completions**.

---

## Searching and adding sources

1. **Pick your languages** under the topic box. Keep between one and five. Custom codes you save in Settings also appear.
2. **Search.** yt-to-notebooklm varies the terms for each language, searches YouTube, removes duplicates, and evaluates the candidates.
3. **Review.** Results are ranked from most to least relevant. Strong matches are pre-selected.
4. **Refine.** Deselect what you don't want, or use **Select all**. **Copy selected links** copies one URL per line, in relevance order.
5. **Keep going.** **Continue searching** adds new terms and new videos for the same topic. Your earlier choices are kept.
6. **Add to NotebookLM.** Open a notebook in Chrome, choose it as the destination, and click **Add sources**. yt-to-notebooklm pastes the links in one batch and confirms each source on the page.

**Good to know:**

- NotebookLM's home page is not a valid destination. Open the notebook you want first.
- If a source can't be confirmed, the queue pauses and shows what to review. Check the notebook, then resume. Nothing is added twice.
- Up to **1,000 videos** can be evaluated per round, and **1 to 32** evaluations can run at the same time. Adjust both in Settings.

---

## Privacy and keys

- Keys are stored in `chrome.storage.local` in your Chrome profile. They are never sent to NotebookLM.
- Connection tests store only a SHA-256 hash of your keys to recognize unchanged settings. The keys themselves are not saved in that record.
- Your topic and video metadata go to the search and evaluation services you configured. Only the URLs you select are added to your notebook.
- The model catalog downloads without credentials, and no key is sent to it.
- yt-to-notebooklm has no servers and no telemetry of its own.

Note that Chrome's local storage is not an encrypted vault.

---

## How it works

**Search.** Public YouTube search runs without an API key. The official YouTube API is available as an option if you prefer it.

**Evaluation.** The evaluator scores each video on its title, description, channel, date, and transcript when available. The score is a fast screening aid, not a guarantee of quality. Failed evaluations never approve a source.

**Adding sources.** yt-to-notebooklm uses the controls on the NotebookLM page. If NotebookLM changes its layout, the evaluator can help locate the right control. Only the control's label and type are sent for that, never your notebook's content.

**Limits.** Public search depends on YouTube's pages. Bot checks, consent screens, or layout changes can stop a search, and yt-to-notebooklm reports the reason clearly.

---

## Development and tests

yt-to-notebooklm is plain JavaScript with no runtime dependencies.

Live tests use a `.env` file in the project folder. The scripts never print your keys. Copy `.env.example` and fill in the values you need.

```sh
npm test
npm run check
npm run package
```

```sh
npm run test:live -- --provider=openai
npm run test:live -- --provider=groq --pipeline
npm run test:live -- --provider=deepseek --openai-evaluation
npm run test:live -- --provider=openrouter
```

`--openai-evaluation` uses Chat Completions for evaluation with the generation connection. `--pipeline` runs real discovery and evaluation. `--env=path` selects another `.env` file.

Browser tests need Playwright and a Chrome that supports loading extensions over CDP:

```powershell
npm install --no-save --package-lock=false playwright
$env:SCOUT_CHROME_PATH = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
npm run test:browser
npm run test:notebook
```

Set `SCOUT_PLAYWRIGHT_PATH` if Playwright lives in another folder. Live tests use your keys and may use credits. Unit tests and fixtures do not need keys.

**Where things live:** `core/providers.js` connects to the services. `core/youtube-web.js` reads public YouTube. `core/pipeline.js` runs the search. `core/models.js` manages model lists. `core/diagnostics.js` runs connection tests. `settings.js` drives the settings panel. `panel.*` is the side panel. `content/notebook.js` adds sources to NotebookLM. `core/notebook-worker.js` handles control lookups and caching.

The full verification log is in [docs/verification.md](docs/verification.md).
