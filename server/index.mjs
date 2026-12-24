import http from 'node:http';
import { chmodSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import {
  loadConfig,
  validateStartOverrides
} from './config.mjs';
import { LlamaManager, TOOL_LOOP_PAYLOAD } from './llama.mjs';
import { queryVram } from './vram.mjs';
import { benchModel, engineVersions, fitModel, perfFor, recommendCpuMoe, recordLiveSpeed, saveModelParams, savedModelParams, toolsAvailable } from './local-perf.mjs';
import { totalmem } from 'node:os';
import { listModels } from './models.mjs';
import { handleRemoteBody } from './remote.mjs';
import { serveSupervisor } from './supervisor.mjs';
import { handleRemoteSettingsApi, readSavedRemote } from './remote-settings.mjs';
import { enableSecretEncryption } from './secret-box.mjs';
import { handleSetupApi } from './local-settings.mjs';
import { handleUpdateApi, UpdateChecker } from './update-check.mjs';
import { handleDiagnosticsApi } from './diagnostics.mjs';
import { createRuntimeConfig, saveRouteSettings, validateRouteSettings } from './route-settings.mjs';
import { buildToolset, describeToolset } from './tools/registry.mjs';
import { ChatModeGate } from './tools/chat-mode.mjs';
import { ExecFiles } from './tools/exec-files.mjs';
import { execGrantPolicy, execTrustedActive, handleExecGrantsApi, handleExecReleaseApi } from './tools/exec-grants.mjs';
import { ExecWsl } from './tools/exec-wsl.mjs';
import { handleExecEnvApi } from './tools/exec-packages.mjs';
import { ToolError } from './tools/files.mjs';
import { filterToolHistory } from './tools/history.mjs';
import { queueUserNote, requestToolPause, runToolLoop } from './tools/loop.mjs';
import { serviceContext } from './service-context.mjs';
import { localTaskAvailable } from './tools/local-task.mjs';
import { forgetSessionNonce } from './tools/untrusted.mjs';
import { pinnedMemoryText } from './tools/memory.mjs';
import { SessionInputError } from './sessions/store.mjs';
import {
  lockedToolSettings,
  mergeToolSettings,
  validateToolSettingsPatch,
  ToolSettingsError
} from './tools/settings.mjs';
import { lockedExecLimits, mergeExecLimits } from './tools/exec-limits.mjs';
import {
  loadProfiles,
  createLocalToolProbe,
  effectiveProfile,
  profileStatus
} from './profiles.mjs';
import { handleMessages, recentRewrites } from './pipeline.mjs';
import { serveStatic } from './static.mjs';
import { rejectForeignRequest } from './guard.mjs';
import { loadLlamaKey } from './llamakey.mjs';
import { listDirs, FsBrowseError } from './fsdirs.mjs';
import { SessionStore } from './sessions/store.mjs';
import { SemanticIndex, createEmbedClient, embedModelId } from './semantic.mjs';
import { handleSessionApi, isSessionPath } from './sessions/routes.mjs';
import { McpInputError, McpStore } from './mcp/store.mjs';
import { McpManager } from './mcp/manager.mjs';
import { ApprovalHub } from './mcp/approvals.mjs';
import { handleMcpApi, isMcpPath } from './mcp/routes.mjs';
import { handlePluginApi, isPluginPath, PLUGIN_PANEL_EVENTS, pluginBodyLimit, streamPluginPanels } from './plugins/routes.mjs';
import { matchPanelPath } from './plugins/panels.mjs';
import { PluginStore } from './plugins/store.mjs';
import { UploadStore, handleFilesApi, isFilesPath } from './files.mjs';
import { VisionService, checkVisionKey, loadVisionKey, saveVisionKey } from './vision.mjs';
import { WindowsOcr } from './ocr.mjs';
import { canReadWorkspaceImage } from './tools/vision.mjs';
import { resolve as resolvePath } from 'node:path';
import { serverDir } from './config.mjs';
import { SkillError, SkillLibrary, findOverlaps } from './skills.mjs';
import { Reviewer, runReview } from './review.mjs';
import { extras } from './extras.mjs';

// 前端打包产物目录；桌面版打包后用环境变量指过去
const webDir = process.env.WORKBENCH_WEB_DIR
  ? resolvePath(process.env.WORKBENCH_WEB_DIR)
  : resolvePath(serverDir, '../web/dist');

const MAX_JSON_BYTES = 64 * 1024;

const hopByHop = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'http2-settings'
]);

let manager;
// 嵌入模型（语义检索，设计 07）：第二个 llama-server，只由用户在界面上启停
let embedManager;
let semanticIndex;
let profiles;
let probeLocalTools;
let sessionStore;
let uploadStore;
// 技能库（设计 16）：<dataDir>/skills
let skillLibrary;
// 复盘（设计 16 第 2 步）：回复结束、引擎空闲时用本地模型总结经验
let reviewer;
// 看图（设计 11）：按需启动的视觉模型
let visionService;
const ocr = new WindowsOcr();
// MCP（设计 10）：服务管理和调用审批
let mcpManager;
let approvals;
let updateChecker;
let chatMode;
let execFiles;
let execWsl;
let pluginStore;
let server;
let shuttingDown = false;
let shutdownPromise;
const sockets = new Set();

class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

function sendJson(res, statusCode, value, headers = {}) {
  if (res.destroyed || res.writableEnded) return;

  if (res.headersSent) {
    res.destroy();
    return;
  }

  const body = Buffer.from(JSON.stringify(value), 'utf8');
  res.writeHead(statusCode, {
    ...headers,
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = MAX_JSON_BYTES) {
  return new Promise((resolve, reject) => {
    let chunks = [];
    let bytes = 0;
    let settled = false;

    function cleanup() {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
      req.off('close', onClose);
    }

    function fail(error) {
      if (settled) return;
      settled = true;
      chunks = [];
      reject(error);
    }

    function onData(chunk) {
      if (settled) return;

      bytes += chunk.length;
      if (bytes > maxBytes) {
        // 保留消费监听，避免继续收集请求体。
        const limit = maxBytes === MAX_JSON_BYTES ? '64 KB' : `${maxBytes / 1024} KiB`;
        fail(new HttpError(413, `JSON 请求体不能超过 ${limit}`));
        return;
      }
      chunks.push(chunk);
    }

    function onEnd() {
      cleanup();
      if (settled) return;
      settled = true;

      if (bytes === 0) {
        resolve({});
        return;
      }

      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new HttpError(400, '请求体必须是有效 JSON'));
      }
    }

    function onError() {
      cleanup();
      fail(new HttpError(400, '读取请求体失败'));
    }

    function onAborted() {
      cleanup();
      fail(new HttpError(400, '客户端已中断请求'));
    }

    function onClose() {
      if (!req.complete) {
        cleanup();
        fail(new HttpError(400, '请求体未完整接收'));
      }
    }

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
    req.on('close', onClose);
  });
}

function filterHeaders(headers, isRequest = false) {
  const excluded = new Set(hopByHop);
  const connection = headers.connection;

  // Connection 中声明的字段同样属于逐跳头。
  const connectionValue = Array.isArray(connection)
    ? connection.join(',')
    : (connection ?? '');

  for (const token of connectionValue.split(',')) {
    const name = token.trim().toLowerCase();
    if (name) excluded.add(name);
  }

  if (isRequest) {
    excluded.add('authorization');
    excluded.add('x-api-key');
    excluded.add('expect');
  }

  const result = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined && !excluded.has(name.toLowerCase())) {
      result[name] = value;
    }
  }
  return result;
}

