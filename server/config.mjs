import { DEFAULT_DOC_HOSTS, validDocHosts } from './tools/web-origin.mjs';
import { readFileSync } from 'node:fs';
import { dirname, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_USER_INSTRUCTIONS, validUserInstructions } from './tools/settings.mjs';
import { loadExecLimits } from './tools/exec-limits.mjs';
import { loadExecPackages } from './tools/exec-packages.mjs';
import { extras } from './extras.mjs';

export const serverDir = dirname(fileURLToPath(import.meta.url));

const overrideFields = ['model', 'ctx', 'cpuMoe', 'threads'];

// 这些参数由配置字段统一管理，避免额外参数覆盖实际行为。
const reservedArgs = new Set([
  '-m', '--model',
  '-ngl', '--gpu-layers', '--n-gpu-layers',
  '--n-cpu-moe',
  '-c', '--ctx-size',
  '-ctk', '--cache-type-k',
  '-ctv', '--cache-type-v',
  '-cram', '--cache-ram',
  '-t', '--threads',
  '--jinja', '--no-jinja',
  '--reasoning-format',
  '--host', '--port',
  '--api-key', '--api-key-file',
  '--'
]);

function isObject(value) {
  return value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value);
}

function requireObject(value, field) {
  if (!isObject(value)) {
    throw new Error(`${field} 必须是 JSON 对象`);
  }
}

function requireString(value, field) {
  if (typeof value !== 'string' || value.trim() === '' || value.includes('\0')) {
    throw new Error(`${field} 必须是非空字符串，且不能包含空字符`);
  }
}

function resolveOptionalPath(value, field) {
  if (value === '') return '';
  requireString(value, field);
  return resolve(serverDir, value);
}

