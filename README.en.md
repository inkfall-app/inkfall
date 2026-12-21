# Inkfall

**A local-first personal agent harness for Windows. You pick the model; Inkfall handles tools, memory, approvals and guard rails.**

Bring a llama.cpp GGUF model or any OpenAI-compatible API. **[中文说明](README.md)**

> Status: a personal project, used only on Windows 10/11 x64 so far. The UI is Chinese-first with an English translation; some backend messages, such as error details, are still Chinese only.

![The model lists the folder and reads files before answering](assets/screenshots/en-chat.png)

| Before a file changes you see one line: which file, how many lines, and the first change | After each turn: what actually changed, with one-click undo |
|---|---|
| ![File-change approval card](assets/screenshots/en-approval.png) | ![Turn summary and undo](assets/screenshots/en-done.png) |

<sub>Screenshots use demo data and a fake OpenAI-compatible endpoint.</sub>

## What it does

The model does the thinking; Inkfall does everything around it:

- **Local models**: starts and stops llama.cpp's `llama-server`. The settings page estimates whether each model fits your GPU and how to place it, using the same algorithm as `llama-server --fit` (for MoE models it suggests how many expert layers to keep in RAM). It records real generation speed while running, and can run `llama-bench` on demand.
- **Remote APIs**: connect several OpenAI-compatible services at once (DeepSeek, OpenAI, OpenRouter, SiliconFlow, Qwen/DashScope, Kimi, Zhipu GLM, Ollama, LM Studio or a custom URL) and switch between them from the model menu in the input box. When the balance runs out, the error links straight to that provider's top-up page (built in for official providers, detected for one-api / new-api relays, or set by you).
- **Tools**: list folders, read, search and write files, read web pages, web search, search past chats.
- **Running commands**: by default in a copy of the workspace inside WSL2; new and changed files come back only after you approve them. Offline commands with default memory run without asking (configurable). You can also run directly on the host (trusted mode).
- **MCP**: local (stdio) and remote (HTTP / SSE) servers, both protocol generations, OAuth sign-in, resources, prompts, elicitation and sampling. Plugins and hooks too.
- **Attachments**: images, text, code and spreadsheets; PDFs are turned into text (page images for scans), and Word, Excel, PowerPoint and EPUB files are converted to text in the page before sending.
- **Talk while it works**: what you add while the model is working reaches it before its next step, without waiting for the reply to finish; or queue it for after the turn.
- **Memory and skills**: the model can save and search memories; pinned memories go into the system prompt. New memories are checked for near-duplicates first, and the model is asked to update or merge the existing one instead of piling up copies; rewrites can be undone. Skills are shown to the model as a name and one line, and loaded in full only when used; duplicate skills are tidied up periodically.
- **Supervisor mode**: a cloud model plans and reviews, a local model executes.
- **Hands-off mode**: file writes and commands in this chat are approved automatically, and the reply ends with a list of what was auto-approved; after reading outside content it stops and asks again.
- **Turn summary**: under each reply, what changed and what you denied or what failed, taken from tool receipts rather than the model's own account.
- **Fixed tasks**: turn a routine into fixed steps that a local model follows; the model can also propose one, which you adopt, edit or ignore.
- **Long chats**: early turns are compacted automatically when the context fills up (or on demand); summaries can be viewed and undone. With many tool calls you get a check-in every 64 calls, and can pause anytime to ask for a progress report.
- **Guard rails**: repeated calls and loops are stopped; quoted local file contents and table figures in answers are checked against the source; each question has a call budget; outside content read by tools is wrapped as "this is outside material" before the model sees it; in chats that read outside content, each long-term memory write needs your approval; the backend only accepts requests from its own page.
- **Also**: chats stored in local SQLite (full-text search, optional semantic search), private mode, import/export, a diagnostics page, a warm theme with custom wallpapers, and a desktop app (Electron).

> How well the guard rails work depends heavily on the model; results may differ with another model.

## Requirements

| Required | Notes |
|---|---|
| Windows 10/11 x64 | Other systems untested |
| Node.js ≥ 22.13 | The backend uses the built-in `node:sqlite` |
| pnpm (`corepack enable`) | Only for building the frontend |
| llama.cpp's `llama-server.exe` | Only for local models; download it yourself. Newer is better, new models often need a recent build |
| GGUF model files | In one folder |

| Optional | For |
|---|---|
| WSL2 (Ubuntu) | Running commands in an isolated copy |
| `llama-fit-params.exe`, `llama-bench.exe` next to `llama-server.exe` | Fit estimates and speed tests for local models |
| An API key for a remote service | When not running a local model, or for supervisor mode |

## Getting started

```powershell
git clone <repository-url> inkfall
cd inkfall\web
corepack pnpm install
node build-local.mjs        # output goes to web\dist
cd ..
node server\index.mjs       # open http://127.0.0.1:8093
```

The first run walks you through choosing the inference engine (`llama-server.exe`) and the model folder, or connecting a remote API. Everything can be changed later in Settings.

Data (chats, settings, memories, keys) lives in `server\data\` by default and is never committed. To keep it elsewhere, set `WORKBENCH_DATA_DIR` before starting.

**Working on the frontend**: in another terminal run `cd web; node dev-local.mjs` and open http://localhost:8092 (hot reload; requests are forwarded to the backend on 8093).

**Desktop app**: see [`desktop/README.md`](desktop/README.md).

Ports: 8091 llama-server, 8092 frontend dev server, 8093 backend.

## Layout

```
server/   Node backend: model processes, API forwarding, tool loop, MCP, memory, skills (no third-party dependencies; see server/README.md)
web/      Frontend (React + rspack)
desktop/  Electron desktop shell
scripts/  One-command test runner
```

## Tests

No real model and no network needed. Install the dependencies in `web/` first, then from the repository root:

```powershell
npm test
```

This runs every test file under `server/tests/` and `web/tests/` one by one and prints a pass/fail summary. To run only files whose name contains a word: `node scripts/test-all.mjs pipeline`; a single file also works with `node --test server/tests/pipeline.test.mjs`.

Type check and lint:

```powershell
cd web; corepack pnpm run type; corepack pnpm run lint
```

## License

MIT, see [`LICENSE`](LICENSE). The frontend started from deepseek-ai/chat-demo (MIT), the skills part follows NousResearch/hermes-agent (MIT), and the fonts are OFL; see [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md). Inkfall is not affiliated with DeepSeek or Nous Research.