function rewriteLlmPath(rawUrl) {
  if (/^\/llm\/anthropic\/v1(?=\/|\?|$)/.test(rawUrl)) {
    return rawUrl.replace(/^\/llm\/anthropic\/v1/, '/v1');
  }
  if (/^\/llm\/models(?=\/|\?|$)/.test(rawUrl)) {
    return rawUrl.replace(/^\/llm\/models/, '/v1/models');
  }
  return rawUrl.slice('/llm'.length);
}

function proxyLlm(req, res, config) {
  const headers = filterHeaders(req.headers, true);
  headers.host = `${config.llama.host}:${config.llama.port}`;
  // 客户端带来的凭据已被 filterHeaders 去掉；换成工作台自己的 llama-server 密钥
  if (config.llamaApiKey) headers.authorization = `Bearer ${config.llamaApiKey}`;

  let upstreamRequest;
  let upstreamResponse;
  let connectTimer;
  let cancelled = false;

  function clearConnectTimer() {
    clearTimeout(connectTimer);
  }

  function cancel() {
    if (cancelled) return;
    cancelled = true;
    clearConnectTimer();
    upstreamResponse?.destroy();
    upstreamRequest?.destroy();
  }

  function fail() {
    clearConnectTimer();
    if (cancelled || res.destroyed || res.writableEnded) return;

    cancel();
    if (!res.headersSent) {
      req.unpipe(upstreamRequest);
      req.resume();
      sendJson(res, 502, { error: '模型服务未就绪' });
    } else {
      res.destroy();
    }
  }

  req.on('aborted', cancel);
  req.on('error', cancel);
  req.on('close', () => {
    // Node 的正常请求体结束也会触发 close，不能据此取消 SSE。
    if (!res.writableEnded &&
        (req.aborted || !req.complete || req.socket.destroyed)) {
      cancel();
    }
  });

  // 请求体结束后断开连接，由响应的 close 捕获。
  res.on('close', () => {
    if (!res.writableEnded) cancel();
  });
  res.on('error', cancel);

  try {
    upstreamRequest = http.request({
      hostname: config.llama.host,
      port: config.llama.port,
      method: req.method,
      path: rewriteLlmPath(req.url),
      headers,
      agent: false
    }, (incoming) => {
      clearConnectTimer();
      upstreamResponse = incoming;

      incoming.on('error', fail);
      incoming.on('aborted', fail);

      if (cancelled || res.destroyed) {
        incoming.destroy();
        return;
      }

      const responseHeaders = filterHeaders(incoming.headers);
      const isSse = String(incoming.headers['content-type'] ?? '')
        .toLowerCase()
        .startsWith('text/event-stream');

      if (isSse) {
        responseHeaders['x-accel-buffering'] = 'no';
        if (!Object.hasOwn(responseHeaders, 'cache-control')) {
          responseHeaders['cache-control'] = 'no-cache, no-transform';
        }
      }

      try {
        res.writeHead(incoming.statusCode ?? 502, responseHeaders);

        if (isSse) {
          res.socket?.setNoDelay(true);
          incoming.socket?.setNoDelay(true);
          res.flushHeaders();
        }

        // pipe 自带背压，不收集或重编码响应体。
        incoming.pipe(res);
      } catch {
        fail();
      }
    });

    upstreamRequest.on('error', fail);
    upstreamRequest.on('socket', (socket) => {
      socket.setNoDelay(true);
      if (!socket.connecting) {
        clearConnectTimer();
      } else {
        socket.once('connect', clearConnectTimer);
      }
    });

    // 仅限制建立连接，不给长时间生成和 SSE 设置空闲超时。
    connectTimer = setTimeout(() => {
      upstreamRequest.destroy(new Error('上游连接超时'));
    }, 5000);

    if (req.aborted || res.destroyed) {
      cancel();
      return;
    }

    // 请求体同样直接流式转发。
    req.pipe(upstreamRequest);
  } catch {
    fail();
  }
}

async function routeStatus(config) {
  const state = {
    route: config.route,
    // 不返回密钥，只告诉前端有没有配置、发到哪、用哪个模型
    remote: {
      configured: config.remote.configured,
      host: config.remote.host,
      model: config.remote.model
    }
  };
  return state;
}

function updateToolRuntime(config, before) {
  const tools = config.tools;
  if (before.workspace !== tools.workspace || before.execFiles !== tools.execFiles ||
      before.execCommand !== tools.execCommand || before.execLocal !== tools.execLocal ||
      before.execLocalGrants !== tools.execLocalGrants ||
      before.execOnRemote !== tools.execOnRemote || before.filesOnRemote !== tools.filesOnRemote ||
      execTrustedActive(before) !== execTrustedActive(tools)) execFiles.revoke();
  if (before.execOnRemote !== tools.execOnRemote || before.filesOnRemote !== tools.filesOnRemote) chatMode.revokeRemoteExec();
  void mcpManager.setWorkspace(tools.workspace);
  if (tools.execCommand && tools.workspace && !execTrustedActive(tools) &&
      (!before.execCommand || !before.workspace || execTrustedActive(before))) void execWsl.probe({ afterTask: true });
}

