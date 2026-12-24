import { execFile, spawn } from 'node:child_process';
import { access, constants, lstat, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { localEngineSources } from './local-settings.mjs';
import { countGgufFiles, rescanModels } from './models.mjs';
import { expiredWithoutRefresh, hasManualAuthorization } from './mcp/oauth-files.mjs';
import { PLUGIN_ID } from './plugins/manifest.mjs';
import { normalizePath } from './plugins/package.mjs';
import { fetchRemoteModels } from './remote-settings.mjs';

const dayMs = 24 * 60 * 60 * 1000;
const mcpIdPattern = /^mcp_[a-f0-9]{12}$/;
const sqliteProbe = new URL('./diagnostics-sqlite.mjs', import.meta.url);
const sqliteProbes = new Map();
const severities = ['ok', 'info', 'warn', 'error'];

function language(locale) {
  return locale === 'en-US' ? (_zh, en) => en : (zh) => zh;
}

async function within(milliseconds, check, fallback) {
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      new Promise((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(fallback);
        }, milliseconds);
      }),
      Promise.resolve().then(() => check(controller.signal))
    ]);
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

function probeEnvironment() {
  const env = {};
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

async function fileStat(path) {
  try {
    return await stat(path);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

export async function probeLlamaVersion(exe, { timeout = 5000, signal, versionArgs = ['--version'] } = {}) {
  if (!exe) return 'unconfigured';
  if (!(await fileStat(exe))?.isFile()) return 'missing';
  signal?.throwIfAborted();
  return new Promise((resolve) => {
    const child = spawn(exe, versionArgs, { signal, windowsHide: true, stdio: 'ignore', env: probeEnvironment() });
    const finish = (status) => {
      clearTimeout(timer);
      resolve(status);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish('failed');
    }, timeout);
    child.once('error', () => finish('failed'));
    child.once('exit', (code) => finish(code === 0 ? 'ok' : 'failed'));
  });
}

async function checkConfig(config, store, say, signal) {
  const title = say('配置', 'Configuration');
  const source = (value) => value === 'settings' ? say('界面保存值', 'Saved in Settings') : value;
  const { llamaExe, modelsDir } = localEngineSources(config, store);
  const details = [
    say(`引擎路径来源：${source(llamaExe)}`, `Engine executable source: ${source(llamaExe)}`),
    say(`模型目录来源：${source(modelsDir)}`, `Model folder source: ${source(modelsDir)}`),
    config.remote.configured ? say('云端接口已设置', 'External API is configured')
      : say('云端接口未设置', 'External API is unconfigured'),
    config.remote.apiKey ? say('云端密钥已设置', 'External API key is set') : say('云端密钥未设置', 'External API key is unset')
  ];
  try {
    const text = await readFile(config.localConfigPath, { encoding: 'utf8', signal });
    const parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Expected object');
    return { id: 'config', title, level: 'ok', summary: say('config.local.json 可以解析', 'config.local.json is readable'), details };
  } catch (error) {
    if (error.code === 'ENOENT') {
      return { id: 'config', title, level: 'info', summary: say('没有 config.local.json', 'No config.local.json'), details };
    }
    details.push(say('请检查文件权限与 JSON 语法，修改后重启后端。', 'Check file permissions and JSON syntax, then restart the backend.'));
    return { id: 'config', title, level: 'error', summary: say('无法读取或解析 config.local.json', 'Cannot read or parse config.local.json'), details };
  }
}

export function oauthTokenState(data, now = Date.now()) {
  const present = typeof data.access_token === 'string' && data.access_token !== '';
  const refresh = typeof data.refresh_token === 'string' && data.refresh_token !== '';
  const expiry = data.expires_at;
  const status = !present ? 'missing' : !Number.isSafeInteger(expiry) ? 'unknown'
    : expiry <= now ? 'expired' : expiry - now <= dayMs ? 'soon' : 'valid';
  return { status, refresh };
}

async function checkOAuth(manager, say, check, signal) {
  const items = [];
  const now = Date.now();
  for (const server of manager.store.listServers({ readOAuth: false })) {
    signal.throwIfAborted();
    if (server.transport !== 'http' || hasManualAuthorization(server) || !mcpIdPattern.test(server.id)) continue;
    const id = `mcp-${server.id}`;
    if (check && check !== 'mcp' && check !== id) continue;
    const title = `MCP · ${server.alias}`;
    let data;
    try {
      const saved = await manager.store.oauthFiles.loadAsync(server.id, signal);
      data = { ...saved, ...server.ownerOAuth };
    } catch {
      items.push({ id, title, level: 'warn', summary: say('无法读取 OAuth 登录文件', 'Cannot read OAuth sign-in file'),
        details: [say('请在设置 → MCP 检查此服务的登录状态。', 'Check this service’s sign-in status in Settings → MCP.')] });
      continue;
    }
    const active = manager.entries.get(server.id)?.oauth;
    if (!(data.clientId || data.registration || data.scopes?.length || data.binding || data.access_token ||
          data.refresh_token || active?.hasChallenge || active?.problem)) continue;

    const { status, refresh } = oauthTokenState(data, now);
    const summary = {
      missing: say('暂无登录令牌', 'No sign-in token'),
      unknown: say('令牌已保存，到期时间未知', 'Token saved, expiration unknown'),
      expired: say('登录令牌已过期', 'Sign-in token has expired'),
      soon: say('登录令牌将在 24 小时内过期', 'Sign-in token expires within 24 hours'),
      valid: say('登录令牌有效', 'Sign-in token is valid')
    }[status];
    const details = [refresh ? say('刷新令牌已保存', 'Refresh token is present')
      : say('没有刷新令牌', 'No refresh token')];
    const needsClear = expiredWithoutRefresh(data, now);
    if (needsClear || status === 'missing') {
      details.push(say('请到 设置 → MCP 重新登录。', 'Sign in again in Settings → MCP.'));
    }
    const level = needsClear ? 'warn' : status === 'valid' ? 'ok' : 'info';
    items.push({ id, title, level, summary, details,
      ...(needsClear && !server.pluginLocked && { fix: { id: `clear-oauth-${server.id}`, label: say('清除失效令牌', 'Clear expired token') } }) });
  }
  if (items.length) return items;
  return [{ id: check ?? 'mcp', title: say('MCP 登录', 'MCP sign-in'), level: 'info',
    summary: say('没有已配置 OAuth 登录的 MCP 服务', 'No MCP services with OAuth sign-in configured') }];
}

async function isRegularFile(directory, entry) {
  try {
    const parts = normalizePath(entry, 'entry').split('/');
    let path = directory;
    for (const part of parts.slice(0, -1)) {
      path = join(path, part);
      if (!(await lstat(path)).isDirectory()) return false;
    }
    return (await lstat(join(path, parts.at(-1)))).isFile();
  } catch {
    return false;
  }
}

async function checkPlugins(store, say, signal) {
  const plugins = store.list();
  const title = say('插件与钩子', 'Plugins and hooks');
  if (!plugins.length) return { id: 'plugins', title, level: 'info', summary: say('没有已安装插件', 'No plugins installed') };
  let issues = 0;
  let hooks = 0;
  const details = [];
  for (const { id, fingerprint } of plugins) {
    signal.throwIfAborted();
    if (!PLUGIN_ID.test(id) || typeof fingerprint !== 'string' || !/^[a-f0-9]{16}$/.test(fingerprint)) {
      issues++;
      details.push(say('有插件的安装记录无效', 'A plugin installation record is invalid'));
      continue;
    }
    const directory = join(store.packages, id, fingerprint);
    let manifest;
    try {
      if (!(await lstat(join(store.packages, id))).isDirectory() || !(await lstat(directory)).isDirectory()) {
        throw new Error('Expected package directory');
      }
      const path = join(directory, 'plugin.json');
      const info = await lstat(path);
      if (!info.isFile() || info.size > 1024 * 1024) throw new Error('Invalid manifest file');
      manifest = JSON.parse(await readFile(path, { encoding: 'utf8', signal }));
      if (manifest?.id !== id || !Array.isArray(manifest.hooks ?? [])) throw new Error('Invalid manifest');
    } catch {
      issues++;
      details.push(say(`${id} 的 plugin.json 无法读取或解析`, `Cannot read or parse plugin.json for ${id}`));
      continue;
    }
    details.push(say(`${id} 的 plugin.json 可以解析`, `plugin.json for ${id} is readable`));
    for (const hook of manifest.hooks ?? []) {
      signal.throwIfAborted();
      hooks++;
      const exists = typeof hook?.entry === 'string' && /\.m?js$/.test(hook.entry) && await isRegularFile(directory, hook.entry);
      if (!exists) issues++;
      const name = typeof hook?.id === 'string' && /^[a-z0-9][a-z0-9._-]{1,63}$/.test(hook.id) ? hook.id : `#${hooks}`;
      details.push(exists ? say(`${id} / ${name}：脚本存在`, `${id} / ${name}: script found`)
        : say(`${id} / ${name}：脚本缺失或路径无效`, `${id} / ${name}: missing script or invalid path`));
    }
  }
  if (hooks) {
    // The hook runner uses the Node executable already hosting this backend.
    const ok = await access(process.execPath, constants.X_OK).then(() => Boolean(process.versions.node), () => false);
    if (!ok) issues++;
    details.push(ok ? say('Node 钩子解释器可运行', 'Node hook interpreter runs')
      : say('Node 钩子解释器不可执行', 'Node hook interpreter is not executable'));
  }
  if (issues) details.push(say('请在设置 → 插件核对安装包，必要时重新安装。', 'Check the installed package in Settings → Plugins and reinstall it if needed.'));
  return { id: 'plugins', title, level: issues ? 'warn' : 'ok', details,
    summary: say(`${plugins.length} 个插件，${hooks} 个钩子，${issues} 个问题`, `${plugins.length} plugins, ${hooks} hooks, ${issues} issues`) };
}

async function checkEngine(config, managers, say) {
  const portSource = config.portSource === 'desktop-default' ? say('桌面默认值', 'Desktop default') : config.portSource;
  const running = managers.some((manager) => ['running', 'external'].includes(manager.status().state));
  const port = say(`后端端口 ${config.port}（${portSource}）`, `Backend port ${config.port} (${portSource})`);
  const runningText = running ? say('有本地模型在运行', 'A local model is running') : say('没有本地模型在运行', 'No local model is running');
  const [version, directory, remote] = await Promise.all([
    within(5500, (signal) => probeLlamaVersion(config.llama.exe, { signal }), 'failed'),
    within(6500, async (signal) => {
      if (!config.modelsDir || !(await fileStat(config.modelsDir))?.isDirectory()) return null;
      return countGgufFiles(config.modelsDir, signal);
    }, 'failed'),
    config.remote.configured ? within(10_000, async (signal) => (await fetchRemoteModels(config.remote, signal)).ok, false) : null
  ]);
  const executable = {
    ok: ['ok', say('llama-server --version 成功', 'llama-server --version succeeded')],
    unconfigured: ['info', say('未设置 llama-server 路径', 'llama-server path is unset')],
    missing: ['warn', say('找不到 llama-server，请检查本地引擎路径。', 'llama-server is missing. Check its path in Settings.')],
    failed: ['warn', say('llama-server --version 失败或超时，请检查可执行文件及其运行库。', 'llama-server --version failed or timed out. Check the executable and its runtime libraries.')]
  }[version];
  const models = typeof directory === 'number' ? [directory > 0 ? 'ok' : 'info',
    say(`模型目录可读，${directory} 个 GGUF 文件`, `Model folder is readable, ${directory} GGUF files`)]
    : [config.modelsDir ? 'warn' : 'info', directory === 'failed'
      ? say('扫描模型目录失败或超时，请检查目录访问权限。', 'Model scan failed or timed out. Check folder permissions.')
      : say('模型目录未设置或不存在，请检查本地引擎设置。', 'Model folder is unset or missing. Check local engine settings.')];
  const cloud = remote === null ? ['info', say('云端接口未设置', 'External API is unconfigured')]
    : remote ? ['ok', say('云端接口的模型列表可访问', 'External API model list is reachable')]
      : ['warn', say('无法读取云端模型列表，请在外部接口设置里核对地址和密钥。', 'Cannot read the external model list. Check the endpoint and key in External API settings.')];
  const checks = [executable, models, cloud];
  const level = severities[Math.max(...checks.map(([status]) => severities.indexOf(status)))];
  const concerns = checks.filter(([status]) => status === 'warn').length;
  return { id: 'engine', title: say('引擎与接口', 'Engine and APIs'), level,
    summary: concerns ? say(`${port} · ${concerns} 项需检查`, `${port} · ${concerns} to review`) : `${port} · ${runningText}`,
    details: [runningText, ...checks.map(([, message]) => message)],
    ...(typeof directory === 'number' && { fix: { id: 'rescan-models', label: say('重新扫描模型', 'Rescan models') } }) };
}

function probeSqlite(path) {
  if (sqliteProbes.has(path)) return sqliteProbes.get(path);
  const worker = new Worker(sqliteProbe, { workerData: path, execArgv: ['--no-warnings'] });
  const check = new Promise((resolve) => {
    const timer = setTimeout(() => {
      resolve('timeout');
      void worker.terminate().catch(() => {});
    }, 6500);
    worker.once('message', resolve);
    worker.once('error', () => resolve('failed'));
    worker.once('exit', () => {
      clearTimeout(timer);
      sqliteProbes.delete(path);
      resolve('failed');
    });
  });
  sqliteProbes.set(path, check);
  return check;
}

export async function checkSessionDatabase(path, say) {
  const title = say('会话库完整性', 'Session database integrity');
  const [db, wal, shm] = await Promise.all([path, `${path}-wal`, `${path}-shm`].map(fileStat));
  const details = [db ? say(`库文件 ${db.size} 字节`, `Database file: ${db.size} bytes`) : say('找不到库文件', 'Database file is missing'),
    say(`-wal ${wal ? '存在' : '不存在'}，-shm ${shm ? '存在' : '不存在'}。SQLite 的 WAL 模式可以正常使用这些文件。`,
      `-wal ${wal ? 'present' : 'absent'}, -shm ${shm ? 'present' : 'absent'}. SQLite can use these files during normal WAL operation.`)];
  let result;
  if (db?.isFile() && db.size >= 100) {
    result = await probeSqlite(path);
  }
  if (result === 'ok') {
    if (wal?.size > 32) {
      details.push(say('本次核对了主库文件。为避免写入 SQLite 共享内存文件，未检查 WAL 中的事务。',
        'The main database was checked. Transactions in the WAL were left unchecked to avoid writes to SQLite shared memory.'));
      return { id: 'sessions', title, level: 'info', summary: say('主库 quick_check 通过，WAL 事务未检查', 'Main database passed quick_check. WAL transactions were not checked.'), details };
    }
    return { id: 'sessions', title, level: 'ok', summary: say('SQLite quick_check 通过', 'SQLite quick_check passed'), details };
  }
  if (result === 'changed') {
    return { id: 'sessions', title, level: 'info', summary: say('检查期间主库发生变化，请重新检查', 'The main database changed during the check. Run it again.'), details };
  }
  const summary = say('SQLite quick_check 未通过或无法完成', 'SQLite quick_check failed or could not finish');
  details.push(say('建议先备份整个数据目录，再检查库文件。', 'Back up the entire data folder before investigating the database.'));
  return { id: 'sessions', title, level: 'error', summary, details };
}

export async function checkWsl({ wslExe, distro }, say, signal) {
  const title = 'WSL';
  const unavailable = { id: 'wsl', title, level: 'info', summary: say('WSL 不可用', 'WSL unavailable'),
    details: [say('可能关闭了虚拟化、未安装 WSL，或未找到配置的发行版。只影响需要 WSL 的命令隔离模式。',
      'Virtualization may be disabled, WSL may be absent, or the configured distribution may be missing. Only command isolation modes that require WSL are affected.')] };
  try {
    const { ok, stdout } = await new Promise((resolve) => {
      execFile(wslExe, ['-l', '-q'], { timeout: 3000, signal, encoding: 'buffer', env: probeEnvironment(),
        windowsHide: true, maxBuffer: 64 * 1024 }, (error, output) => resolve({ ok: !error, stdout: output }));
    });
    if (!ok) return unavailable;
    const text = stdout.toString(stdout.includes(0) ? 'utf16le' : 'utf8');
    if (!text.split(/\r?\n/).some((name) => name.trim().toLowerCase() === distro.toLowerCase())) return unavailable;
    return { id: 'wsl', title, level: 'ok', summary: say(`找到发行版 ${distro}`, `Found distribution ${distro}`) };
  } catch {
    return unavailable;
  }
}

export async function handleDiagnosticsApi(method, pathname, { config, sessionStore, mcpManager, pluginStore, managers, searchParams }) {
  const say = language(searchParams?.get('lang'));
  if (pathname === '/api/diagnostics') {
    if (method !== 'GET') return { status: 405, headers: { allow: 'GET' }, json: { error: 'GET required' } };
    const check = searchParams?.get('check');
    const definitions = [
      ['config', say('配置', 'Configuration'), 3500, (signal) => checkConfig(config, sessionStore, say, signal)],
      ['mcp', say('MCP 登录', 'MCP sign-in'), 3500, (signal) => checkOAuth(mcpManager, say, check, signal)],
      ['plugins', say('插件与钩子', 'Plugins and hooks'), 8000, (signal) => checkPlugins(pluginStore, say, signal)],
      ['engine', say('引擎与接口', 'Engine and APIs'), 11_000, () => checkEngine(config, managers, say)],
      ['sessions', say('会话库完整性', 'Session database integrity'), 7500,
        () => checkSessionDatabase(join(config.dataDir, 'workbench.db'), say)],
      // 只有 Windows 有 WSL
      ...(process.platform === 'win32' ? [['wsl', 'WSL', 4000, (signal) => checkWsl(config.exec.wsl, say, signal)]] : [])
    ];
    const specific = check?.startsWith('mcp-') && mcpIdPattern.test(check.slice(4)) ? 'mcp' : check;
    const selected = check ? definitions.filter(([id]) => id === specific) : definitions;
    if (!selected.length) return { status: 400, json: { error: say('未知的诊断项', 'Unknown diagnostic check') } };
    const items = await Promise.all(selected.map(([id, title, budget, run]) => within(budget, run, {
      id: check && specific === 'mcp' ? check : id, title, level: id === 'wsl' ? 'info' : 'error',
      summary: say('检查失败或超时', 'Check failed or timed out'),
      ...(id === 'sessions' && { details: [say('建议先备份整个数据目录。', 'Back up the entire data folder first.')] })
    })));
    return { status: 200, json: items.flat() };
  }

  const prefix = '/api/diagnostics/fix/';
  const fix = pathname.startsWith(prefix) ? pathname.slice(prefix.length) : '';
  const oauthId = fix.startsWith('clear-oauth-') ? fix.slice('clear-oauth-'.length) : '';
  if (fix !== 'rescan-models' && !mcpIdPattern.test(oauthId)) {
    return { status: 404, json: { error: say('未知的修复操作', 'Unknown repair action') } };
  }
  if (method !== 'POST') return { status: 405, headers: { allow: 'POST' }, json: { error: 'POST required' } };
  try {
    if (fix === 'rescan-models') {
      const models = await within(10_000, async (signal) => {
        if (!config.modelsDir || !(await fileStat(config.modelsDir))?.isDirectory()) return null;
        return rescanModels(config.modelsDir, signal);
      }, null);
      if (!models) return { status: 409, json: { error: say('无法重新扫描模型目录', 'Cannot rescan the model folder') } };
      return { status: 200, json: { modelCount: models.length,
        message: say(`已重新扫描，${models.length} 个可选模型`, `Scan complete. ${models.length} selectable models.`) } };
    }
    if (!mcpManager.clearExpiredOAuth(oauthId)) {
      return { status: 409, json: { error: say('当前没有可清除的失效令牌', 'There is no expired token to clear') } };
    }
    return { status: 200, json: { message: say('请到 设置 → MCP 重新登录', 'Sign in again in Settings → MCP') } };
  } catch {
    return { status: 500, json: { error: say('修复失败，请检查数据目录的访问权限。', 'Repair failed. Check data folder permissions.') } };
  }
}
