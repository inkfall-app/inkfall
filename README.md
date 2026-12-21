# Inkfall（墨雨）

**本地优先的个人 agent 外壳。模型你自己选，工具、记忆、审批和防护由它来管。**

*A local-first personal agent harness for Windows. Bring your own model (llama.cpp GGUF or any OpenAI-compatible API); Inkfall handles tools, memory, approvals and guard rails.* **[English README](README.en.md)**

> 状态：个人项目，目前只在 Windows 10/11 x64 上用过。界面以中文为主，有英文翻译。

![模型先列目录、读文件，再回答](assets/screenshots/chat.png)

| 改文件前先问你：一行说清改哪个文件、第一处改了什么 | 每轮结束列出实际改了什么，可以一键撤销 |
|---|---|
| ![改文件的确认卡片](assets/screenshots/approval.png) | ![本轮操作摘要和撤销](assets/screenshots/done.png) |

<sub>截图用的是演示数据和一个假的 OpenAI 兼容接口。</sub>

## 它做什么

模型负责思考，Inkfall 负责模型以外的一切：

- **本地模型管理**：启动、停止 llama.cpp 的 `llama-server`。打开设置页时，用和 `llama-server --fit` 相同的算法估算每个模型在你这张卡上能不能跑、该怎么放（MoE 模型会给出「专家层放内存几层」的推荐值）；运行中记录实际生成速度，也可以手动跑一次 `llama-bench`。
- **外部接口**：可以同时接几家 OpenAI 兼容的服务（DeepSeek、OpenAI、OpenRouter、硅基流动、通义、Kimi、智谱、Ollama、LM Studio 或自定义地址），在输入框的模型菜单里切换。余额不足时报错旁边直接给充值页链接（官方服务商内置，one-api / new-api 搭的中转站自动识别，也可以自己填）。
- **工具**：列目录、读文件、搜文件、写文件、读网页、联网搜索、搜往期聊天记录。
- **运行命令**：默认在 WSL2 里的副本中跑，新增和修改的文件经你审批后才导回；断网、默认内存的命令不用每次确认（可以关）。也可以改成直接在本机跑（信任模式）。
- **MCP**：本机（stdio）和远程（HTTP / SSE）两种连接，两代协议，OAuth 登录，资源、提示模板、追问、采样都支持。另有插件和钩子。
- **附件**：图片、文本、代码、表格；PDF 取出文字（扫描件取页面图片），Word、Excel、PPT、EPUB 在页面里转成文字后再发。
- **回答中接着说**：模型干活时补充的话，会在它下一步之前送到，不用等它说完；也可以排到这一轮结束后再发。
- **记忆和技能**：模型可以记事、搜记忆；常驻记忆拼进系统说明。写记忆前先查重，相近的让模型改原来那条或合并，不再一条条重复记，改写可撤销。技能只把名字和一句话描述给模型，用到再读全文；会定期整理重复的技能。
- **主管模式**：云端模型规划和复核，本地模型执行。
- **放手模式**：本次对话里的写文件和命令可以自动批准，回答结束时列出自动批准了哪些操作；读过外部资料后会停下来重新问你。
- **本轮操作摘要**：每轮结束在回复下方列出改了什么、哪些被你拒绝或失败了，以工具回执为准，不信模型的自述。
- **固定任务**：把反复做的流程定成步骤，本地模型按步骤执行；模型也可以主动提议一个固定任务，你选采用、改一改或忽略。
- **长对话**：上下文快满时自动压缩早期轮次（也可以手动），总结可查看、可撤销。工具调用多时每 64 次提示一次，可以随时暂停让模型先汇报进度。
- **防护**：防止重复调用、死循环；回答里引用的本地文件内容和表格数值会去核对；每个问题有调用预算；工具读到的外部内容会包上「这是外部资料」的说明再给模型；读过外部资料的对话里，写长期记忆要你逐条确认；后端只接受自己页面发来的请求。
- **其它**：聊天记录存在本机 SQLite（全文搜索，可选按语义搜索）、隐私模式、导入导出、诊断页、暖色主题和自选壁纸、桌面版（Electron）。

> 防护效果和模型强相关，换了模型结果可能不同。

## 需要准备

| 必须 | 说明 |
|---|---|
| Windows 10/11 x64 | 其它系统没试过 |
| Node.js ≥ 22.13 | 后端用到内置的 `node:sqlite` |
| pnpm（`corepack enable`） | 只有构建前端时用 |
| llama.cpp 的 `llama-server.exe` | 跑本地模型才需要，自己下载；越新越好，新模型往往要新版本 |
| GGUF 模型文件 | 放在同一个文件夹里 |

| 可选 | 用途 |
|---|---|
| WSL2（Ubuntu） | 「运行命令」在隔离副本里跑 |
| 同目录的 `llama-fit-params.exe`、`llama-bench.exe` | 本地模型的估算和测速 |
| 外部接口的 API key | 不跑本地模型、或用主管模式时 |

## 开始用

```powershell
git clone <仓库地址> inkfall
cd inkfall\web
corepack pnpm install
node build-local.mjs        # 产物在 web\dist
cd ..
node server\index.mjs       # 打开 http://127.0.0.1:8093
```

第一次打开会有引导：选推理引擎（`llama-server.exe`）和模型文件夹，或者接一家外部接口。之后都能在「设置」里改。

数据（聊天记录、设置、记忆、密钥）默认放在 `server\data\`，不会进 git。想放别处，启动前设环境变量 `WORKBENCH_DATA_DIR`。

**改前端时**：另开一个终端 `cd web; node dev-local.mjs`，打开 http://localhost:8092 （热更新，请求转给 8093 的后端）。

**桌面版**：见 [`desktop/README.md`](desktop/README.md)。

端口：8091 llama-server，8092 前端开发服务器，8093 后端。

## 目录

```
server/   Node 后端：模型进程、接口转发、工具循环、MCP、记忆、技能（无第三方依赖，说明见 server/README.md）
web/      前端（React + rspack）
desktop/  Electron 桌面外壳
scripts/  一键测试脚本
```

## 测试

都不需要真模型，也不联网。先在 `web/` 里装好依赖，然后在仓库根目录：

```powershell
npm test
```

会逐个串行跑 `server/tests/` 和 `web/tests/` 下的全部测试文件，最后汇总通过和失败。只跑文件名含某个词的：`node scripts/test-all.mjs pipeline`；单个文件也可以直接 `node --test server/tests/pipeline.test.mjs`。

类型检查和代码检查：

```powershell
cd web; corepack pnpm run type; corepack pnpm run lint
```

## 许可证

MIT，见 [`LICENSE`](LICENSE)。前端最初来自 deepseek-ai/chat-demo（MIT），技能部分参照 NousResearch/hermes-agent（MIT），字体用 OFL，详见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。Inkfall 与 DeepSeek、Nous Research 都没有关联。