async function handleApi(req, res, url, config, rawPath) {
  const { searchParams } = url;
  const pathname = matchPanelPath(rawPath) ? rawPath : url.pathname;
  const body = await readJsonBody(req, pluginBodyLimit(req.method, pathname));

  if (shuttingDown) {
    throw new HttpError(503, '后端正在退出');
  }

  if (pathname === '/api/supervisor') {
    return serveSupervisor(req, res, body, {
      config, manager, sendJson, profiles,
      inventory: () => listModels(config.modelsDir),
      activity: () => reviewer.activity(),
      closing: () => shuttingDown
    });
  }

  if (isPluginPath(pathname)) {
    const out = handlePluginApi(req.method, pathname, body, pluginStore, req.headers,
      searchParams.get('fingerprint') ?? undefined);
    if (!out) throw new HttpError(404, '接口不存在');
    if (out.pending) await out.pending;
    if (out.data !== undefined) {
      res.writeHead(out.status, out.headers);
      res.end(out.data);
    } else {
      sendJson(res, out.status, out.json, out.headers);
    }
    return;
  }

  if (isMcpPath(pathname)) {
    let out;
    try {
      out = await handleMcpApi(req, pathname, body, { manager: mcpManager, approvals });
    } catch (error) {
      if (error instanceof McpInputError) {
        if (error.allow) res.setHeader('allow', error.allow);
        throw new HttpError(error.statusCode, error.message);
      }
      throw error;
    }
    if (out) {
      if (out.html !== undefined) {
        res.writeHead(out.status, out.headers);
        res.end(out.html);
      } else sendJson(res, out.status, out.json, { 'cache-control': 'no-store', ...out.headers });
      return;
    }
  }

  if (pathname.startsWith('/api/remote/')) {
    const out = await handleRemoteSettingsApi(req.method, pathname, body, config, sessionStore, searchParams,
      () => {
        chatMode.revokeRemoteExec();
        if (config.route === 'remote') execFiles.revoke();
      });
    if (out) {
      sendJson(res, out.status, out.json, { 'cache-control': 'no-store', ...out.headers });
      return;
    }
  }

  if (pathname === '/api/local-settings' || pathname.startsWith('/api/setup/')) {
    const before = config.tools;
    const out = await handleSetupApi(req.method, pathname, body, config, sessionStore);
    if (out) {
      if (config.tools !== before) updateToolRuntime(config, before);
      sendJson(res, out.status, out.json, { 'cache-control': 'no-store', ...out.headers });
      return;
    }
  }

  if (pathname === '/api/update' || pathname === '/api/update/check') {
    const out = await handleUpdateApi(req.method, pathname, body, updateChecker);
    sendJson(res, out.status, out.json, { 'cache-control': 'no-store', ...out.headers });
    return;
  }

  if (pathname === '/api/diagnostics' || pathname.startsWith('/api/diagnostics/fix/')) {
    const out = await handleDiagnosticsApi(req.method, pathname, {
      config, sessionStore, mcpManager, pluginStore, searchParams,
      managers: [manager, embedManager, visionService.manager]
    });
    sendJson(res, out.status, out.json, { 'cache-control': 'no-store', ...out.headers });
    return;
  }

  if (pathname === '/api/profile') {
    requireMethod(req, res, 'GET');
    const route = config.route;
    const remote = config.remote;
    const local = manager.status();
    const model = route === 'remote' ? remote.model : local.params?.model ?? null;
    // 长对话发送前要知道实际能装多少；页面关掉或点停止就不等了
    if (route === 'remote' && searchParams.get('prepare') === '1') {
      const gone = new AbortController();
      res.once('close', () => gone.abort());
      await serviceContext({ baseUrl: remote.baseUrl, model }, { load: gone.signal });
      if (res.destroyed) return;
    }
    const profile = await effectiveProfile(profiles, { route, model, remote, local, probeLocalTools });
    sendJson(res, 200, profileStatus(profiles, { route, remote }, local.params, profile));
    return;
  }

  if (pathname === '/api/chat/pause') {
    requireMethod(req, res, 'POST');
    const session = body?.session;
    if (typeof session !== 'string' || !session.trim() || session.length > 256) {
      throw new HttpError(400, '需要提供会话编号');
    }
    const turn = body?.turn;
    if (turn !== undefined && (typeof turn !== 'string' || turn.length > 64)) throw new HttpError(400, '回合编号无效');
    const result = requestToolPause(session, turn);
    if (result === 'none') throw new HttpError(409, '这段对话现在没有进行中的回答');
    if (result === 'stale') throw new HttpError(409, '这次回答已经结束');
    if (result === 'task') throw new HttpError(409, '固定任务进行中，请用任务栏的「暂停」');
    res.writeHead(204);
    res.end();
    return;
  }
  if (pathname === '/api/chat/note') {
    requireMethod(req, res, 'POST');
    const session = body?.session;
    if (typeof session !== 'string' || !session.trim() || session.length > 256) {
      throw new HttpError(400, '需要提供会话编号');
    }
    const { turn, id } = body;
    if (typeof turn !== 'string' || !turn || turn.length > 64) throw new HttpError(400, '回合编号无效');
    if (typeof id !== 'string' || !/^[\w-]{1,64}$/.test(id)) throw new HttpError(400, '编号无效');
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text || text.length > 2000) throw new HttpError(400, '补充的话需要 1–2000 字');
    const result = queueUserNote(session, turn, { id, text });
    if (result === 'none') throw new HttpError(409, '这段对话现在没有进行中的回答');
    if (result === 'stale') throw new HttpError(409, '这次回答已经结束');
    if (result === 'closing') throw new HttpError(409, '这次回答正在收尾，会在结束后发出');
    res.writeHead(202);
    res.end();
    return;
  }
  if (pathname === '/api/chat-mode') {
    requireMethod(req, res, 'POST');
    const { session, readOnly, execRemote } = body ?? {};
    if (typeof session !== 'string' || !session.trim() || session.length > 256 ||
        (readOnly === undefined && execRemote === undefined) ||
        (readOnly !== undefined && typeof readOnly !== 'boolean') ||
        (execRemote !== undefined && typeof execRemote !== 'boolean')) {
      throw new HttpError(400, '需要提供会话编号和有效的会话开关');
    }
    if (readOnly !== undefined) chatMode.setReadOnly(session, readOnly);
    if (execRemote !== undefined) chatMode.setExecRemote(session, execRemote);
    sendJson(res, 200, { readOnly, execRemote });
    return;
  }

  if (pathname === '/api/exec/release' || pathname === '/api/exec/release/trust') {
    const policy = execGrantPolicy(config, config.route, manager.status().params?.model ?? null);
    const out = handleExecReleaseApi(req.method, pathname, searchParams, body, execFiles.grants, policy);
    if (out.status === 204) {
      res.writeHead(out.status, out.headers);
      res.end();
    } else sendJson(res, out.status, out.json, out.headers);
    return;
  }

  if (pathname === '/api/exec/grants' || pathname.startsWith('/api/exec/grants/')) {
    const policy = execGrantPolicy(config, config.route, manager.status().params?.model ?? null);
    const out = handleExecGrantsApi(req.method, pathname, searchParams, execFiles.grants, policy);
    if (!out) throw new HttpError(404, '接口不存在');
    if (out.status === 204) {
      res.writeHead(out.status, out.headers);
      res.end();
    } else sendJson(res, out.status, out.json, out.headers);
    return;
  }

  if (pathname === '/api/exec/backend' || pathname === '/api/exec/backend/probe') {
    const probe = pathname.endsWith('/probe');
    const method = probe ? 'POST' : 'GET';
    if (req.method !== method) {
      res.setHeader('allow', method);
      throw new HttpError(405, `此接口仅支持 ${method}`);
    }
    sendJson(res, 200, probe ? await execWsl.probe() : execWsl.status(), { 'cache-control': 'no-store' });
    return;
  }

  if (pathname === '/api/exec/env') {
    const out = await handleExecEnvApi(req.method, config.tools.workspace, searchParams.get('workspace'), execWsl);
    sendJson(res, out.status, out.json, out.headers);
    return;
  }

  const undo = /^\/api\/exec\/rounds\/([^/]+)\/undo$/.exec(pathname);
  if (undo) {
    if (req.method !== 'GET' && req.method !== 'POST') {
      res.setHeader('allow', 'GET, POST');
      throw new HttpError(405, '此接口仅支持 GET 或 POST');
    }
    if (req.method === 'POST' && typeof body?.confirm !== 'string') {
      throw new HttpError(400, '需要先预览，再确认撤销');
    }
    try {
      await execFiles.turnSettled(undo[1]);
      if (req.method === 'GET' && searchParams.has('status')) {
        sendJson(res, 200, { available: execFiles.hasChanges(undo[1], searchParams.get('session')) },
          { 'cache-control': 'no-store' });
        return;
      }
      const result = await execFiles.undo(undo[1], searchParams.get('session'), config.tools.workspace,
        req.method === 'POST' ? body.confirm : undefined);
      sendJson(res, 200, result, { 'cache-control': 'no-store' });
    } catch (error) {
      if (error instanceof ToolError) throw new HttpError(400, error.message);
      throw error;
    }
    return;
  }

  if (pathname === '/api/tools') {
    if (req.method === 'POST') {
      // 只提交要改的项；全部校验通过后才生效并存盘
      let patch;
      try {
        patch = await validateToolSettingsPatch(body);
      } catch (error) {
        if (error instanceof ToolSettingsError) throw new HttpError(400, error.message);
        throw error;
      }
      const previous = sessionStore.getSetting('tools') ?? {};
      // 信任模式（设计 15 乙）只能对当前工作区打开；换工作区后自动失效。
      if (patch.execTrustedWorkspace) {
        const nextWorkspace = patch.workspace ?? config.tools.workspace;
        if (!nextWorkspace || patch.execTrustedWorkspace.toLowerCase() !== nextWorkspace.toLowerCase()) {
          throw new HttpError(400, '信任模式只能对当前工作区打开');
        }
        patch.execTrustedWorkspace = nextWorkspace;
      }
      const stored = { ...previous, ...patch };
      if (!Object.hasOwn(stored, 'execLocal') && !lockedToolSettings().includes('execLocal') &&
          (Object.hasOwn(patch, 'execFiles') || Object.hasOwn(patch, 'execCommand'))) stored.execLocal = config.tools.execLocal;
      if (patch.execLimits) stored.execLimits = { ...previous.execLimits, ...patch.execLimits };
      sessionStore.setSetting('tools', stored);
      const before = config.tools;
      config.tools = mergeToolSettings(config.tools, stored);
      config.exec.limits = mergeExecLimits(config.exec.limits, stored.execLimits);
      updateToolRuntime(config, before);
    } else if (req.method !== 'GET') {
      res.setHeader('allow', 'GET, POST');
      throw new HttpError(405, '此接口仅支持 GET 或 POST');
    }
    const route = config.route;
    const remote = config.remote;
    const local = manager.status();
    const model = route === 'remote' ? remote.model : local.params?.model ?? null;
    const profile = await effectiveProfile(profiles, { route, remote, model, local, probeLocalTools });
    await ocr.check();
    sendJson(res, 200, {
      route,
      // 允许在启动前整理任务。实际发送还会检查模型、档案和运行实例。
      localTask: localTaskAvailable(route, config) && (['stopped', 'error'].includes(local.state) ||
        (local.state === 'running' && local.ownedByUs && profile.capabilities.tools === true)),
      workspace: config.tools.workspace,
      settings: { ...config.tools, execLimits: config.exec.limits },
      locked: lockedToolSettings(),
      lockedExecLimits: lockedExecLimits(process.env),
      execBackend: execWsl.status(),
      ...describeToolset(buildToolset({
        config, store: sessionStore, route, profile, remote, mcp: mcpManager,
        readOnly: searchParams.get('readOnly') === 'true', execRemote: searchParams.get('execRemote') !== 'false',
        execFiles, execWsl, skills: skillLibrary, vision: visionService, ocr
      }))
    });
    return;
  }

  if (pathname === '/api/fs/dirs') {
    // 选工作区文件夹用：只列子文件夹名
    requireMethod(req, res, 'GET');
    try {
      sendJson(res, 200, await listDirs(searchParams.get('path') ?? ''));
    } catch (error) {
      if (error instanceof FsBrowseError) throw new HttpError(400, error.message);
      throw error;
    }
    return;
  }

  if (pathname === '/api/toolcalls') {
    // 落盘的工具调用日志，新的在前（设计 05 第 5 步）
    requireMethod(req, res, 'GET');
    const limit = Number(searchParams.get('limit') ?? '100');
    if (!Number.isSafeInteger(limit) || limit < 1) throw new HttpError(400, 'limit 必须是正整数');
    sendJson(res, 200, { items: sessionStore.recentToolCalls(limit) });
    return;
  }

  if (pathname === '/api/rewrites') {
    requireMethod(req, res, 'GET');
    sendJson(res, 200, { items: recentRewrites() });
    return;
  }

  if (pathname === '/api/route') {
    if (req.method === 'POST') {
      let overrides;
      try {
        overrides = validateRouteSettings(config, body);
      } catch (error) {
        throw new HttpError(400, error.message);
      }
      const before = config.route;
      saveRouteSettings(config, sessionStore, overrides);
      if (config.route !== before) execFiles.revoke();
    } else if (req.method !== 'GET') {
      res.setHeader('allow', 'GET, POST');
      throw new HttpError(405, '此接口仅支持 GET 或 POST');
    }

    sendJson(res, 200, await routeStatus(config));
    return;
  }

  if (pathname === '/api/status') {
    requireMethod(req, res, 'GET');
    await manager.refreshExternal();
    sendJson(res, 200, {
      llama: manager.status(),
      vram: await queryVram()
    });
    return;
  }

  if (pathname === '/api/llama/start') {
    requireMethod(req, res, 'POST');

    await manager.refreshExternal();
    const status = manager.status();
    if (['running', 'starting', 'external'].includes(status.state)) {
      throw new HttpError(409, '已在运行');
    }
    if (status.state === 'stopping' || status.ownedByUs) {
      throw new HttpError(409, '进程正在停止或清理中');
    }

    let overrides;
    try {
      overrides = validateStartOverrides(body);
    } catch (error) {
      throw new HttpError(400, error.message);
    }
    const configError = manager.startConfigError(overrides);
    if (configError) throw new HttpError(400, configError);

    // start 在首次 await 前保留启动状态，HTTP 不等待模型就绪。
    manager.start(overrides).catch((error) => {
      if (error.message !== '启动已取消') {
        console.error(`llama 启动失败：${error.message}`);
      }
    });

    sendJson(res, 202, {
      accepted: true,
      llama: manager.status()
    });
    return;
  }

  if (pathname === '/api/llama/stop') {
    requireMethod(req, res, 'POST');
    if (manager.status().state === 'external') {
      throw new HttpError(409, '外部启动的服务不受本程序控制');
    }

    sendJson(res, 200, { llama: await manager.stop() });
    return;
  }

  // ---- 记忆（设计 08）：界面上看、加、改、删 ----
  if (pathname === '/api/memories') {
    if (req.method === 'GET') {
      sendJson(res, 200, { memories: sessionStore.listMemories() });
      return;
    }
    requireMethod(req, res, 'POST');
    let memory;
    try {
      memory = sessionStore.addMemory({ text: body?.text, kind: body?.kind ?? 'other', createdBy: 'user' });
    } catch (error) {
      if (error instanceof SessionInputError) throw new HttpError(400, error.message);
      throw error;
    }
    semanticIndex.kick();
    sendJson(res, 201, { memory });
    return;
  }

  // 撤销模型的一次记忆改写（2026-12-20 记忆查重设计）
  const revisionUndo = /^\/api\/memories\/revisions\/([^/]+)\/undo$/.exec(pathname);
  if (revisionUndo) {
    requireMethod(req, res, 'POST');
    const result = sessionStore.undoMemoryRevision(decodeURIComponent(revisionUndo[1]));
    if (result === 'none') throw new HttpError(404, '没有这次改写（可能已经撤销过了）');
    if (result === 'changed') throw new HttpError(409, '这条记忆之后又被改过或删了，没有撤销；可以到设置 → 记忆里手动改');
    semanticIndex.kick();
    sendJson(res, 200, { undone: true });
    return;
  }
  if (pathname.startsWith('/api/memories/')) {
    const id = decodeURIComponent(pathname.slice('/api/memories/'.length));
    try {
      if (req.method === 'PATCH') {
        const memory = sessionStore.updateMemory(id, body);
        if (!memory) throw new HttpError(404, '没有这条记忆');
        semanticIndex.kick();
        sendJson(res, 200, { memory });
        return;
      }
      if (req.method === 'DELETE') {
        if (!sessionStore.deleteMemory(id)) throw new HttpError(404, '没有这条记忆（可能已经删过了）');
        sendJson(res, 200, { deleted: id });
        return;
      }
    } catch (error) {
      if (error instanceof SessionInputError) throw new HttpError(400, error.message);
      throw error;
    }
    res.setHeader('allow', 'PATCH, DELETE');
    throw new HttpError(405, '此接口仅支持 PATCH 或 DELETE');
  }

  // ---- 技能库（设计 16）----
  if (pathname === '/api/skills' || pathname.startsWith('/api/skills/')) {
    await handleSkillsApi(req, res, pathname, searchParams, body);
    return;
  }

  // ---- 嵌入模型（语义检索，设计 07）----
  if (pathname === '/api/embed/status') {
    requireMethod(req, res, 'GET');
    await embedManager.refreshExternal();
    sendJson(res, 200, {
      embed: { ...embedManager.status(), configured: !embedManager.startConfigError() },
      index: semanticIndex.status()
    });
    return;
  }

  if (pathname === '/api/embed/start') {
    requireMethod(req, res, 'POST');
    await embedManager.refreshExternal();
    const status = embedManager.status();
    if (['running', 'starting', 'external'].includes(status.state)) {
      throw new HttpError(409, '已在运行');
    }
    if (status.state === 'stopping' || status.ownedByUs) {
      throw new HttpError(409, '进程正在停止或清理中');
    }
    const configError = embedManager.startConfigError();
    if (configError) throw new HttpError(400, configError);
    embedManager.start().catch((error) => {
      if (error.message !== '启动已取消') console.error(`嵌入模型启动失败：${error.message}`);
    });
    sendJson(res, 202, { accepted: true, embed: embedManager.status() });
    return;
  }

  if (pathname === '/api/embed/stop') {
    requireMethod(req, res, 'POST');
    if (embedManager.status().state === 'external') {
      throw new HttpError(409, '外部启动的服务不受本程序控制');
    }
    sendJson(res, 200, { embed: await embedManager.stop() });
    return;
  }

  // ---- 看图模型（设计 11）：按需启动，这里只看状态、手动卸载 ----
  if (pathname === '/api/vision/status') {
    requireMethod(req, res, 'GET');
    await visionService.manager.refreshExternal();
    sendJson(res, 200, { vision: { ...visionService.status(), vram: await visionService.vramStatus() } });
    return;
  }

  if (pathname === '/api/vision/settings') {
    requireMethod(req, res, 'POST');
    try {
      visionService.updateSettings(body);
    } catch (error) {
      throw new HttpError(400, error.message);
    }
    sessionStore.setSetting('vision', visionService.settings);
    sendJson(res, 200, { vision: visionService.status() });
    return;
  }

  // 远程看图服务的密钥：界面上填 / 清除（空字符串）。只写进 dataDir 的单独文件，响应里不回传密钥
  if (pathname === '/api/vision/key') {
    requireMethod(req, res, 'POST');
    let key;
    try {
      key = checkVisionKey(body?.apiKey);
      visionService.setApiKey(key);
    } catch (error) {
      throw new HttpError(400, error.message);
    }
    saveVisionKey(config.dataDir, key);
    sessionStore.setSetting('vision', visionService.settings);
    sendJson(res, 200, { vision: visionService.status() });
    return;
  }

  if (pathname === '/api/vision/stop') {
    requireMethod(req, res, 'POST');
    if (visionService.manager.status().state === 'external') {
      throw new HttpError(409, '外部启动的服务不受本程序控制');
    }
    await visionService.stop();
    sendJson(res, 200, { vision: visionService.status() });
    return;
  }

  if (pathname === '/api/llama/logs') {
    requireMethod(req, res, 'GET');

    const rawSince = searchParams.get('since') ?? '0';
    const since = Number(rawSince);

    if (!/^\d+$/.test(rawSince) ||
        !Number.isSafeInteger(since) ||
        since < 0) {
      throw new HttpError(400, 'since 必须是非负安全整数');
    }

    sendJson(res, 200, { lines: manager.logs(since) });
    return;
  }

  // ---- 本地模型能不能跑、跑得怎么样（设置 → 本地模型） ----
  if (pathname === '/api/local/overview') {
    requireMethod(req, res, 'GET');
    const status = manager.status();
    await recordLiveSpeed(config, sessionStore, status,
      config.llamaApiKey ? { authorization: `Bearer ${config.llamaApiKey}` } : {});
    const models = await listModels(config.modelsDir);
    const params = savedModelParams(sessionStore);
    sendJson(res, 200, {
      engine: config.llama.exe ?? '',
      engineVersion: await engineVersions(config),
      tools: toolsAvailable(config),
      gpu: await queryVram(),
      ramMiB: Math.round(totalmem() / 1024 / 1024),
      ctx: config.llama.ctx,
      running: status.state === 'running' || status.state === 'starting' ? status.params?.model ?? null : null,
      models: models.map((file) => {
        const info = perfFor(sessionStore, file.path, config.llama.exe);
        return {
          path: file.path, name: file.name, sizeBytes: file.sizeBytes, ...info,
          cpuMoe: params[file.name.toLowerCase()]?.cpuMoe ?? config.llama.modelCpuMoe[file.name.toLowerCase()] ?? config.llama.cpuMoe,
          cpuMoeRecommended: recommendCpuMoe(info.fit)
        };
      })
    });
    return;
  }

  // 采纳推荐的启动参数（目前只有 cpuMoe），下次加载这个模型时用
  if (pathname === '/api/local/params') {
    requireMethod(req, res, 'POST');
    const models = await listModels(config.modelsDir);
    const file = models.find((item) => item.path === body?.path);
    if (!file) throw new HttpError(400, '模型目录里没有这个文件');
    if (!Number.isInteger(body?.cpuMoe) || body.cpuMoe < 0 || body.cpuMoe > 999) throw new HttpError(400, 'cpuMoe 必须是 0–999 的整数');
    saveModelParams(sessionStore, file.path, { cpuMoe: body.cpuMoe });
    sendJson(res, 200, { ok: true });
    return;
  }

  if (pathname === '/api/local/fit' || pathname === '/api/local/bench') {
    requireMethod(req, res, 'POST');
    const models = await listModels(config.modelsDir);
    // 只认模型目录里扫到的文件
    const file = models.find((item) => item.path === body?.path);
    if (!file) throw new HttpError(400, '模型目录里没有这个文件');
    const state = manager.status().state;
    const gpuBusy = state === 'running' || state === 'starting';
    if (pathname === '/api/local/fit') {
      sendJson(res, 200, await fitModel(config, sessionStore, file.path, { busy: gpuBusy }));
      return;
    }
    if (gpuBusy) throw new HttpError(409, '有本地模型正在运行，先卸载再测（不然会抢显存，测出来不准）');
    const fit = perfFor(sessionStore, file.path, config.llama.exe).fit;
    sendJson(res, 200, await benchModel(config, sessionStore, file.path, {
      cpuMoe: fit?.verdict === 'moe' ? fit.cpuBlocks : 0,
      ngl: fit?.verdict === 'partial' && fit.gpuLayers !== null ? fit.gpuLayers : 99
    }));
    return;
  }

  if (pathname === '/api/models') {
    requireMethod(req, res, 'GET');
    sendJson(res, 200, {
      dir: config.modelsDir,
      models: (await listModels(config.modelsDir)).map((file) => ({
        ...file,
        cpuMoeDefault: savedModelParams(sessionStore)[file.name.toLowerCase()]?.cpuMoe ??
          config.llama.modelCpuMoe[file.name.toLowerCase()] ?? config.llama.cpuMoe,
        cpuMoeRecommended: recommendCpuMoe(perfFor(sessionStore, file.path, config.llama.exe).fit)
      }))
    });
    return;
  }

  throw new HttpError(404, '接口不存在');
}

