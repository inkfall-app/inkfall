# Inkfall 后端（server/）

Node.js 22 内置模块实现，**无第三方依赖**，不用 `npm install`。只监听 `127.0.0.1`。

职责：管理 llama-server 进程、把前端的模型请求流式转发给它、提供显存/模型列表/日志。

## 启动

```powershell
node server/index.mjs
```

启动时会探测一次 8091：已有模型服务在跑就接管为 `external`（不控制它，只显示和转发），否则 `stopped`。
**不会自动启动 llama-server。** Ctrl+C 退出时只停本程序自己启动的进程。

## 接口

请求由 `guard.mjs` 检查来源。所有请求的 `Host` 必须是本机名字。只有 OAuth 回调的 GET 可以跨站访问 API，由一次性 `state` 校验。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/status` | `{ llama, vram }`。每次查询前重新探测外部实例（外部服务关了会变 `stopped`，出现了会接管） |
| POST | `/api/llama/start` | 可选 body `{model, ctx, cpuMoe, threads}`，立即返回 202，前端轮询 status 看就绪 |
| POST | `/api/llama/stop` | 只能停自己启动的；外部实例返回 409 |
| GET | `/api/llama/logs?since=<seq>` | 本程序启动的进程的输出，环形缓冲，每次最多 200 行 |
| GET | `/api/models` | 扫描 `modelsDir`（最多 2 层）里的 `.gguf`，分卷只列第一卷 |
| GET | `/api/route` | 返回 `{ route, remote: { configured, host, model } }` |
| POST | `/api/route` | 可选 body `{route, mode}`。校验通过后存入会话库并立即生效，返回同 GET。非法值返回 400 |
| GET | `/api/profile` | 当前命中的模型档案 `{ profile: { id, capabilities }, model }`；前端据此显示开关 |
| GET / POST | `/api/remote/settings` | 返回 `{ baseUrl, model, host, keySet, keySource, sources: { baseUrl, model }, configured }`。POST 提交要改的 `{ baseUrl?, model? }`，保存后立即生效；外部接口路由正在使用时不能清除地址或模型名 |
| POST | `/api/remote/key` | 提交 `{ apiKey }`，空字符串清除界面保存的密钥；返回与设置接口相同的状态 |
| POST | `/api/remote/test` | 提交 `{}`，用已保存的地址和密钥请求 `<baseUrl>/models`（10 秒超时）；返回 `{ ok: true, models }` 或 `{ ok: false, error }` |
| GET | `/api/remote/models` | 返回 `{ models: string[], error?: string, cachedAt?: number }`。成功时当前模型排在首位，`cachedAt` 为获取列表时的 Unix 毫秒时间戳。成功结果在内存缓存 10 分钟，`?refresh=1` 强制刷新，地址或密钥变更时清除缓存。未配置时返回 `{ models: [] }`，上游失败时返回 HTTP 200 和 `{ models: [], error }` |
| GET/POST | `/api/tools` | GET：当前可用 / 不可用的工具及原因、工具设置、被环境变量固定的项。POST：修改工具设置（只提交要改的项），校验通过后立即生效并存进会话库；见 `docs/design/05-工具循环.md` |
| GET | `/api/fs/dirs?path=…` | 选工作区文件夹用：只返回子文件夹名；不带 `path` 返回起点（主目录 + 盘符） |
| GET | `/api/mcp` | 返回 `{ servers, approvals }`。服务状态带 `auth`、`transport` 和 `contentVersion` |
| POST / PATCH | `/api/mcp/servers` / `/api/mcp/servers/:id` | HTTP 服务可填 `oauth: { clientId?, clientSecret?, scopes? }`。响应的 `server.oauth` 为 `{ clientId, hasClientSecret, scopes }` |
| POST | `/api/mcp/servers/:id/oauth/start` | 返回 `200 { authorizationUrl }`。缺少客户端时返回 `409 { error, auth, authError, redirectUri }` |
| GET | `/api/mcp/oauth/callback` | OAuth 浏览器回调，校验 `state` 和 `iss`，换令牌和重连，返回 200 或 400 HTML |
| POST | `/api/mcp/servers/:id/oauth/logout` | 可选 `{ forgetClient: true }`。清除令牌、断开连接，返回 `200 { server }` |
| GET | `/api/approvals` | 返回 `{ approvals }`，包括待答的工具审批、追问和采样卡片 |
| POST | `/api/approvals/:id` | 提交 `{ decision, content? }`，返回 `{ id, decision }`。普通工具为 `once / always / deny`。提供 `sessionGrant` 的执行卡支持 `allow_session`，只提交决定，范围由后端从提案取得。读过外部资料时提交 `allow_session` 返回 400。追问为 `accept / decline / cancel`，采样为 `once / deny`。接受表单时提交 `content` 对象，答案无效返回 400，卡片已结束返回 404 |
| GET | `/api/exec/grants?session=<id>` | 返回 `{ grants: [{ id, kind, value, packages? }] }`，走本机来源检查。`directory` 的值为工作区内的相对目录，空字符串表示整个工作区。`program` 记录解析后的程序路径及 `packages` 布尔值。授权只存在内存中 |
| DELETE | `/api/exec/grants/:id` | 撤销该授权，走本机来源检查。成功返回 204，编号不存在或已失效返回 404 |
| GET | `/api/exec/env` | 读取当前工作区依赖环境，返回 `{ workspace, exists, sizeBytes, overLimit, maxMb, tools: { venv, pip, npm }, packageProblem }`。需先通过 WSL2 检测 |
| DELETE | `/api/exec/env` | 清空当前工作区依赖环境，返回清空后的信息。可附 `?workspace=…` 核对当前路径。执行任务、后端检测或工作区变化时返回 409 |
| GET | `/api/mcp/servers/:id/resources` | 按需连接，返回 `{ resources, templates }`，资源项有 `uri`，模板项有 `uriTemplate`；共用 `name`、可选的 `title`、`description`、`mimeType`、`size` |
| GET | `/api/mcp/servers/:id/resource?uri=…` | 读指定资源，返回 `{ uri, text, truncated }`。服务需要追问时返回 400 |
| GET | `/api/mcp/servers/:id/prompts` | 返回 `{ prompts }`，各项有 `name`、`arguments`（`name`、可选的 `description`、`required`），可附 `title`、`description` |
| POST | `/api/mcp/servers/:id/prompts/get` | 提交 `{ name, arguments }`。参数须满足模板的必填要求，每项为不超过 2 000 字的字符串。返回 `{ text, truncated }`。服务需要追问时返回 400 |
| GET | `/api/toolcalls` | 最近 50 次工具调用（名称、参数、结果前 2000 字、耗时、是否出错），不落盘 |
| GET | `/api/rewrites` | 最近 20 条请求改写记录（改写前 / 改写后），给请求检查器用 |
| POST | `/llm/anthropic/v1/files` | 上传图片（multipart 的 `file` 字段，可带 `purpose`）；只收 JPEG / PNG / GIF / WebP，≤20 MB，存本机会话库，返回 FileObject |
| GET | `/llm/anthropic/v1/files/:id` | 读取图片的 FileObject 元数据 |
| DELETE | `/llm/anthropic/v1/files/:id` | 删除本机图片，返回 `{ id, type: 'file_deleted' }` |
| POST | `/llm/anthropic/v1/messages` | 按模型档案改写中立请求（`pipeline.mjs`），再发往 llama-server 或外部接口；`think-tags` 档案在返回流里切分 `<think>`；本地路由有可用工具时改走 llama-server 的 `/v1/chat/completions` 跑工具循环（`tools/loop.mjs`） |
| GET | `/api/sessions` | 会话列表摘要（按更新时间倒序） |
| GET/PUT/PATCH/DELETE | `/api/sessions/:id` | 读 / 整条覆盖写（≤16 MB）/ 改标题 `{title}` / 删除（顺带删无人引用的原件） |
| GET / PUT / DELETE | `/api/wallpaper` | 读取、上传、删除当前自选壁纸。JPEG / PNG / WebP / AVIF / GIF 图片（≤16 MiB）存会话库，MP4 / WebM 视频（≤512 MiB）存 `<dataDir>/wallpaper/`，读取视频支持单段 HTTP Range 请求（206 / 416） |
| GET | `/api/wallpaper/info` | 返回当前壁纸的 `mime`、`size`（字节）、`updatedAt`（Unix 毫秒），或 `{ wallpaper: null }` |
| GET | `/api/wallpaper/engine` | Windows 上读取 Steam 的 Wallpaper Engine 创意工坊目录（431960）。返回目录检测结果 `found`、可导入视频 `items` 和不支持类型的计数 `unsupported` |
| GET / POST | `/api/wallpaper/engine/<id>/preview`、`/api/wallpaper/engine/<id>/use` | 获取条目内的 GIF / JPEG / PNG 预览，或复制视频并设为当前壁纸。导入成功时返回与 PUT 相同的壁纸元信息，只支持视频类 |
| GET | `/api/search?q=…` | 搜标题 + 提问 + 回答正文（不含思考），空格分词全部命中，最多 50 条，带片段；见 `docs/design/03-会话搜索.md` |
| GET/PUT | `/api/files/:id` | 附件原件，请求体即字节（≤32 MB），`content-type` 为 MIME |
| DELETE / POST / PUT / POST / POST | `/api/staging`、`/api/staging/sessions`、`/api/staging/files/:id`、`/api/staging/file-types`、`/api/staging/commit` | 历史导入暂存，commit 时一个事务替换全部；见 `docs/design/02-会话存储.md` |
| * | 其他 `/llm/*` | 原样转发到 llama-server：`/llm/models` → `/v1/models` |

MCP 资源和提示模板接口只对已启用的服务可用，读取和展开返回最多 40 000 字的纯文本，二进制内容显示为占位文字。用户发起这四个接口无需审批。模型经 `tool_search` 找到 `read_mcp_resource` 后，每次读取都需批准；结果标记为外部资料，正文和截断提示合计最多 20 000 字。走外部接口要打开全局 `tools.mcpOnRemote` 和服务的 `onRemote`。详见 `docs/design/10-MCP.md`。

MCP 服务状态的 `auth` 为 `none | needs_login | needs_client | logged_in`，可带 `authError`、`authScopes` 和 `expiresAt`（Unix 毫秒）。`status.transport` 为 `stdio | streamable-http | sse | null`。OAuth 凭据只存 `dataDir/mcp-oauth/<serverId>.json`。登录回调地址使用后端实际端口。完整字段和状态码见设计 10 第 7 步。

模型档案在 `server/profiles/*.json`（填表），钩子在 `server/hooks/`；规则见 `docs/design/01-接入层重构.md`。

状态值：`stopped | starting | running | external | stopping | error`。

`/llm` 转发：请求体、响应体都是 pipe 流式，不缓冲；客户端断开会取消上游请求，llama-server 随即停止生成；
转发时去掉 `x-api-key` / `authorization`；上游连不上返回 502。

## llama-server 启动参数

固定带：`-ngl -c -ctk -ctv -t --n-cpu-moe --jinja --reasoning-format none --host --port --cache-ram`，再追加 `extraArgs`。
`--reasoning-format none` 不能关：前端按 `<think>` 标签自己切分思考，llama.cpp 服务端切分在思考里出现
字面量 `<tool_call>` 时会把后半段思考漏进正文。

`--cache-ram` 限制旧对话提示词在主机内存中的缓存，llama.cpp 默认的 8 GB 在本机跑完几次长任务后挤满了内存，触发分页并拖慢了推理。设为 `0` 可关闭缓存，设为 `-1` 则不限制容量，切回缓存已淘汰或未缓存的旧对话时会重新处理一次提示词。

## 配置

`server/config.default.json` 是默认值；本机覆盖写 `server/config.local.json`（不入库，只写要改的字段，`llama` 子对象深合并）。

| 字段 | 默认 | 说明 |
|---|---|---|
| `host` / `port` | 127.0.0.1 / 8093 | 后端监听地址（8091 是模型，8092 是前端开发服务器） |
| `llama.exe` | `C:\llama-cpp\llama-server.exe`（示例） | |
| `llama.host` / `llama.port` | 127.0.0.1 / 8091 | |
| `llama.model` | qwen36-35b 的正常版 IQ4_XS（2026-11-17 前是消融版 huihui35b） | 默认模型路径 |
| `llama.ctx` | 65536 | `-c` |
| `llama.cpuMoe` | 40 | `--n-cpu-moe`，越大越省显存、越吃 CPU |
| `llama.threads` | 4 | `-t`，这台机器 CPU 不稳，别开太多 |
| `llama.ngl` | 99 | `-ngl` |
| `llama.cacheTypeK` / `cacheTypeV` | q8_0 | `-ctk` / `-ctv` |
| `llama.cacheRamMiB` | 2048 | `--cache-ram`，单位 MiB。Inkling-2-Mini 一段约 3 万 token 的对话缓存约 1.7 GB，超过上限的就不缓存 |
| `llama.extraArgs` | `[]` | 追加参数（所有模型） |
| `llama.modelExe` | Inkling-2-Mini → `C:\llama-cpp-inkling\llama-server.exe`（示例） | 按模型**文件名**（不区分大小写）换用另一个 llama-server（默认那版不认识 `inkling2` 架构）；状态和日志里能看到实际用的是哪个 |
| `llama.modelCpuMoe` | Inkling-2-Mini → `48` | 按模型文件名给 `--n-cpu-moe` 的默认值；模型面板选中这个模型时自动填上，仍可手改 |
| `llama.modelArgs` | Qwen3.6 MTP 模型 `["-np","1"]` | 按模型**文件名**（不区分大小写）追加的参数；同样不能覆盖受管理参数。该模型默认**不开 MTP**（本机实测开了反而慢 26%，见文末）；换了大显存要重新开，在 `config.local.json` 里写 `{"llama":{"modelArgs":{"Qwen3.6-35B-A3B-UD-IQ4_XS.gguf":["-np","1","--spec-type","draft-mtp","--spec-draft-n-max","2"]}}}` |
| `modelsDir` | `D:\models\gguf`（示例） | |
| `logDir` | `logs` | 相对 server/；每次启动一个 `llama-<时间>.log` |
| `dataDir` | `data` | 相对 server/；会话库 `workbench.db`（SQLite，WAL + synchronous=FULL）。环境变量 `WORKBENCH_DATA_DIR` 优先。需要 Node ≥ 22.13。这里还有 `llama-api-key`：工作台启动 llama-server 时带 `--api-key-file`，别的网页调不了本机模型（设计 09 第 1.5 项）；删掉会重新生成，正在跑的模型要重新加载 |
| `logRingSize` | 500 | 内存里保留的日志行数 |
| `remote.baseUrl` / `remote.model` | 空 | 可在「外部接口」设置后存入会话库；两项都齐才可切换路由。地址用 HTTPS，本机地址允许 HTTP，空路径自动补 `/v1` |
| `remote.apiKey` | 空 | 界面保存的密钥在 dataDir 的 `remote-api-key` 文件里；状态接口只返回是否已设置及来源 |
| `startTimeoutSec` | 300 | 超时未就绪会杀进程并报错 |

## 工具

只读工具（列目录、读文件、搜文件、搜聊天记录、读网页）在后端执行，本地模型和外部接口路由按设置提供。配置：

| 字段 | 默认 | 说明 |
|---|---|---|
| `tools.workspace` | 空 | 文件类工具只能读这个文件夹；空 = 不提供文件类工具。环境变量 `WORKBENCH_TOOLS_WORKSPACE` 优先 |
| `tools.projectNotes` | true | 每次请求读取工作区根目录的 `AGENTS.md`，不存在时读取 `工作台.md`。仅支持 UTF-8，最多 8000 字，超出会标注截断。只读模式也可读取。外部接口仅在开启 `tools.filesOnRemote` 时发送。环境变量 `WORKBENCH_TOOLS_PROJECT_NOTES` 优先 |
| `tools.userInstructions` | 空 | 「给模型的说明」，最多 4000 字。本机和外部接口请求都把它作为用户说明放入系统提示词 |
| `tools.execFiles` | true | 审批后新建或编辑工作区文本。新建文件可同时新建缺少的父目录。环境变量 `WORKBENCH_TOOLS_EXEC_FILES` 优先 |
| `tools.execCommand` | true | 允许执行命令。未启用信任模式时使用默认断网的 WSL2 和工作区的临时副本，运行和导回分别审批。环境变量 `WORKBENCH_TOOLS_EXEC_COMMAND` 优先 |
| `tools.execLocal` | false | 允许本机模型改文件和运行命令，每次单独审批。旧会话库曾保存启用 `execFiles` 或 `execCommand` 且未保存本项时，迁移为开启。环境变量 `WORKBENCH_TOOLS_EXEC_LOCAL` 优先 |
| `tools.execTrustedWorkspace` | 空 | 信任模式（设计 15 乙），仅限 Windows。值必须等于 `tools.workspace` 的绝对路径，且 `tools.execCommand` 开着才生效；换工作区后自动失效。命令直接在本机真实工作区运行，能联网，不再隔离。环境变量里去掉 `WORKBENCH_*` 和名字像密钥的变量。运行前后扫描工作区，文本改动进撤销日志（`exec.importExclude` 里的目录不跟踪）。系统级危险命令直接拒绝，下载执行、git push、全局安装、工作区外路径等逐次审批，不可会话授权。环境变量 `WORKBENCH_TOOLS_EXEC_TRUSTED_WORKSPACE` 优先 |
| `exec.limits.callsPerTurn` | 30 | 每轮改文件和命令的总调用数，整数 1–100。环境变量 `WORKBENCH_EXEC_CALLS_PER_TURN` 优先 |
| `exec.limits.commandsPerTurn` | 10 | 每轮命令调用数，整数 1–50。环境变量 `WORKBENCH_EXEC_COMMANDS_PER_TURN` 优先 |
| `exec.limits.commandMaxSeconds` | 600 | 单条命令上限（秒），整数 1–3600。未填 `timeout_ms` 时取 120 秒与该上限的较小值。环境变量 `WORKBENCH_EXEC_COMMAND_MAX_SECONDS` 优先 |
| `exec.limits.turnCommandSeconds` | 1800 | 每轮命令累计运行上限（秒），整数 1–7200。单条命令也受本轮剩余时间限制。环境变量 `WORKBENCH_EXEC_TURN_COMMAND_SECONDS` 优先 |
| `exec.wsl` | `Ubuntu-24.04`，`C:\Windows\System32\wsl.exe` | WSL2 发行版与 `wsl.exe` 绝对路径。需支持以 root 启动发行版、systemd 和 Python 3 |
| `exec.memoryDefaultMb` | 4096（4 GB） | `run_command` 省略 `memory_mb` 时的内存限额，也用于 WSL2 沙箱自检。配置和参数均以 MiB 为单位 |
| `exec.memoryMaxMb` | 12288（12 GB） | `memory_mb` 的上限。可申请 256 至该上限之间的整数值，每次审批仅绑定本次限额。配置要求 `256 ≤ memoryDefaultMb ≤ memoryMaxMb ≤ 65536`，两者均为整数 |
| `exec.importExclude` | `node_modules`、`.venv`、`venv`、`__pycache__`、`.pytest_cache`、`.mypy_cache`、`.tox`、`target` | 复制工作区和导回新目录时跳过的目录名称数组，保护路径独立排除 |
| `exec.packageHosts` | `pypi.org`、`files.pythonhosted.org`、`registry.npmjs.org`、`pypi.tuna.tsinghua.edu.cn`、`registry.npmmirror.com` | 软件源模式允许的 HTTPS 443 主机，最多 32 项。只接受主机名，空列表关闭软件源模式 |
| `exec.packageFakeIp` | `true` | 允许代理自行解析白名单主机名时接受 `198.18.0.0/15` 的 fake-IP，适用于 Clash、mihomo、sing-box 等 TUN 模式。CONNECT 仍只接受白名单主机名 |
| `exec.packageIndex` | `official` | pip 索引，`official` 或 `tuna`。如自定义允许主机，请包含所选软件源的索引和下载主机 |
| `exec.npmRegistry` | `official` | npm 注册表，`official` 或 `npmmirror` |
| `exec.envMaxMb` | 4096 | 每工作区依赖环境上限（MiB），整数 1–65536。命令前后检查磁盘占用，超限后清空才能继续安装 |
| `tools.filesOnRemote` | true | 走外部接口时是否也提供文件类工具（文件内容会发给外部服务）。环境变量 `WORKBENCH_TOOLS_FILES_ON_REMOTE` 优先 |
| `tools.execOnRemote` | true | 允许外部接口使用已启用的执行工具，另需 `tools.filesOnRemote` 和当前会话的「云端执行」（会话默认开启，可单独关闭）。审批显示结果外发目标。环境变量 `WORKBENCH_TOOLS_EXEC_ON_REMOTE` 优先 |
| `tools.sessionsOnRemote` | false | 走外部接口时是否允许搜聊天记录（摘录会发给外部服务）。环境变量 `WORKBENCH_TOOLS_SESSIONS_ON_REMOTE=1` |
| `tools.web` | true | 联网工具（读网页、搜索）。环境变量 `WORKBENCH_TOOLS_WEB=0` 关闭。读网页不访问本机和内网地址；结果标记为外部资料 |
| `tools.webSearch` | `"off"` | 设为 `"deepseek"` 启用网页搜索，复用主机为 `api.deepseek.com` 的外部接口密钥。搜索词会发给 DeepSeek，约 5 元 / 千次成功搜索。环境变量 `WORKBENCH_TOOLS_WEB_SEARCH` 优先 |
| `tools.archiveResults` | true | 往轮里超过 400 字的工具结果不再发给模型，只留一行占位，模型需要时用 `recall_tool_result` 取回。环境变量 `WORKBENCH_TOOLS_ARCHIVE=0` 关闭 |
| `vision.*` | 见 `config.default.json` | 看图模型（设计 11）：`model`、`mmproj`、`port`（8095）、`ctx`、`threads`、`ngl`、`idleMinutes`（空闲多少分钟后自动卸载，默认 5）。第一次调用 `look_at_image` 时才启动；`GET /api/vision/status` 看状态，`POST /api/vision/stop` 手动卸载 |
| `vision.remote.*` | 智谱 `glm-4.6v-flash` | 远程看图服务（OpenAI 兼容，图片会发出去）：`baseUrl`、`model`、`apiKey`、`payload`（额外请求字段）。密钥优先读 `WORKBENCH_VISION_API_KEY`，其次 config.local.json，都没有时可以在模型面板里填（`POST /api/vision/key`，存在 dataDir 的 `vision-api-key` 文件，不回传）；没有密钥就不能选。在模型面板里切换本机 / 远程（`POST /api/vision/settings {provider}`），选择存会话库 |

工具设置保存的限额覆盖配置文件，由环境变量固定的项除外。保存从下一轮生效，已有会话授权继续使用。
上述默认值不覆盖已保存的工具设置。初始设置保存工作文件夹时，只写 `workspace` 和 `execTrustedWorkspace`；Windows 由此使用信任模式，无需 WSL。
`GET /api/tools` 的 `settings.execLimits` 返回有效值，`lockedExecLimits` 列出固定的字段。
`POST /api/tools` 接收 `{ "execLimits": { "callsPerTurn": 20 } }` 这样的部分更新。

新建文件和命令导回每次最多新建 8 层、16 个工作区目录，审批卡列出这些路径。
命令可导回空目录和新增或修改的 UTF-8 文本，跳过删除和二进制文件。
撤销本轮先处理文件，再移除本轮新建的空目录，保留非空或身份变化的目录并报告冲突。

### WSL2 安装依赖

指定 `packages: true`，例如 `{"program":"python3","args":["-m","pip","install","six"],"packages":true}`。
软件源审批卡列出本次开放的主机，只允许走代理访问这些主机的 HTTPS 443。省略 `packages` 会断网。
fake-IP 模式依靠 TUN 把该地址映射回软件源主机名。代理仍核对 TLS SNI，拒绝本机、默认网关和其他禁止的地址。把 `exec.packageFakeIp` 设为 `false` 后，如果软件源检测发现 DNS 只给出不可用的地址，工具设置会显示诊断，离线命令仍可运行。
Python 安装写入 `/env/venv`。npm 用 `npm install -g` 写入 `/env/npm`。
两处的程序可在后续普通命令中使用，普通命令的 `/env` 为只读。

工具设置的 WSL2 检测会核对 `python3-venv`、pip 和 npm。Python 持久安装需要发行版有可用的 `python3-venv`，npm 可用时才会向模型展示 npm 安装方式。
工具设置显示依赖环境的占用，可确认清空。撤销本轮工作区文本改动不会撤销依赖安装。

真实 WSL2 测试需要 Ubuntu-24.04、systemd、可用的 `python3-venv` 和可访问的 PyPI。请在能启动 WSL2 的 PowerShell 中执行

```powershell
$env:WORKBENCH_TEST_WSL = '1'
node --test --test-concurrency=1 server/tests/exec-wsl.real.test.mjs
```

WSL 没有 NAT 默认网关时，可在运行前通过 `WORKBENCH_TEST_WSL_GATEWAY` 指定 Windows 主机 IPv4。
有 Python 3 时，可从仓库根目录运行 `python3 -B server/tests/wsl_package_proxy_test.py`，用模拟 DNS 离线验证代理地址规则。

## 外部接口路由

`route: "remote"` 把对话发到 OpenAI 兼容的外部接口（内容会离开本机）。地址、模型名和密钥各自按
环境变量（`WORKBENCH_REMOTE_BASE_URL` / `WORKBENCH_REMOTE_MODEL` / `WORKBENCH_REMOTE_API_KEY`）、
`config.local.json` 的 `remote.*`、界面保存值的顺序取值。环境变量和本地配置指定的项在界面上只读，修改接口返回 400。
可先保存地址和密钥，再测试连接获取模型列表。密钥可留空以连接不要求认证的服务。详见 `docs/design/04-外部接口.md`。
