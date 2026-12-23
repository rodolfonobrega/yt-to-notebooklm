# Changelog

All notable changes to TubeLess for NotebookLM are documented in this file.

## 1.8.2

- **Clear search button** next to Search. It returns the search screen to its first-open state. Saved searches and settings are kept.

## 1.8.1

- **Check for updates button** in Settings. It asks GitHub right away instead of waiting for the daily check.

## 1.8.0

- **Smarter search queries.** The model first works out what you are trying to learn, then writes the queries the matching videos would be titled with. Conversational requests, product names you do not know, and limits such as free or recent are handled as intent, not as text to strip.
- **Update check.** TubeLess looks for a newer release on GitHub once a day and shows a **Download update** button. The zip is saved to your Downloads folder. Extract it into the same folder, replacing the files, then reload TubeLess at `chrome://extensions`.

## 1.7.0

- **Recent-video requests filter by date.** If your topic asks for recent videos (for example "latest" or "this year"), API searches only return videos from the last 18 months.

## 1.6.0

- **Retired models are reported clearly.** If a provider says a model is gone, the search stops and asks you to choose another model in Settings.
- **Settings warn about retired models.** When OpenRouter no longer lists the model you picked, the field shows a suggested replacement.
- **Decision models from OpenRouter are loaded** for video evaluation.
- **Every part of the app is in English**, including the code, tests, and docs.

## 1.5.0

- **Full English interface.** Every label, message, and prompt is now in English.
- **OpenRouter model lists, built from OpenRouter itself.** Text models for search generation, decision models for video evaluation.
- **Automatic call format.** Pick a model from the list and TubeLess sets the right format (Decisions, System One, or Chat Completions). For a custom model name, **Test connections** finds the format that works.
- **Smarter connection tests.** A check that already passed is not run again unless its settings change, so tests cost nothing extra.
- **New default search model on OpenRouter:** `nvidia/nemotron-3-ultra-550b-a55b:free`.
- Fixed a settings-save error (`refreshNotebookTabs is not defined`).