function requireMethod(req, res, expected) {
  if (req.method !== expected) {
    res.setHeader('allow', expected);
    throw new HttpError(405, `此接口仅支持 ${expected}`);
  }
}

async function handleRequest(req, res, config) {
  try {
    if (shuttingDown) {
      req.resume();
      sendJson(res, 503, { error: '后端正在退出' });
      return;
    }

    // 保留原始路径和 query，转发时不对转义内容做重新编码。
    const rawPath = (req.url ?? '').split('?', 1)[0];

    // 只接受来自工作台页面（或命令行）的请求，见 guard.mjs
    const foreign = rejectForeignRequest(req.headers, { method: req.method, path: rawPath });
    if (foreign) {
      req.resume();
      sendJson(res, 403, { error: foreign });
      return;
    }

    if (req.method === 'GET' && rawPath === PLUGIN_PANEL_EVENTS) {
      streamPluginPanels(req, res, pluginStore);
      return;
    }

    if (isFilesPath(rawPath)) {
      await handleFilesApi(req, res, rawPath, uploadStore);
      return;
    }

    if (rawPath.startsWith('/llm/')) {
      // 用户在用模型：正在跑的复盘让路，请求结束后空闲了再跑
      const released = reviewer.activity();
      res.once('close', released);
      if (req.method === 'POST' &&
          rawPath === '/llm/anthropic/v1/messages') {
        const route = config.route;
        const local = manager.status();
        const runToken = manager.runToken;
        const model = local.params?.model ?? null;
        // 已经开始处理的请求沿用同一份外部配置，避免上传请求体时切换了模型。
        const remote = config.remote;
        const execScope = execFiles.scope.signal;
        const profile = (bodyModel) => effectiveProfile(profiles, {
          route, remote, local: manager.status(), probeLocalTools,
          model: route === 'remote' ? remote.model : model ?? bodyModel
        });

        await handleMessages(req, res, {
          config,
          profile,
          localModel: model?.split(/[\\/]/).at(-1),
          // 消息里引用的上传图片（设计 11）
          uploads: uploadStore,
          plugins: pluginStore,
          route,
          remoteTarget: remote,
          canRunLocalTools: (profile) => profile.capabilities.tools && manager.status().state === 'running',
          chatMode,
          selectTools: async (route, profile, meta) => {
            if (profile.capabilities.tools && (meta.images?.length ||
                canReadWorkspaceImage(config.tools.workspace, route, config.tools.filesOnRemote))) await ocr.check();
            return buildToolset({
              config, store: sessionStore, route, profile, sessionId: meta.sessionId,
              readOnly: meta.readOnly, modeSignal: meta.modeSignal, getRoute: () => config.route,
              execRemote: meta.execRemote, remoteExecSignal: meta.remoteExecSignal, remote,
              execFiles, execScope, execWsl,
              localModel: model, getLocalModel: () => manager.status().params?.model ?? null,
              localRunCurrent: () => runToken !== undefined && manager.runToken === runToken &&
                manager.status().state === 'running',
              semantic: semanticIndex, mcp: mcpManager,
              webOrigins: meta.webOrigins, images: meta.images ?? [], uploads: uploadStore,
              vision: visionService, skills: skillLibrary, ocr
            });
          },
          // 常驻记忆：本地模型路由都给；外部接口要打开 memoryOnRemote
          memoryContext: (route) => {
            if (route === 'remote' && !config.tools.memoryOnRemote) return '';
            return pinnedMemoryText(sessionStore.listMemories());
          },
          remote: (body, request, response, matched, meta) => {
            const { toolset } = meta;
            // 压缩请求是纯文字稿，不进工具循环
            if (meta.compact) {
              return handleRemoteBody(body, request, response, { remote, profile: matched, boundary: meta.boundary });
            }
            return matched.capabilities.tools
              ? runToolLoop(body, request, response, {
                remote, profile: matched, toolset, approvals, boundary: meta.boundary, locale: meta.locale
              })
              : handleRemoteBody(filterToolHistory(body, toolset).body, request, response, {
                remote, profile: matched, boundary: meta.boundary
              });
          },
          localTools: async (body, request, response, matched, meta, replyHooks) => {
            const { toolset } = meta;
            if (!matched.capabilities.tools) return false;
            const status = manager.status();
            // 模型没在跑（没启动、启动中、外部实例）就交给普通转发，由它给出「模型服务未就绪」等原因
            if (status.state !== 'running') return false;
            await runToolLoop(body, request, response, {
              remote: {
                name: '模型服务',
                baseUrl: `http://${config.llama.host}:${config.llama.port}/v1`,
                model: status.params?.model?.split(/[\\/]/).at(-1) ?? 'local',
                apiKey: config.llamaApiKey ?? ''
              },
              profile: matched,
              toolset,
              localTask: meta.localTask,
              localQuestion: meta.localQuestion,
              locale: meta.locale,
              approvals,
              replyHooks,
              boundary: meta.boundary,
              // 自定义标签由工作台按档案切分，使用进程的 reasoning-format none。
              extraPayload: matched.thinking.tags ? {} : TOOL_LOOP_PAYLOAD,
              // 外部启动的实例不知道上下文长度，按档案算
              contextLength: status.params?.ctx,
              onTurnEnd: (turn) => reviewer.turnEnded(turn)
            });
            return true;
          }
        });
      } else {
        proxyLlm(req, res, config);
      }
      return;
    }

    if (isSessionPath(rawPath)) {
      // 删对话时顺带删它引用的上传图片（设计 11）：先记下编号，删完再看别的对话还用不用
      const deleting = req.method === 'DELETE' ? /^\/api\/sessions\/([^/]+)$/.exec(rawPath) : null;
      let uploads = [];
      let deletedSession;
      if (deleting) {
        try {
          deletedSession = decodeURIComponent(deleting[1]);
          uploads = uploadStore.referencedBy(deletedSession);
        } catch { /* 编号不合法：交给下面的接口报错 */ }
      }
      // 导入会整个替换历史：先记下原来有哪些，换完把不在了的对话的备份清掉
      const importing = req.method === 'POST' && rawPath === '/api/staging/commit'
        ? sessionStore.listSummaries().map(({ id }) => id) : null;
      const cleanup = (work) => void work.catch((error) => console.error(`清理撤销备份失败：${error.message}`));
      await handleSessionApi(req, res, rawPath, sessionStore, { dataDir: config.dataDir });
      if (importing && res.statusCode === 200) {
        for (const { id } of sessionStore.listSummaries()) execFiles.rememberSession(id);
        cleanup(execFiles.forgetMissing((id) => sessionStore.getSession(id), importing));
      }
      const saved = req.method === 'PUT' && res.statusCode === 204 ? /^\/api\/sessions\/([^/]+)$/.exec(rawPath) : null;
      if (saved) execFiles.rememberSession(decodeURIComponent(saved[1]));
      if (deletedSession && res.statusCode === 204) {
        chatMode.setReadOnly(deletedSession, false);
        execFiles.grants.clear(deletedSession);
        cleanup(execFiles.forgetSession(deletedSession));
        forgetSessionNonce(deletedSession);
      }
      if (uploads.length > 0 && res.statusCode < 300) uploadStore.forget(uploads);
      // 对话有改动：新的块排队算向量（嵌入模型没在跑就什么也不做）
      if (req.method !== 'GET') semanticIndex.kick();
      return;
    }

    if (rawPath === '/api' || rawPath.startsWith('/api/')) {
      const url = new URL(req.url, `http://${config.host}:${config.port}`);
      await handleApi(req, res, url, config, rawPath);
      return;
    }

    if (await serveStatic(req, res, webDir)) {
      return;
    }

    req.resume();
    sendJson(res, 404, { error: '接口不存在' });
  } catch (error) {
    const statusCode = error instanceof HttpError ? error.statusCode : 500;

    if (statusCode >= 500) {
      console.error(`请求处理失败：${error.message}`);
    }

    sendJson(res, statusCode, {
      error: error instanceof HttpError
        ? error.message
        : `请求处理失败：${error.message}`
    }, statusCode === 413 ? { connection: 'close' } : {});
  }
}

