<p align="center">
  <img src="desktop/build/icon.png" width="88" alt="Inkfall">
</p>
<h1 align="center">Inkfall</h1>
<p align="center"><strong>A local-first AI agent for Windows, macOS and Linux</strong><br>
Bring your own model to read a project, edit files and run commands. Review edits before they land and check the results afterward.</p>

<p align="center">
  <a href="https://github.com/inkfall-app/inkfall/releases/latest"><img src="https://img.shields.io/github/v/release/inkfall-app/inkfall?label=release&amp;color=996536" alt="Latest release"></a>
  <a href="https://github.com/inkfall-app/inkfall/actions/workflows/test.yml"><img src="https://github.com/inkfall-app/inkfall/actions/workflows/test.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-52675c" alt="MIT"></a>
</p>
<p align="center">
  <strong><a href="https://github.com/inkfall-app/inkfall/releases/latest">Download</a></strong> &nbsp; · &nbsp;
  <a href="README.md">简体中文</a> &nbsp; · &nbsp;
  <a href="https://github.com/inkfall-app/inkfall/issues">Report an issue</a>
</p>
<p align="center"><sub>Windows 10/11 x64 · macOS (Apple silicon and Intel, experimental) · Linux x64 (experimental)</sub></p>

## First run

1. Get the installer from [Releases](https://github.com/inkfall-app/inkfall/releases/latest): Windows 10/11 x64, or experimental builds for macOS (Apple silicon and Intel) and Linux x64. The installers are unsigned, so compare the SHA-256 with the release notes (on Windows, run `Get-FileHash .\Inkfall-Setup-*.exe` in PowerShell). macOS blocks the first launch: go to System Settings → Privacy & Security and choose Open Anyway.
2. Choose a model. Inkfall works with multiple inference engines. You can use the built-in llama.cpp model manager or connect to Ollama, LM Studio, or other local and cloud services through an OpenAI-compatible API. **The built-in model manager** requires [llama.cpp](https://github.com/ggml-org/llama.cpp/releases) (`llama-server.exe`, or `llama-server` on macOS and Linux) and a folder of GGUF models. Keep `llama-fit-params.exe` and `llama-bench.exe` from the same release next to it for fit estimates and speed tests. **Cloud inference** needs only an OpenAI-compatible endpoint and an API key. **With Ollama**, raise the context length to 32K or more in its settings first: with less than 24 GB of VRAM it defaults to 4K and silently drops older content that doesn’t fit. Inkfall reads the real size from Ollama and LM Studio, compacts before it fills up, and warns you when it is too small.
3. Open a sample project and ask “How do I run this? Read the README and entry point first. Leave the files unchanged.” Once you’ve checked the answer, ask Inkfall to fill in the missing setup instructions.

## From reading a project to updating its README

[![Demo: ask about a project, review the README edit, approve it, then undo it](assets/demo/inkfall-demo-en.gif)](assets/demo/inkfall-demo-en.mp4)

<sub>32 seconds. Click for the full-resolution video.</sub>

| Before a file changes you see one line: which file, how many lines, and the first change | After each turn: what actually changed, with one-click undo |
|---|---|
| ![File-change approval card](assets/screenshots/en-approval.png) | ![Turn summary and undo](assets/screenshots/en-done.png) |

<sub>Demo project with simulated API responses. The demo and screenshots show the main branch. Wording may differ in the released app.</sub>

## Models and workspaces

| Task | How Inkfall helps |
| --- | --- |
| Fit a model to your GPU | Estimate VRAM use, see how many MoE expert layers to keep in system memory and track actual generation speed. |
| Review local work with a cloud model | In supervisor mode, a cloud model plans and reviews while a local model executes. |
| Verify what changed | The turn summary uses tool results to show completed, rejected and failed operations. You can undo supported file edits. |
| Repeat a workflow | Save recurring steps, load skills on demand and undo merges of similar memories. |

## Data and permissions

- With the bundled backend, the desktop app stores chats, settings and memories in the `data` folder under the app’s user data directory. Cloud providers receive the conversation and file content included in requests. Supervisor mode also uses a cloud model.
- Once you pick a working folder during first-run setup, commands from cloud models **run directly on your machine, not in a sandbox**. Each program asks the first time it is used in a chat; deleting, pushing and other risky actions ask every time. Local models can't edit files or run commands by default. For isolation, switch to WSL2 mode in Settings → Tools: commands run in a copy of the workspace and new or modified files come back only after you approve them. This needs WSL2 (Ubuntu).
- Hands-off mode can approve writes and commands for the current chat. Keep manual approvals enabled for unfamiliar projects. Some backend messages are still in Chinese.
- The model can read web pages and edit files in the same turn. Once it has read your files, addresses it writes itself need your approval, so file content can’t slip out inside a URL. Links you gave it, search results, links found on pages and common documentation sites open directly.

<details>
<summary>Explore all features</summary>

- **Local models**: starts and stops llama.cpp's `llama-server`. The settings page estimates whether each model fits your GPU and how to place it, using the same algorithm as `llama-server --fit` (for MoE models it suggests how many expert layers to keep in RAM). It records real generation speed while running, and can run `llama-bench` on demand.
- **Remote APIs**: connect several OpenAI-compatible services at once (DeepSeek, OpenAI, OpenRouter, SiliconFlow, Qwen/DashScope, Kimi, Zhipu GLM, Ollama, LM Studio or a custom URL) and switch between them from the model menu in the input box. When the balance runs out, the error links straight to that provider's top-up page (built in for official providers, detected for one-api / new-api relays, or set by you).
- **Tools**: list folders, read, search and write files, read web pages, web search, search past chats.
- **Running commands**: after first-run setup they run directly on the host (trusted mode), asking first for new programs and risky actions. You can switch to a copy of the workspace inside WSL2, where new and changed files come back only after you approve them and offline commands with default memory run without asking (configurable).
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
- **New version notice**: asks GitHub for the latest version once a day and shows a small dot next to Settings when there is one. Nothing is downloaded automatically, and you can turn it off in Settings.
- **Also**: chats stored in local SQLite (full-text search, optional semantic search), private mode, import/export, a diagnostics page, a warm theme with custom wallpapers, and a desktop app (Electron).

> How well the guard rails work depends heavily on the model; results may differ with another model.

</details>

## Run from source

| Required | Notes |
|---|---|
| Windows 10/11 x64, or Linux x64 and macOS (both experimental) | macOS has only been tested automatically on GitHub-hosted Macs; Linux only on Ubuntu 24.04. No WSL2 isolation or local OCR there, so commands need trusted mode. API keys are protected by file permissions only |
| Node.js ≥ 22.13 | The backend uses the built-in `node:sqlite` |
| pnpm (`corepack enable`) | Only for building the frontend |

```powershell
git clone https://github.com/inkfall-app/inkfall.git inkfall
cd inkfall\web
corepack pnpm install
node build-local.mjs        # output goes to web\dist
cd ..
node server\index.mjs       # open http://127.0.0.1:8093
```

The first run walks you through choosing the inference engine (`llama-server.exe`) and the model folder, or connecting a remote API. Everything can be changed later in Settings.

Data (chats, settings, memories, keys) lives in `server\data\` by default and is ignored by Git by default. To keep it elsewhere, set `WORKBENCH_DATA_DIR` before starting. API keys entered in the app and MCP sign-in tokens are encrypted with Windows DPAPI, so you will need to enter them again on another PC or Windows account. Keys in `config.local.json` or in an MCP server's environment variables and headers are still plain text.

**On a Linux server** (experimental, no desktop needed): as a regular user, install it as a service that starts at boot, then reach it from your own computer through an SSH tunnel.

```bash
# On the server, pick one
node server/service.mjs install                      # from source, with the frontend already built
ELECTRON_RUN_AS_NODE=1 /opt/Inkfall/inkfall /opt/Inkfall/resources/server/service.mjs install   # from the deb

# On your own computer: keep this window open, then open http://127.0.0.1:8093
ssh -N -L 8093:127.0.0.1:8093 user@server
```

- If 8093 is already taken on your computer (for example, Inkfall is running there too), use `-L 18093:127.0.0.1:8093` and open http://127.0.0.1:18093. Web sign-in for MCP servers would then return to the wrong port, so use the same port on both sides when you need to sign in.
- `install --port 9000` changes the server port, `status` shows the state, and `uninstall` removes the service but keeps chats and settings. Logs: `journalctl --user -u inkfall`.
- This address has **no password**. The backend listens only on the server's own 127.0.0.1, so it can't be reached from outside, but other users who can log in to that server can open it and run commands as you. Don't install it on a shared server.
- If the tunnel drops, the reply in progress stops and what has arrived stays on the page. After reconnecting, click Retry to save it, then Continue.
- Folders and model paths in Settings are paths on the server, and commands run there too.

**Working on the frontend**: in another terminal run `cd web; node dev-local.mjs` and open http://localhost:8092 (hot reload; requests are forwarded to the backend on 8093).

**Desktop app**: see [`desktop/README.md`](desktop/README.md).

Ports: 8091 llama-server, 8092 frontend dev server, 8093 backend.

## Project layout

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

## License and credits

MIT, see [`LICENSE`](LICENSE). The frontend started from deepseek-ai/chat-demo (MIT), the skills part follows NousResearch/hermes-agent (MIT), and the fonts are OFL; see [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md). Inkfall is not affiliated with DeepSeek or Nous Research.
