<p align="center">
  <img src="desktop/build/icon.png" width="88" alt="Inkfall">
</p>
<h1 align="center">Inkfall 墨雨</h1>
<p align="center"><strong>本地优先的 AI 助手，支持 Windows、Mac 和 Linux</strong><br>
用自己的模型读项目、改文件、跑命令。动手前看改动，完成后逐项核对。</p>

<p align="center">
  <a href="https://github.com/inkfall-app/inkfall/releases/latest"><img src="https://img.shields.io/github/v/release/inkfall-app/inkfall?label=release&amp;color=996536" alt="最新版本"></a>
  <a href="https://github.com/inkfall-app/inkfall/actions/workflows/test.yml"><img src="https://github.com/inkfall-app/inkfall/actions/workflows/test.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-52675c" alt="MIT"></a>
</p>
<p align="center">
  <strong><a href="https://github.com/inkfall-app/inkfall/releases/latest">下载</a></strong> &nbsp; · &nbsp;
  <a href="README.en.md">English</a> &nbsp; · &nbsp;
  <a href="https://github.com/inkfall-app/inkfall/issues">反馈问题</a>
</p>
<p align="center"><sub>Windows 10/11 x64 · macOS（M 系列、Intel，试验中）· Linux x64（试验中）</sub></p>

## 第一次使用