async function shutdown(exitCode = 0) {
  if (shutdownPromise) return shutdownPromise;

  shuttingDown = true;
  execFiles?.revoke();
  shutdownPromise = (async () => {
    let finalCode = exitCode;

    if (server) {
      server.close();
      server.closeIdleConnections();
    }

    try {
      await execFiles?.settled(10_000); // 命令已经叫停，等它把改过的文件登记进撤销记录
      await execWsl?.dispose();
      await pluginStore?.stopHooks();
      await manager?.dispose();
      await embedManager?.dispose();
      await visionService?.dispose();
      await mcpManager?.dispose();
    } catch (error) {
      finalCode = 1;
      console.error(`退出清理失败：${error.message}`);
    } finally {
      // 外部实例只断开代理连接，不发送终止进程命令。
      for (const socket of sockets) {
        socket.destroy();
      }
      try {
        sessionStore?.close();
      } catch (error) {
        console.error(`关闭会话存储失败：${error.message}`);
      }
      process.exit(finalCode);
    }
  })();

  return shutdownPromise;
}

/**
 * 技能库接口（设计 16）：
 * GET  /api/skills                       列表（含使用次数）
 * POST /api/skills                       用户新建 { name, text }
 * GET  /api/skills/versions?skill=       版本记录（新的在前）
 * POST /api/skills/versions/<id>/revert  撤销某次改动
 * GET  /api/skills/<名字>?file=           读 SKILL.md 或附件
 * PUT  /api/skills/<名字>                 用户整体保存 SKILL.md { text }
 * PATCH /api/skills/<名字>                { pinned?, owner? }
 * DELETE /api/skills/<名字>               归档（不删）
 * GET  /api/skills/archive               归档里的技能（整理员归档的、用户归档的）
 * POST /api/skills/archive/<编号>/restore 从归档恢复
 * POST /api/skills/curate                现在整理一次（平时每天自动一次）
 * POST /api/skills/merge                 用户合并 { from, into }：from 并进 into 后归档
 */