function requireInteger(value, field, minimum, maximum = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${field} 必须是 ${minimum}–${maximum} 范围内的整数`);
  }
}

function readJson(path, optional = false) {
  let source;
  try {
    source = readFileSync(path, 'utf8');
  } catch (error) {
    if (optional && error.code === 'ENOENT') {
      return {};
    }
    throw new Error(`无法读取配置 ${path}：${error.message}`);
  }

  let value;
  try {
    value = JSON.parse(source.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error(`配置 JSON 无效 ${path}`);
  }

  requireObject(value, path);
  return value;
}

/** 额外参数列表：字符串数组，且不能覆盖受管理参数 */
function requireArgList(list, field) {
  if (!Array.isArray(list)) {
    throw new Error(`${field} 必须是字符串数组`);
  }
  for (const [index, arg] of list.entries()) {
    requireString(arg, `${field}[${index}]`);
    const flag = arg.split('=', 1)[0];
    if (reservedArgs.has(flag)) {
      throw new Error(`${field}[${index}] 不允许覆盖受管理参数 ${flag}`);
    }
  }
}

function normalizeModelMap(value, field, normalize) {
  const entries = value ?? {};
  requireObject(entries, field);
  const result = Object.create(null);
  for (const [name, item] of Object.entries(entries)) {
    requireString(name, field);
    result[name.toLowerCase()] = normalize(item, field + '["' + name + '"]');
  }
  return Object.freeze(result);
}

export function validateStartOverrides(value = {}) {
  requireObject(value, '启动参数');

  const result = {};
  for (const field of overrideFields) {
    if (!Object.hasOwn(value, field)) continue;

    const item = value[field];
    if (field === 'model') {
      requireString(item, 'model');
      result.model = resolve(serverDir, item);
    } else {
      requireInteger(item, field, field === 'cpuMoe' ? 0 : 1);
      result[field] = item;
    }
  }
  return result;
}

export function validateRouteOverrides(value = {}) {
  requireObject(value, '路由参数');

  const result = {};

  if (Object.hasOwn(value, 'route')) {
    if (!['direct', 'remote'].includes(value.route)) {
      throw new Error('route 必须是 direct 或 remote');
    }
    result.route = value.route;
  }

  return result;
}

/**
 * 外部 OpenAI 兼容接口。baseUrl 为空表示没配置（route 不能切到 remote）。
 * 必须是 https；只有本机地址允许 http（测试用）。没写路径时自动补 /v1。
 * 密钥优先读环境变量 WORKBENCH_REMOTE_API_KEY，其次 config.local.json（不入库）。
 */
function normalizeRemote(value, env, {
  name = 'remote', envPrefix = 'WORKBENCH_REMOTE', allowIncomplete = false
} = {}) {
  requireObject(value, name);
  const baseUrl = env[`${envPrefix}_BASE_URL`] ?? value.baseUrl ?? '';
  const model = env[`${envPrefix}_MODEL`] ?? value.model ?? '';
  const apiKey = env[`${envPrefix}_API_KEY`] ?? value.apiKey ?? '';
  for (const [field, item] of Object.entries({ baseUrl, model, apiKey })) {
    if (typeof item !== 'string') throw new Error(`${name}.${field} 必须是字符串`);
  }
  if (baseUrl === '') {
    return Object.freeze({
      configured: false, baseUrl: '', host: '',
      model: allowIncomplete ? model : '', apiKey: allowIncomplete ? apiKey : ''
    });
  }

  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error(`${name}.baseUrl 不是有效的 URL`);
  }
  const local = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw new Error(`${name}.baseUrl 必须是 https（本机地址除外）`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error(`${name}.baseUrl 不能包含凭据、查询或片段`);
  }
  const configured = model.trim() !== '';
  if (!configured && !allowIncomplete) {
    throw new Error(`配置了 ${name}.baseUrl 时必须同时配置 ${name}.model`);
  }

  const path = url.pathname.replace(/\/+$/, '');
  return Object.freeze({
    configured,
    baseUrl: `${url.origin}${path === '' ? '/v1' : path}`,
    host: url.host,
    model,
    apiKey
  });
}

const remoteFieldEnv = {
  baseUrl: 'WORKBENCH_REMOTE_BASE_URL',
  model: 'WORKBENCH_REMOTE_MODEL',
  apiKey: 'WORKBENCH_REMOTE_API_KEY'
};

function remoteOverrides(local, env) {
  const overrides = {};
  for (const [field, variable] of Object.entries(remoteFieldEnv)) {
    if (env[variable] != null) {
      overrides[field] = Object.freeze({ value: env[variable], source: 'env', variable });
    } else if (local?.[field] != null) {
      overrides[field] = Object.freeze({ value: local[field], source: 'config' });
    }
  }
  return Object.freeze(overrides);
}

/** 界面可以先存地址来查模型列表，地址和模型名都齐了才允许切换路由。 */
export function resolveRemoteConfig(overrides, saved, { allowIncomplete = true } = {}) {
  const values = {};
  for (const field of Object.keys(remoteFieldEnv)) {
    values[field] = overrides[field]?.value ?? saved?.[field];
  }
  return normalizeRemote(values, {}, { allowIncomplete });
}

/**
 * 远程看图服务（设计 11 补充）：OpenAI 兼容接口，图片会发过去。和外部接口同一套校验；
 * 密钥优先读环境变量 WORKBENCH_VISION_API_KEY，其次 config.local.json（不入库）。没有密钥就算没配置。
 * payload：原样并进请求体的额外字段（例如关掉思考），由配置给，代码里不写死某家的参数。
 */
function normalizeVisionRemote(value, env) {
  const remote = normalizeRemote(value, env, { name: 'vision.remote', envPrefix: 'WORKBENCH_VISION' });
  const payload = value.payload ?? {};
  requireObject(payload, 'vision.remote.payload');
  // 远程回答的长度上限：会思考的模型思考也算在里面，要给够（实测 1024 会把答案截断）
  if (value.maxTokens !== undefined && !(Number.isInteger(value.maxTokens) && value.maxTokens >= 256 && value.maxTokens <= 32768)) {
    throw new Error('vision.remote.maxTokens 必须是 256–32768 的整数');
  }
  // 首选模型回 429（太挤 / 限速）时依次换用的模型
  const fallbackModels = value.fallbackModels ?? [];
  if (!Array.isArray(fallbackModels) || !fallbackModels.every((item) => typeof item === 'string' && item.trim() !== '')) {
    throw new Error('vision.remote.fallbackModels 必须是模型名数组');
  }
  // 密钥从哪来：环境变量、配置文件；都没有时可以在界面上填（存在 dataDir 的单独文件里，见 vision.mjs）
  const keySource = env.WORKBENCH_VISION_API_KEY ? 'env' : remote.apiKey !== '' ? 'config' : '';
  return Object.freeze({
    ...remote,
    configured: remote.configured && remote.apiKey !== '',
    keySource,
    payload: Object.freeze(structuredClone(payload)),
    maxTokens: value.maxTokens ?? 4096,
    fallbackModels: Object.freeze([...fallbackModels])
  });
}

export function loadConfig(env = process.env, {
  localPath = resolve(serverDir, 'config.local.json'), readSavedRemote
} = {}) {
  const defaults = readJson(resolve(serverDir, 'config.default.json'));
  const local = readJson(localPath, true);

  requireObject(defaults.llama, 'llama');
  if (Object.hasOwn(local, 'llama')) {
    requireObject(local.llama, 'llama');
  }

  requireObject(defaults.embed, 'embed');
  if (Object.hasOwn(local, 'embed')) {
    requireObject(local.embed, 'embed');
  }

  requireObject(defaults.vision, 'vision');
  if (Object.hasOwn(local, 'vision')) {
    requireObject(local.vision, 'vision');
  }

  const config = {
    ...defaults,
    ...local,
    llama: {
      ...defaults.llama,
      ...(local.llama ?? {})
    },
    embed: {
      ...defaults.embed,
      ...(local.embed ?? {})
    },
    vision: {
      ...defaults.vision,
      ...(local.vision ?? {}),
      // 远程看图服务和默认值深合并：config.local.json 里只写 apiKey 就行
      remote: {
        ...(defaults.vision.remote ?? {}),
        ...(local.vision?.remote ?? {})
      }
    }
  };

  if (env.WORKBENCH_PORT !== undefined) {
    const port = typeof env.WORKBENCH_PORT === 'string' && /^\d+$/.test(env.WORKBENCH_PORT)
      ? Number(env.WORKBENCH_PORT) : NaN;
    requireInteger(port, 'WORKBENCH_PORT', 1024, 65535);
    config.port = port;
  }
  config.portSource = env.WORKBENCH_PORT === undefined
    ? (Object.hasOwn(local, 'port') ? 'config.local.json' : 'config.default.json')
    : (['desktop.json', 'desktop-default'].includes(env.WORKBENCH_PORT_SOURCE)
      ? env.WORKBENCH_PORT_SOURCE : 'WORKBENCH_PORT');
  config.localConfigPath = localPath;
  config.localEngineSources = Object.freeze({
    llamaExe: Object.hasOwn(local.llama ?? {}, 'exe') ? 'config.local.json' : 'config.default.json',
    modelsDir: Object.hasOwn(local, 'modelsDir') ? 'config.local.json' : 'config.default.json'
  });

  if (config.host !== '127.0.0.1') {
    throw new Error('host 必须是 127.0.0.1');
  }
  if (config.llama.host !== '127.0.0.1') {
    throw new Error('llama.host 必须是 127.0.0.1');
  }

  // 工具：workspace 为空 = 文件类工具不提供；filesOnRemote = 走外部接口时也给文件类工具；web = 联网工具
  const toolsLocal = isObject(local.tools) ? local.tools : {};
  const toolsRaw = { workspace: '', execFiles: true, execCommand: true, execLocal: false, execLocalGrants: false, execAutoOffline: true, filesOnRemote: true, execOnRemote: true, web: true, webDocHosts: DEFAULT_DOC_HOSTS, webSearch: 'off', archiveResults: true, memoryOnRemote: false, mcpOnRemote: false, sessionsOnRemote: false, ...(defaults.tools ?? {}), ...toolsLocal };
  const workspace = env.WORKBENCH_TOOLS_WORKSPACE ?? toolsRaw.workspace;
  const filesOnRemote = env.WORKBENCH_TOOLS_FILES_ON_REMOTE !== undefined
    ? env.WORKBENCH_TOOLS_FILES_ON_REMOTE === '1'
    : toolsRaw.filesOnRemote;
  if (typeof workspace !== 'string') throw new Error('tools.workspace 必须是字符串');
  if (typeof filesOnRemote !== 'boolean') throw new Error('tools.filesOnRemote 必须是布尔值');
  const projectNotes = env.WORKBENCH_TOOLS_PROJECT_NOTES !== undefined
    ? env.WORKBENCH_TOOLS_PROJECT_NOTES === '1' : toolsRaw.projectNotes;
  if (typeof projectNotes !== 'boolean') throw new Error('tools.projectNotes 必须是布尔值');
  const userInstructions = toolsRaw.userInstructions;
  if (!validUserInstructions(userInstructions)) throw new Error(`tools.userInstructions 必须是文字，最多 ${MAX_USER_INSTRUCTIONS} 字`);
  const execFiles = env.WORKBENCH_TOOLS_EXEC_FILES !== undefined
    ? env.WORKBENCH_TOOLS_EXEC_FILES === '1' : toolsRaw.execFiles;
  if (typeof execFiles !== 'boolean') throw new Error('tools.execFiles 必须是布尔值');
  const execTrustedWorkspace = env.WORKBENCH_TOOLS_EXEC_TRUSTED_WORKSPACE ?? toolsRaw.execTrustedWorkspace ?? '';
  if (typeof execTrustedWorkspace !== 'string') throw new Error('tools.execTrustedWorkspace 必须是字符串');
  const execCommand = env.WORKBENCH_TOOLS_EXEC_COMMAND !== undefined
    ? env.WORKBENCH_TOOLS_EXEC_COMMAND === '1' : toolsRaw.execCommand;
  if (typeof execCommand !== 'boolean') throw new Error('tools.execCommand 必须是布尔值');
  const execLocal = env.WORKBENCH_TOOLS_EXEC_LOCAL !== undefined
    ? env.WORKBENCH_TOOLS_EXEC_LOCAL === '1' : toolsRaw.execLocal;
  if (typeof execLocal !== 'boolean') throw new Error('tools.execLocal 必须是布尔值');
  // 本地模型也能「本会话按程序/目录放行」；默认关，即每次都问
  const execLocalGrants = env.WORKBENCH_TOOLS_EXEC_LOCAL_GRANTS !== undefined
    ? env.WORKBENCH_TOOLS_EXEC_LOCAL_GRANTS === '1' : toolsRaw.execLocalGrants;
  if (typeof execLocalGrants !== 'boolean') throw new Error('tools.execLocalGrants 必须是布尔值');
  // 隔离环境里断网、默认内存的命令不弹确认（2026-12-21 用户定）；写回工作区仍要确认
  const execAutoOffline = env.WORKBENCH_TOOLS_EXEC_AUTO_OFFLINE !== undefined
    ? env.WORKBENCH_TOOLS_EXEC_AUTO_OFFLINE === '1' : toolsRaw.execAutoOffline;
  if (typeof execAutoOffline !== 'boolean') throw new Error('tools.execAutoOffline 必须是布尔值');
  const execOnRemote = env.WORKBENCH_TOOLS_EXEC_ON_REMOTE !== undefined
    ? env.WORKBENCH_TOOLS_EXEC_ON_REMOTE === '1' : toolsRaw.execOnRemote;
  if (typeof execOnRemote !== 'boolean') throw new Error('tools.execOnRemote 必须是布尔值');
  const web = env.WORKBENCH_TOOLS_WEB !== undefined ? env.WORKBENCH_TOOLS_WEB === '1' : toolsRaw.web;
  if (typeof web !== 'boolean') throw new Error('tools.web 必须是布尔值');
  const webDocHosts = toolsRaw.webDocHosts;
  if (!validDocHosts(webDocHosts)) throw new Error('tools.webDocHosts 必须是网站域名数组');
  const webSearch = env.WORKBENCH_TOOLS_WEB_SEARCH ?? toolsRaw.webSearch;
  if (!['off', 'deepseek'].includes(webSearch)) throw new Error('tools.webSearch 只能是 off 或 deepseek');
  const archiveResults = env.WORKBENCH_TOOLS_ARCHIVE !== undefined
    ? env.WORKBENCH_TOOLS_ARCHIVE === '1'
    : toolsRaw.archiveResults;
  if (typeof archiveResults !== 'boolean') throw new Error('tools.archiveResults 必须是布尔值');
  // 记忆（设计 08）：走外部接口时带不带记忆，默认不带
  const memoryOnRemote = env.WORKBENCH_TOOLS_MEMORY_ON_REMOTE !== undefined
    ? env.WORKBENCH_TOOLS_MEMORY_ON_REMOTE === '1'
    : toolsRaw.memoryOnRemote;
  if (typeof memoryOnRemote !== 'boolean') throw new Error('tools.memoryOnRemote 必须是布尔值');
  // MCP 工具（设计 10）：走外部接口时给不给，默认不给（工具说明和结果会发给外部服务）
  const mcpOnRemote = env.WORKBENCH_TOOLS_MCP_ON_REMOTE !== undefined
    ? env.WORKBENCH_TOOLS_MCP_ON_REMOTE === '1'
    : toolsRaw.mcpOnRemote;
  if (typeof mcpOnRemote !== 'boolean') throw new Error('tools.mcpOnRemote 必须是布尔值');
  const sessionsOnRemote = env.WORKBENCH_TOOLS_SESSIONS_ON_REMOTE !== undefined
    ? env.WORKBENCH_TOOLS_SESSIONS_ON_REMOTE === '1'
    : toolsRaw.sessionsOnRemote;
  if (typeof sessionsOnRemote !== 'boolean') throw new Error('tools.sessionsOnRemote 必须是布尔值');
  config.tools = Object.freeze({
    workspace: workspace === '' ? '' : resolve(serverDir, workspace),
    projectNotes,
    userInstructions,
    execFiles,
    execCommand,
    execLocal,
    execLocalGrants,
    execAutoOffline,
    execTrustedWorkspace: execTrustedWorkspace === '' ? '' : resolve(serverDir, execTrustedWorkspace),
    filesOnRemote,
    execOnRemote,
    web,
    webDocHosts: Object.freeze([...webDocHosts]),
    webSearch,
    archiveResults,
    memoryOnRemote,
    mcpOnRemote,
    sessionsOnRemote
  });

  const wsl = { ...defaults.exec.wsl, ...local.exec?.wsl };
  const importExclude = local.exec?.importExclude ?? defaults.exec.importExclude;
  const { memoryDefaultMb, memoryMaxMb } = { ...defaults.exec, ...local.exec };
  if (typeof wsl.distro !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(wsl.distro)) {
    throw new Error('exec.wsl.distro 必须是有效的 WSL 发行版名');
  }
  if (typeof wsl.wslExe !== 'string' || !/^[A-Za-z]:[\\/]/.test(wsl.wslExe) ||
      win32.basename(wsl.wslExe).toLowerCase() !== 'wsl.exe' || /[\p{Cc}\p{Cf}]/u.test(wsl.wslExe)) {
    throw new Error('exec.wsl.wslExe 必须是本机 wsl.exe 的绝对路径');
  }
  if (!Array.isArray(importExclude) || importExclude.some((name) =>
    typeof name !== 'string' || !name || name === '.' || name === '..' || /[\\/\p{Cc}\p{Cf}]/u.test(name))) {
    throw new Error('exec.importExclude 必须是目录名称数组');
  }
  requireInteger(memoryMaxMb, 'exec.memoryMaxMb', 256, 65536);
  requireInteger(memoryDefaultMb, 'exec.memoryDefaultMb', 256, memoryMaxMb);
  const limits = loadExecLimits(local.exec?.limits === undefined ? {} : local.exec.limits, env);
  config.exec = { wsl: { distro: wsl.distro, wslExe: win32.normalize(wsl.wslExe) }, importExclude, memoryDefaultMb, memoryMaxMb,
    limits, ...loadExecPackages(local.exec) };

  extras.configure(config, serverDir);

  // 旧版本有过 route: 'harness'，已删除；旧的 config.local.json 里还写着的，退回本机直连，不让启动失败
  if (config.route === 'harness') config.route = 'direct';
  delete config.harness;

  validateRouteOverrides({ route: config.route });

  requireInteger(config.port, 'port', 1, 65535);
  requireInteger(config.llama.port, 'llama.port', 1, 65535);

  requireInteger(config.llama.ctx, 'llama.ctx', 1);
  requireInteger(config.llama.cpuMoe, 'llama.cpuMoe', 0);
  requireInteger(config.llama.threads, 'llama.threads', 1);
  requireInteger(config.llama.ngl, 'llama.ngl', 0);
  requireString(config.llama.cacheTypeK, 'llama.cacheTypeK');
  requireString(config.llama.cacheTypeV, 'llama.cacheTypeV');
  requireInteger(config.llama.cacheRamMiB, 'llama.cacheRamMiB', -1);

  requireArgList(config.llama.extraArgs, 'llama.extraArgs');

  // 按模型文件名（不区分大小写）追加的额外参数，例如 MTP 模型要 -np 1 --spec-type draft-mtp
  config.llama.modelArgs = normalizeModelMap(config.llama.modelArgs, 'llama.modelArgs', (args, field) => {
    requireArgList(args, field);
    return Object.freeze([...args]);
  });
  config.llama.modelExe = normalizeModelMap(config.llama.modelExe, 'llama.modelExe', (exe, field) => {
    requireString(exe, field);
    return resolve(serverDir, exe);
  });
  config.llama.modelCpuMoe = normalizeModelMap(config.llama.modelCpuMoe, 'llama.modelCpuMoe', (cpuMoe, field) => {
    requireInteger(cpuMoe, field, 0);
    return cpuMoe;
  });
  // 按模型文件名换成别的推理引擎（例如 PolyStrata）：不拼 llama-server 参数，直接跑这条命令。
  // args 里的 {host}、{port} 换成 llama.host / llama.port；引擎要提供 OpenAI 兼容接口和 /health（status: ok）。
  config.llama.modelCommand = normalizeModelMap(config.llama.modelCommand, 'llama.modelCommand', (command, field) => {
    requireObject(command, field);
    requireString(command.exe, field + '.exe');
    // 整条命令都由这里给出，不走 llama-server 的受管理参数检查
    if (!Array.isArray(command.args)) throw new Error(`${field}.args 必须是字符串数组`);
    command.args.forEach((arg, index) => requireString(arg, `${field}.args[${index}]`));
    if (command.cwd !== undefined) requireString(command.cwd, field + '.cwd');
    return Object.freeze({
      exe: resolve(serverDir, command.exe),
      args: Object.freeze([...command.args]),
      cwd: command.cwd === undefined ? null : resolve(serverDir, command.cwd)
    });
  });

  // 嵌入服务（语义检索用，设计 07）：和对话模型共用 exe / host，端口、模型、线程分开
  requireInteger(config.embed.port, 'embed.port', 1, 65535);
  requireInteger(config.embed.ctx, 'embed.ctx', 1);
  requireInteger(config.embed.threads, 'embed.threads', 1);
  requireInteger(config.embed.ngl, 'embed.ngl', 0);
  // 看图服务（设计 11）：同上，另加视觉投影文件 mmproj；按需启动、空闲 idleMinutes 分钟后停
  requireInteger(config.vision.port, 'vision.port', 1, 65535);
  requireInteger(config.vision.ctx, 'vision.ctx', 1);
  requireInteger(config.vision.threads, 'vision.threads', 1);
  requireInteger(config.vision.ngl, 'vision.ngl', 0);
  requireInteger(config.vision.idleMinutes, 'vision.idleMinutes', 1);
  requireInteger(config.vision.minFreeMiB, 'vision.minFreeMiB', 0);
  const enginePorts = [config.llama.port, config.embed.port, config.vision.port];
  if (new Set(enginePorts).size !== enginePorts.length) {
    throw new Error('port、llama.port、embed.port、vision.port 不能相同');
  }
  if (enginePorts.includes(config.port)) {
    const error = new Error('port、llama.port、embed.port、vision.port 不能相同');
    if (env.WORKBENCH_PORT !== undefined) error.code = 'WORKBENCH_PORT_RESERVED';
    throw error;
  }

  requireString(config.logDir, 'logDir');
  requireString(config.dataDir, 'dataDir');
  requireInteger(config.logRingSize, 'logRingSize', 1);
  requireInteger(config.startTimeoutSec, 'startTimeoutSec', 1);

  config.llama.exe = resolveOptionalPath(config.llama.exe, 'llama.exe');
  config.llama.model = resolveOptionalPath(config.llama.model, 'llama.model');
  config.modelsDir = resolveOptionalPath(config.modelsDir, 'modelsDir');
  config.logDir = env.WORKBENCH_LOG_DIR
    ? resolve(env.WORKBENCH_LOG_DIR)
    : resolve(serverDir, config.logDir);
  // 桌面版打包后可用环境变量把数据放到用户目录
  config.dataDir = env.WORKBENCH_DATA_DIR
    ? resolve(env.WORKBENCH_DATA_DIR)
    : resolve(serverDir, config.dataDir);

  config.embed = Object.freeze({
    exe: config.llama.exe,
    host: config.llama.host,
    model: resolveOptionalPath(config.embed.model, 'embed.model'),
    port: config.embed.port,
    ctx: config.embed.ctx,
    threads: config.embed.threads,
    ngl: config.embed.ngl,
    cpuMoe: 0
  });

  config.vision = Object.freeze({
    exe: config.llama.exe,
    host: config.llama.host,
    model: resolveOptionalPath(config.vision.model, 'vision.model'),
    mmproj: resolveOptionalPath(config.vision.mmproj, 'vision.mmproj'),
    port: config.vision.port,
    ctx: config.vision.ctx,
    threads: config.vision.threads,
    ngl: config.vision.ngl,
    idleMinutes: config.vision.idleMinutes,
    minFreeMiB: config.vision.minFreeMiB,
    cpuMoe: 0,
    remote: normalizeVisionRemote(config.vision.remote, env)
  });

  config.remoteOverrides = remoteOverrides(isObject(local.remote) ? local.remote : {}, env);
  config.remote = resolveRemoteConfig(config.remoteOverrides, {
    ...defaults.remote, ...readSavedRemote?.(config.dataDir)
  }, { allowIncomplete: Boolean(readSavedRemote) });
  if (config.route === 'remote' && !config.remote.configured) {
    throw new Error('route 为 remote 时必须配置 remote.baseUrl 和 remote.model');
  }

  Object.freeze(config.llama.extraArgs);
  Object.freeze(config.llama);
  return Object.freeze(config);
}