1. 从[发布页](https://github.com/inkfall-app/inkfall/releases/latest)下载安装包：Windows 10/11 x64，或试验中的 macOS（M 系列、Intel）和 Linux x64。安装包都未签名，可以对照发布页的 SHA-256（Windows 用 PowerShell 的 `Get-FileHash .\Inkfall-Setup-*.exe`）。Mac 第一次打开会被系统拦住，要到「系统设置 → 隐私与安全性」点「仍要打开」。
2. 选择模型。Inkfall 不绑定特定推理引擎。除内置的 llama.cpp 模型管理外，也可通过 OpenAI 兼容接口连接 Ollama、LM Studio 或其他本地及云端推理服务。**使用内置模型管理**需要 [llama.cpp](https://github.com/ggml-org/llama.cpp/releases) 的 `llama-server.exe`（Mac、Linux 上叫 `llama-server`）和 GGUF 模型目录。同一发布包里的 `llama-fit-params.exe`、`llama-bench.exe` 放在旁边，才能估算显存和测速。**使用云端**只需配置兼容 OpenAI 的接口和密钥。**用 Ollama** 时，建议先在它的设置里把上下文长度调到 32K 以上：显存不到 24 GB 时它默认只留 4K，装不下的旧内容会被悄悄丢掉。Inkfall 会读取 Ollama 和 LM Studio 实际给的长度，快满时先压缩，太小时提醒你。
3. 选一个示例项目，试着问「这个项目怎么启动？先读 README 和入口文件，暂时不要修改。」确认回答后，再让它补全安装步骤。

## 从读懂项目到改好文档

![模型先列目录、读文件，再回答](assets/screenshots/chat.png)

| 改文件前先问你：一行说清改哪个文件、第一处改了什么 | 每轮结束列出实际改了什么，可以一键撤销 |
|---|---|
| ![改文件的确认卡片](assets/screenshots/approval.png) | ![本轮操作摘要和撤销](assets/screenshots/done.png) |

[看 32 秒演示视频（英文界面）](assets/demo/inkfall-demo-en.mp4)

<sub>演示使用示例项目和模拟 API 响应。截图来自主分支，已发布版本的界面文字可能略有不同。</sub>

## 模型与工作区

| 你想做什么 | Inkfall 如何处理 |
| --- | --- |
| 判断模型能不能放进显存 | 根据显卡估算模型占用，为 MoE 模型建议放入内存的专家层数，并记录实际生成速度。 |
| 用云端模型复核本地工作 | 主管模式让云端模型规划和复核，本地模型执行。 |
| 确认文件到底改了什么 | 操作摘要来自工具返回的结果，列出成功、拒绝和失败的操作，支持撤销文件改动。 |
| 复用常做的工作 | 保存固定步骤，按需加载技能。长期记忆写入前会查重，合并后可以撤销。 |

## 数据与权限

- 桌面版使用内置后端时，聊天、设置和记忆默认保存在应用用户目录的 `data` 下。使用云端模型时，请求中的对话和相关文件内容会发给所选服务商。主管模式也会调用云端模型。
- 按首次引导选好工作文件夹后，云端模型的命令**直接在你的电脑上运行，不经过沙盒**：同一对话里每个程序第一次用会问你，删除、推送等危险操作每次都问。本地模型默认不能改文件或跑命令。想要隔离，可以在「设置 → 工具」改成 WSL2 模式：命令在工作区副本里运行，新增和修改的文件经批准后才导回，需要先装 WSL2（Ubuntu）。
- 放手模式可自动批准本次对话的写入和命令。处理陌生项目时，建议保留逐次确认。
- 模型可以一边查网页一边改文件。读过你的文件后，它自己拼的网址要你确认，免得文件内容被夹在网址里发出去；你给的、搜到的、网页里现成的链接，以及常见文档站直接打开。

<details>
<summary>查看完整功能清单</summary>

- **本地模型管理**：启动、停止 llama.cpp 的 `llama-server`。打开设置页时，用和 `llama-server --fit` 相同的算法估算每个模型在你这张卡上能不能跑、该怎么放（MoE 模型会给出「专家层放内存几层」的推荐值）；运行中记录实际生成速度，也可以手动跑一次 `llama-bench`。
- **外部接口**：可以同时接几家 OpenAI 兼容的服务（DeepSeek、OpenAI、OpenRouter、硅基流动、通义、Kimi、智谱、Ollama、LM Studio 或自定义地址），在输入框的模型菜单里切换。余额不足时报错旁边直接给充值页链接（官方服务商内置，one-api / new-api 搭的中转站自动识别，也可以自己填）。
- **工具**：列目录、读文件、搜文件、写文件、读网页、联网搜索、搜往期聊天记录。
- **运行命令**：首次引导后默认直接在本机跑（信任模式），新程序和危险操作会先问你。也可以改成在 WSL2 里的副本中跑，新增和修改的文件经你审批后才导回；断网、默认内存的命令不用每次确认（可以关）。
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
- **新版本提醒**：每天向 GitHub 查一次最新版本号，有新版就在设置旁亮一个小点；不会自动下载，可以在设置里关掉。
- **其它**：聊天记录存在本机 SQLite（全文搜索，可选按语义搜索）、隐私模式、导入导出、诊断页、暖色主题和自选壁纸、桌面版（Electron）。

> 防护效果和模型强相关，换了模型结果可能不同。

</details>

## 从源码运行

| 必须 | 说明 |
|---|---|
| Windows 10/11 x64，或 Linux x64、macOS（都在试验中） | macOS 只在 GitHub 的苹果机器上自动测过，没有真人试过；Linux 只在 Ubuntu 24.04 上试过；没有隔离运行（WSL2）和本机 OCR，命令要用信任模式；密钥不加密，只靠文件权限 |
| Node.js ≥ 22.13 | 后端用到内置的 `node:sqlite` |
| pnpm（`corepack enable`） | 只有构建前端时用 |

```powershell
git clone https://github.com/inkfall-app/inkfall.git inkfall
cd inkfall\web
corepack pnpm install
node build-local.mjs        # 产物在 web\dist
cd ..
node server\index.mjs       # 打开 http://127.0.0.1:8093
```

第一次打开会有引导：选推理引擎（`llama-server.exe`）和模型文件夹，或者接一家外部接口。之后都能在「设置」里改。

数据（聊天记录、设置、记忆、密钥）默认放在 `server\data\`，默认受 .gitignore 排除。想放别处，启动前设环境变量 `WORKBENCH_DATA_DIR`。在界面里填的接口密钥和 MCP 登录凭证用 Windows 自带的 DPAPI 加密，换电脑或换 Windows 用户后要重新填；写在 `config.local.json` 或 MCP 服务的环境变量、请求头里的密钥仍是明文。

**放在 Linux 服务器上用**（试验中，不需要桌面）：用普通用户在服务器上装成开机自启的服务，再从自己的电脑走 SSH 隧道访问。

```bash
# 服务器上，二选一
node server/service.mjs install                      # 从源码运行，前端要先构建好
ELECTRON_RUN_AS_NODE=1 /opt/Inkfall/inkfall /opt/Inkfall/resources/server/service.mjs install   # 装了 deb

# 自己的电脑上，窗口别关，然后打开 http://127.0.0.1:8093
ssh -N -L 8093:127.0.0.1:8093 用户名@服务器地址
```

- 自己电脑的 8093 已被占用（比如本机也开着 Inkfall）时，写成 `-L 18093:127.0.0.1:8093`，打开 http://127.0.0.1:18093 。这时 MCP 服务的网页登录会跳回错的端口，要登录时请让两边端口一致。
- `install --port 9000` 换服务器上的端口；`status` 看状态；`uninstall` 去掉服务，聊天记录和设置不动；日志用 `journalctl --user -u inkfall` 看。
- 打开这个地址**不用密码**。后端只听服务器自己的 127.0.0.1，外面连不进来，但能登录这台服务器的其他用户可以打开它，并以你的身份运行命令。多人共用的服务器不要装。
- 隧道断了（合上笔记本、断网），正在生成的回答会停下，已经出来的部分留在页面上。重新连上后点「重试」保存，再点「继续生成」。
- 设置里的文件夹、模型路径都是服务器上的路径，命令也在服务器上运行。

**改前端时**：另开一个终端 `cd web; node dev-local.mjs`，打开 http://localhost:8092 （热更新，请求转给 8093 的后端）。

**桌面版**：见 [`desktop/README.md`](desktop/README.md)。

端口：8091 llama-server，8092 前端开发服务器，8093 后端。

## 项目结构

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

## 许可证与致谢

MIT，见 [`LICENSE`](LICENSE)。前端最初来自 deepseek-ai/chat-demo（MIT），技能部分参照 NousResearch/hermes-agent（MIT），字体用 OFL，详见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。Inkfall 与 DeepSeek、Nous Research 都没有关联。