async function handleSkillsApi(req, res, pathname, searchParams, body) {
  try {
    if (pathname === '/api/skills') {
      if (req.method === 'GET') {
        const usage = skillLibrary.usage();
        const skills = skillLibrary.list();
        sendJson(res, 200, {
          skills: skills.map((skill) => ({ ...skill, usage: usage[skill.name] ?? null })),
          // 整理员（第 3 步）：可能重叠的技能、上次整理的时间和归档记录
          overlaps: findOverlaps(skills),
          curator: skillLibrary.curatorStatus()
        });
        return;
      }
      requireMethod(req, res, 'POST');
      const versionId = skillLibrary.saveByUser(String(body?.name ?? ''), String(body?.text ?? ''));
      sendJson(res, 201, { versionId });
      return;
    }
    if (pathname === '/api/skills/versions') {
      requireMethod(req, res, 'GET');
      sendJson(res, 200, { versions: skillLibrary.versions({ skill: searchParams.get('skill') || undefined }) });
      return;
    }
    if (pathname === '/api/skills/archive') {
      requireMethod(req, res, 'GET');
      sendJson(res, 200, { archived: skillLibrary.archived() });
      return;
    }
    const restore = /^\/api\/skills\/archive\/([^/]+)\/restore$/.exec(pathname);
    if (restore) {
      requireMethod(req, res, 'POST');
      sendJson(res, 200, skillLibrary.restore(decodeURIComponent(restore[1])));
      return;
    }
    if (pathname === '/api/skills/curate') {
      requireMethod(req, res, 'POST');
      sendJson(res, 200, skillLibrary.curate());
      return;
    }
    if (pathname === '/api/skills/merge') {
      requireMethod(req, res, 'POST');
      sendJson(res, 200, skillLibrary.merge(String(body?.from ?? ''), String(body?.into ?? '')));
      return;
    }
    if (pathname === '/api/skills/review') {
      // GET ?session=：这个对话最近一次复盘的状态；POST { session }：用户点「总结成技能」
      if (req.method === 'GET') {
        sendJson(res, 200, reviewer.status(searchParams.get('session') ?? ''));
        return;
      }
      requireMethod(req, res, 'POST');
      try {
        sendJson(res, 202, reviewer.requestManual(String(body?.session ?? '')));
      } catch (error) {
        if (error.status) throw new HttpError(error.status, error.message);
        throw error;
      }
      return;
    }
    const revert = /^\/api\/skills\/versions\/([^/]+)\/revert$/.exec(pathname);
    if (revert) {
      requireMethod(req, res, 'POST');
      sendJson(res, 200, skillLibrary.revert(decodeURIComponent(revert[1])));
      return;
    }
    const name = decodeURIComponent(pathname.slice('/api/skills/'.length));
    if (req.method === 'GET') {
      sendJson(res, 200, skillLibrary.view(name, searchParams.get('file') || 'SKILL.md'));
      return;
    }
    if (req.method === 'PUT') {
      sendJson(res, 200, { versionId: skillLibrary.saveByUser(name, String(body?.text ?? '')) });
      return;
    }
    if (req.method === 'PATCH') {
      sendJson(res, 200, { versionId: skillLibrary.setMeta(name, { pinned: body?.pinned, owner: body?.owner }) });
      return;
    }
    if (req.method === 'DELETE') {
      skillLibrary.archive(name);
      sendJson(res, 200, { archived: name });
      return;
    }
    res.setHeader('allow', 'GET, PUT, PATCH, DELETE');
    throw new HttpError(405, '此接口仅支持 GET、PUT、PATCH、DELETE');
  } catch (error) {
    if (error instanceof SkillError) throw new HttpError(400, error.message);
    throw error;
  }
}

async function main() {
  profiles = loadProfiles(resolvePath(serverDir, 'profiles'));
  enableSecretEncryption();

  const loaded = loadConfig(process.env, {
    readSavedRemote(dataDir) {
      // Linux / macOS 上数据目录只给自己看（聊天记录、密钥），建库之前就收紧。Windows 靠用户目录的权限和密钥加密。
      if (process.platform !== 'win32') {
        try {
          // 目录原来就有、里面又没有我们的库：可能是和别人共用的，不去改它
          const ours = !existsSync(dataDir) || existsSync(resolvePath(dataDir, 'workbench.db'));
          mkdirSync(dataDir, { recursive: true, mode: 0o700 });
          if (ours || readdirSync(dataDir).length === 0) chmodSync(dataDir, 0o700);
        } catch (error) {
          console.warn(`数据目录权限没能收紧：${error.message}`);
        }
      }
      sessionStore = new SessionStore(resolvePath(dataDir, 'workbench.db'));
      return readSavedRemote(dataDir, sessionStore);
    }
  });
  const config = createRuntimeConfig(loaded, sessionStore);
  // llama-server 只接受带这个密钥的请求，挡住别的网页直接调它（见 llamakey.mjs）
  const llamaKey = loadLlamaKey(config.dataDir);
  config.llamaApiKey = llamaKey.key;
  manager = new LlamaManager(config, { apiKeyFile: llamaKey.file });
  probeLocalTools = createLocalToolProbe(config, () => manager.status());
  embedManager = new LlamaManager(config, { kind: 'embed', apiKeyFile: llamaKey.file });
  uploadStore = new UploadStore(sessionStore.db);
  skillLibrary = new SkillLibrary(resolvePath(config.dataDir, 'skills'));
  reviewer = new Reviewer({
    isReady: () => config.route === 'direct' && manager.status().state === 'running' && manager.status().ownedByUs,
    run: async (job, signal) => {
      const status = manager.status();
      const model = status.params?.model ?? null;
      const profile = await effectiveProfile(profiles, { route: 'direct', model, local: status, probeLocalTools });
      if (!profile.capabilities.tools) throw new Error('当前模型的档案不支持工具调用');
      const toolset = buildToolset({
        config, store: sessionStore, route: 'direct', profile, sessionId: job.sessionId,
        execFiles, execWsl, localModel: model, getLocalModel: () => manager.status().params?.model ?? null,
        semantic: semanticIndex, skills: skillLibrary
      });
      return runReview({
        job, toolset, profile, signal, contextLength: status.params?.ctx,
        remote: {
          name: '模型服务',
          baseUrl: `http://${config.llama.host}:${config.llama.port}/v1`,
          model: model?.split(/[\\/]/).at(-1) ?? 'local',
          apiKey: config.llamaApiKey ?? ''
        }
      });
    }
  });
  // 没被任何对话引用、超过一天的上传图片：启动时清一次，之后每小时一次
  const sweepUploads = () => {
    try {
      const removed = uploadStore.sweep();
      if (removed > 0) console.log(`清理了 ${removed} 张没有对话引用的上传图片`);
    } catch (error) {
      console.error(`清理上传图片失败：${error.message}`);
    }
  };
  sweepUploads();
  // 整理员（设计 16 第 3 步）：每天第一次检查时跑一次（只挪文件，不用模型）；启动一分钟后先看一次，之后每小时看一次
  const curateSkills = () => {
    try {
      if (!skillLibrary.curatorDue()) return;
      const result = skillLibrary.curate();
      if (result.archived.length) console.log(`整理员归档了 ${result.archived.length} 个 90 天没用的技能：${result.archived.map((item) => item.name).join('、')}`);
    } catch (error) {
      console.error(`整理技能失败：${error.message}`);
    }
  };
  setTimeout(curateSkills, 60 * 1000).unref();
  setInterval(curateSkills, 60 * 60 * 1000).unref();
  setInterval(sweepUploads, 60 * 60 * 1000).unref();
  const visionSettings = sessionStore.getSetting('vision');
  visionService = new VisionService({
    manager: new LlamaManager(config, { kind: 'vision', apiKeyFile: llamaKey.file }),
    section: config.vision,
    apiKey: config.llamaApiKey,
    // 本机还是远程：界面上选的，存在会话库的 settings 表里
    provider: visionSettings?.provider,
    fallbackToRemote: visionSettings?.fallbackToRemote,
    // 界面上填过的远程看图密钥（dataDir 里的单独文件）
    savedKey: loadVisionKey(config.dataDir),
    // 加载本机看图模型前看剩余显存
    vram: queryVram
  });
  updateChecker = new UpdateChecker({ store: sessionStore });
  approvals = new ApprovalHub();
  chatMode = new ChatModeGate(approvals, (session, options) => execFiles.grants.clear(session, options));
  semanticIndex = new SemanticIndex({
    store: sessionStore,
    manager: embedManager,
    embed: createEmbedClient({ ...config.embed, apiKey: config.llamaApiKey }),
    model: embedModelId(config)
  });
  // 嵌入模型一就绪就把没算的块补上
  embedManager.on('state', (state) => {
    if (state === 'running') semanticIndex.kick();
  });
  // 界面上改过的工具设置盖在配置文件之上（环境变量指定的项除外）
  const savedTools = sessionStore.getSetting('tools');
  config.tools = mergeToolSettings(config.tools, savedTools);
  config.exec.limits = mergeExecLimits(config.exec.limits, savedTools?.execLimits);
  execFiles = new ExecFiles({
    dataDir: config.dataDir,
    protectedPaths: [resolvePath(serverDir, 'data'), ...extras.protectedPaths(config)]
  });
  let grantModel = manager.status().params?.model ?? null;
  manager.on('state', () => {
    const model = manager.status().params?.model ?? null;
    if (model !== grantModel && config.route === 'direct') execFiles.revoke();
    grantModel = model;
  });
  execWsl = new ExecWsl({ ...config.exec, ...config.exec.wsl });
  execWsl.initialize(config.tools.execCommand && Boolean(config.tools.workspace) && !execTrustedActive(config.tools));
  if (execFiles.journal) {
    const recoverExec = () => execFiles.recover().catch(() => console.error('文件写入记录核对失败'));
    await recoverExec();
    await execFiles.forgetMissing((id) => sessionStore.getSession(id)).catch(() => console.error('清理撤销备份失败'));
    setInterval(() => void recoverExec(), 60 * 60_000).unref();
  } else {
    console.error('文件快照存储不可用，工作区文件写入已关闭');
  }
  mcpManager = new McpManager(new McpStore(sessionStore.db, { dataDir: config.dataDir }), {
    workspace: config.tools.workspace,
    approvals,
    mcpOnRemote: () => config.tools.mcpOnRemote === true
  });
  pluginStore = new PluginStore(sessionStore.db, {
    dataDir: config.dataDir, profiles, mcpManager,
    logToolCall: (entry) => sessionStore.logToolCall(entry)
  });

  server = http.createServer((req, res) => {
    // 请求/响应错误均有监听，避免客户端断开导致未处理事件。
    req.on('error', () => {});
    res.on('error', () => {});
    void handleRequest(req, res, config);
  });

  // 允许较长的模型请求体上传；保留请求头超时。
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
  });

  server.on('error', (error) => {
    console.error(`HTTP 服务错误：${error.message}`);
    void shutdown(1);
  });

  // 桌面版在 Windows 上没法发信号，用这条通道通知退出
  process.on('message', (message) => {
    if (message !== 'shutdown') return;
    process.send?.('closing', () => {}); // 说一声收到了，旧版后端不会回这句
    void shutdown(0);
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => void shutdown(0));
  }
  if (process.platform === 'win32') {
    process.on('SIGBREAK', () => void shutdown(0));
  }

  await manager.adoptExternal();
  if (shuttingDown) return;

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  if (shuttingDown) return;

  console.log(
    `model-workbench server http://${config.host}:${config.port} ` +
    `(llama: ${manager.status().state})`
  );
}

main().catch((error) => {
  if (error.code === 'WORKBENCH_PORT_RESERVED') console.error(error.code);
  console.error(`启动失败：${error.message}`);
  void shutdown(1);
});
