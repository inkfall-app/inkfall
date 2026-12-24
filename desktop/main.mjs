import { app, BrowserWindow, dialog, ipcMain, session, shell } from 'electron';
import http from 'node:http';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  mkdirSync, openSync, createWriteStream, existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync
} from 'node:fs';
import { spawn, execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import { loginPath } from './login-path.mjs';

const DEFAULT_PORT = 8093;
const LAST_FALLBACK_PORT = 8193;
const HOST = '127.0.0.1';
// 打包版第一次启动写进 desktop.json 的后端目录。留空 = 用安装包自带的后端；想用自己检出的仓库，填它的 server 目录
const DEFAULT_SERVER_DIR = process.env.WORKBENCH_SERVER_DIR ?? '';
const PORT_IN_USE = 'PORT_IN_USE';
const PORT_RESERVED = 'WORKBENCH_PORT_RESERVED';
const desktopDir = path.dirname(fileURLToPath(import.meta.url));
// 不用 Windows 自带的标题栏：页面自己画一条可拖动的顶栏，右上角最小化 / 最大化 / 关闭由 Electron 叠在上面（保留贴靠布局）。
// 底色透明，透出页面的壁纸；按钮颜色跟着页面的深浅色换（见 preload.cjs）。
const TITLE_BAR_HEIGHT = 34;
const TITLE_BAR = {
  dark: { color: '#00000000', symbolColor: '#e6e4ee', height: TITLE_BAR_HEIGHT },
  light: { color: '#00000000', symbolColor: '#2a2a30', height: TITLE_BAR_HEIGHT }
};
const repositoryRoot = path.resolve(desktopDir, '..');
const WINDOWS = process.platform === 'win32';
const MAC = process.platform === 'darwin';
// Linux 的窗口图标只认 png
const appIconPath = path.join(desktopDir, 'build', WINDOWS ? 'icon.ico' : 'icon.png');

let mainWindow = null;
let backend = null;
let ownBackend = false;
let backendExited = false;
let backendFailure = null;
let backendListening = false;
let backendPortFailure = null;
let phase = 'starting';
let quitting = false;
let cleanupFinished = false;
let logPath = '';
let logStream = null;
let logClosing = false;
let origin = `http://${HOST}:${DEFAULT_PORT}`;

let resolveBackendStopped;
let backendStopped;

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * 使用总时限：连接、响应头和响应体都计入 timeoutMs。
 * 返回原始状态码，由调用方决定哪些状态可接受。
 */
function request(endpoint, { method = 'GET', timeoutMs = 1500 } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    let response;

    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(result);
    };

    const req = http.request(
      new URL(endpoint, origin),
      {
        method,
        agent: false,
        headers: method === 'POST' ? { 'Content-Length': '0' } : {}
      },
      (res) => {
        response = res;
        const chunks = [];
        let bytes = 0;

        res.on('data', (chunk) => {
          bytes += chunk.length;
          if (bytes > 1024 * 1024) {
            const error = new Error('后端响应超过 1 MiB');
            finish(error);
            res.destroy(error);
            req.destroy(error);
            return;
          }
          chunks.push(chunk);
        });

        res.on('end', () => {
          finish(null, {
            statusCode: res.statusCode,
            body: Buffer.concat(chunks).toString('utf8')
          });
        });

        res.on('aborted', () => finish(new Error('后端响应中断')));
        res.on('error', (error) => finish(error));
      }
    );

    req.on('error', (error) => finish(error));

    timer = setTimeout(() => {
      const error = new Error(`请求超时：${method} ${endpoint}`);
      finish(error);
      response?.destroy(error);
      req.destroy(error);
    }, timeoutMs);

    req.end();
  });
}

async function probeBackend(timeoutMs = 1500) {
  try {
    const response = await request('/api/profile', { timeoutMs });
    if (response.statusCode === 200) {
      const status = JSON.parse(response.body);
      if (typeof status?.profile?.id === 'string' &&
          Number.isSafeInteger(status.profile.capabilities?.contextLength) &&
          (status.model === null || typeof status.model === 'string')) {
        return 'workbench';
      }
    }
    return 'occupied';
  } catch (error) {
    return error.code === 'ECONNREFUSED' ? 'free' : 'occupied';
  }
}

function isFile(filename) {
  try {
    return statSync(filename).isFile();
  } catch {
    return false;
  }
}

function loadDesktopSettings(settingsPath) {
  let contents;
  try {
    contents = readFileSync(settingsPath, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (app.isPackaged) {
      const defaults = { serverDir: DEFAULT_SERVER_DIR };
      mkdirSync(path.dirname(settingsPath), { recursive: true });
      writeFileSync(settingsPath, JSON.stringify(defaults, null, 2) + '\n', { flag: 'wx' });
      return defaults;
    }
    return {};
  }

  try {
    const settings = JSON.parse(contents.replace(/^\uFEFF/, ''));
    return settings && typeof settings === 'object' && !Array.isArray(settings) ? settings : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function saveDesktopPort(settingsPath, port) {
  const settings = loadDesktopSettings(settingsPath);
  if (!settings) throw new Error('Cannot update desktop.json because it is not a JSON object.');
  const temporary = `${settingsPath}.${randomUUID()}.tmp`;
  mkdirSync(path.dirname(settingsPath), { recursive: true });
  try {
    writeFileSync(temporary, JSON.stringify({ ...settings, port }, null, 2) + '\n', { flag: 'wx' });
    renameSync(temporary, settingsPath);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function canListen(port) {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen({ port, host: HOST, exclusive: true }, () => probe.close(() => resolve(true)));
  });
}

async function offerPortChange(port, reason) {
  const zh = app.getLocale().toLowerCase().startsWith('zh');
  const { response } = await dialog.showMessageBox({
    type: 'error', title: 'Inkfall',
    message: reason === PORT_RESERVED
      ? (zh ? `端口 ${port} 已分配给本地引擎。` : `Port ${port} is assigned to a local engine.`)
      : (zh ? `端口 ${port} 已被占用。` : `Port ${port} is in use.`),
    buttons: zh ? ['换一个空闲端口启动', '退出'] : ['Start on a free port', 'Exit'],
    defaultId: 0, cancelId: 1, noLink: true
  });
  return response === 0;
}

async function findFreePort(start, unavailable) {
  for (let candidate = start; candidate <= LAST_FALLBACK_PORT && !quitting; candidate++) {
    if (candidate !== unavailable && await canListen(candidate)) return candidate;
  }
  if (quitting) return null;
  const zh = app.getLocale().toLowerCase().startsWith('zh');
  throw new Error(zh ? '8093–8193 范围内没有空闲端口。' : 'No free ports in the range 8093–8193.');
}

async function showFallbackNotice(userData, settingsPath) {
  const noticePath = path.join(userData, '.fallback-notice-shown');
  if (existsSync(noticePath)) return;

  await dialog.showMessageBox({
    type: 'info',
    title: 'Inkfall',
    message: '找不到配置的仓库后端，正在使用安装包自带的后端。',
    detail: '备用后端使用独立的数据目录，首次使用时从空库开始。\n' +
      '若要共享浏览器版的记录和设置，请编辑 ' + settingsPath + '，' +
      '将 serverDir 指向包含 index.mjs 的仓库 server 目录，然后重启桌面版。',
    buttons: ['确定'],
    noLink: true
  });
  writeFileSync(noticePath, '');
}

function openExternalHttp(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      void shell.openExternal(parsed.href).catch(() => {});
    }
  } catch {
    // 无效地址与其他协议均不打开。
  }
}

function guardNavigation(event, url) {
  try {
    if (new URL(url).origin === origin) return;
  } catch {
    // 无效地址也需要阻止。
  }

  event.preventDefault();
  openExternalHttp(url);
}

function focusWindow() {
  if (!mainWindow || mainWindow.isDestroyed() || quitting) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function prepareLogging() {
  mkdirSync(path.dirname(logPath), { recursive: true });

  // 同步打开文件，以便在启动后端前发现日志路径不可写。
  const fd = openSync(logPath, 'a');
  logStream = createWriteStream(logPath, { fd, autoClose: true });
  logStream.on('error', (error) => {
    console.error('后端日志写入失败：', error.message);
  });
}

function writeLog(source, line) {
  if (!logStream || logClosing || logStream.destroyed) return;
  logStream.write(`${new Date().toISOString()} [${source}] ${line}\n`);
}

function pipeLog(input, source) {
  const lines = createInterface({ input, crlfDelay: Infinity });
  lines.on('line', (line) => {
    writeLog(source, line);
    if (source === 'stdout' && line.startsWith('model-workbench server ' + origin + ' ')) {
      backendListening = true;
    }
    if (source === 'stderr' && line.includes('EADDRINUSE')) {
      backendPortFailure = PORT_IN_USE;
    }
    if (source === 'stderr' && line === PORT_RESERVED) {
      backendPortFailure = PORT_RESERVED;
    }
  });
  input.on('error', (error) => writeLog(source, error.message));
}

function recordBackendStopped(error) {
  if (backendExited) return;

  backendExited = true;
  backendFailure = error;
  writeLog('desktop', error.message);
  resolveBackendStopped(error);

  if (phase === 'running' && !quitting) {
    phase = 'failed';

    void (async () => {
      try {
        await dialog.showMessageBox({
          type: 'error',
          title: 'Inkfall',
          message: `后端意外退出，日志：${logPath}`,
          buttons: ['退出'],
          defaultId: 0,
          noLink: true
        });
      } finally {
        app.quit();
      }
    })().catch(() => {});
  }
}

function raceBackendStopped(operation) {
  return Promise.race([
    operation,
    backendStopped.then((error) => {
      throw error;
    })
  ]);
}

async function waitForBackend() {
  const deadline = performance.now() + 20_000;
  let nextProbeAt = performance.now();

  while (!quitting) {
    if (backendExited) throw backendFailure;

    const remaining = deadline - performance.now();
    if (remaining <= 0) break;

    const waitMs = Math.min(
      Math.max(0, nextProbeAt - performance.now()),
      remaining
    );

    if (waitMs > 0) {
      await raceBackendStopped(delay(waitMs));
    }

    if (quitting) return;
    if (backendExited) throw backendFailure;

    const requestBudget = deadline - performance.now();
    if (requestBudget <= 0) break;

    // 探测不重叠；慢请求结束后再继续，整个阶段最多 20 秒。
    nextProbeAt = performance.now() + 500;
    if (!backendListening) continue;
    const state = await raceBackendStopped(
      probeBackend(Math.min(1500, Math.max(1, requestBudget)))
    );

    if (backendExited) throw backendFailure;
    if (state === 'workbench') return;
  }

  if (!quitting) {
    throw new Error('等待后端就绪超过 20 秒');
  }
}

async function startBackend(userData, settingsPath, configuredServerDir, port, fromDesktopFile) {
  let serverDir = path.join(repositoryRoot, 'server');
  let webDir = path.join(repositoryRoot, 'web', 'dist');
  let useBundledServer = false;
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };

  if (app.isPackaged) {
    const bundledWebDir = path.join(process.resourcesPath, 'web');
    useBundledServer = !configuredServerDir || !isFile(path.join(configuredServerDir, 'index.mjs'));
    if (useBundledServer) {
      serverDir = path.join(process.resourcesPath, 'server');
      webDir = bundledWebDir;
      env.WORKBENCH_DATA_DIR = path.join(userData, 'data');
      env.WORKBENCH_LOG_DIR = path.join(userData, 'logs');
    } else {
      serverDir = configuredServerDir;
      const repoWebDir = path.resolve(serverDir, '..', 'web', 'dist');
      webDir = isFile(path.join(repoWebDir, 'index.html')) ? repoWebDir : bundledWebDir;
      delete env.WORKBENCH_DATA_DIR;
    }
  }
  if (MAC && app.isPackaged) env.PATH = await loginPath(env.PATH);
  if (quitting) return;
  env.WORKBENCH_PORT = String(port);
  env.WORKBENCH_PORT_SOURCE = fromDesktopFile ? 'desktop.json' : 'desktop-default';
  env.WORKBENCH_WEB_DIR = webDir;

  if (!logStream) prepareLogging();
  backendExited = false;
  backendFailure = null;
  backendListening = false;
  backendPortFailure = null;
  backendStopped = new Promise((resolve) => { resolveBackendStopped = resolve; });

  backend = spawn(process.execPath, [path.join(serverDir, 'index.mjs')], {
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc']
  });
  ownBackend = true;

  pipeLog(backend.stdout, 'stdout');
  pipeLog(backend.stderr, 'stderr');

  backend.once('error', (error) => {
    recordBackendStopped(error);
  });

  backend.once('close', (code, signal) => {
    recordBackendStopped(
      new Error(backendPortFailure ?? `后端进程退出：code=${code}, signal=${signal}`)
    );
  });

  await waitForBackend();
  // 没填 serverDir 就是正常用法，不提示；填了却找不到才说一声
  if (useBundledServer && configuredServerDir && !quitting) {
    await showFallbackNotice(userData, settingsPath);
  }
  if (backendExited) throw backendFailure;
}

async function ensureBackend() {
  const userData = app.getPath('userData');
  const settingsPath = path.join(userData, 'desktop.json');
  const settings = loadDesktopSettings(settingsPath);
  const configuredServerDir = typeof settings?.serverDir === 'string' && path.isAbsolute(settings.serverDir)
    ? settings.serverDir : null;
  let fromDesktopFile = Number.isInteger(settings?.port) && settings.port >= 1024 && settings.port <= 65535;
  let port = fromDesktopFile ? settings.port : DEFAULT_PORT;
  let choosing = false;
  let unavailable;
  while (!quitting) {
    origin = `http://${HOST}:${port}`;
    const state = await probeBackend();
    if (quitting) return;
    let reason = PORT_IN_USE;
    if (state === 'workbench' && !choosing) return;
    if (state === 'free') {
      try {
        await startBackend(userData, settingsPath, configuredServerDir, port, fromDesktopFile);
        if (choosing && !quitting) saveDesktopPort(settingsPath, port);
        return;
      } catch (error) {
        if (![PORT_IN_USE, PORT_RESERVED].includes(error.message) || quitting) throw error;
        reason = error.message;
      }
    }
    if (!choosing && !await offerPortChange(port, reason)) {
      app.quit();
      return;
    }
    if (!choosing && reason === PORT_RESERVED) unavailable = port;
    port = await findFreePort(choosing ? port + 1 : DEFAULT_PORT, unavailable);
    if (port === null) return;
    choosing = true;
    fromDesktopFile = true;
  }
}

async function createWindow() {
  const window = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    title: 'Inkfall',
    backgroundColor: '#1b1b1c',
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    // Mac 的红黄绿按钮在左上角，由系统画，颜色不用管
    titleBarOverlay: MAC ? { height: TITLE_BAR_HEIGHT } : TITLE_BAR.dark,
    ...(MAC ? { trafficLightPosition: { x: 13, y: 10 } } : {}),
    // 打包后任务栏用 exe 自带的图标；直接跑源码时用 build/icon.ico
    icon: existsSync(appIconPath) ? appIconPath : undefined,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(desktopDir, 'preload.cjs')
    }
  });

  mainWindow = window;

  window.once('ready-to-show', () => {
    if (!quitting && !window.isDestroyed()) {
      window.show();
      window.focus();
    }
  });

  window.once('closed', () => {
    if (mainWindow === window) mainWindow = null;
  });

  window.webContents.setWindowOpenHandler(({ url }) => {
    openExternalHttp(url);
    return { action: 'deny' };
  });

  window.webContents.on('will-navigate', guardNavigation);
  window.webContents.on('will-redirect', guardNavigation);

  await window.loadURL(`${origin}/`).catch((error) => {
    // 还没加载完页面就自己刷新了（按了刷新、换了语言）：新的一次会接着加载，不算失败
    if (error.code !== 'ERR_ABORTED') throw error;
  });
}

async function waitForBackendExit(timeoutMs) {
  if (backendExited) return;

  let timer;
  try {
    await Promise.race([
      backendStopped,
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function stopOwnedBackend() {
  if (!ownBackend || !backend || backendExited || !backend.pid) return;

  // Windows 的 child.kill() 不执行后端信号处理，必须先请求停模型。
  try {
    const response = backendListening && await request('/api/status', { timeoutMs: 1500 });
    if (response && response.statusCode === 200 && !backendExited) {
      const status = JSON.parse(response.body);
      if (status?.llama?.ownedByUs === true) {
        await request('/api/llama/stop', {
          method: 'POST',
          timeoutMs: 15_000
        });
        // 包括 409 在内的 HTTP 错误均不阻止后续退出。
      }
    }
  } catch (error) {
    writeLog('desktop', `停止模型未完成：${error.message}`);
  }

  if (!backend || backendExited || !backend.pid) return;
  const pid = backend.pid;

  if (WINDOWS && backend.connected) {
    // 先让后端自己收尾：停掉正在跑的命令，登记改过的文件，下次打开还能撤销
    try {
      let closing = false;
      backend.once('message', (message) => { closing = message === 'closing'; });
      backend.send('shutdown', () => {});
      await waitForBackendExit(2000);
      if (closing && !backendExited) await waitForBackendExit(20_000);
    } catch { /* 通道断了就直接结束 */ }
    if (backendExited) return;
  }

  if (WINDOWS) {
    // 后端没反应：趁它还在，连同它启动的程序一起结束。先结束它自己的话，就找不到它的子进程了
    await new Promise((resolve) => {
      execFile(
        'taskkill',
        ['/PID', String(pid), '/T', '/F'],
        { windowsHide: true, timeout: 5000 },
        (error) => {
          if (error) {
            writeLog('desktop', `taskkill 未完成：${error.message}`);
          }
          resolve();
        }
      );
    });
    await waitForBackendExit(3000);
    if (backendExited) return;
  }

  try {
    backend.kill();
  } catch (error) {
    writeLog('desktop', `结束后端失败：${error.message}`);
  }
  // 别的系统上后端收到信号后还要收尾
  await waitForBackendExit(WINDOWS ? 3000 : 20_000);
  if (!backendExited) backend.kill('SIGKILL');
}

async function finishLogging() {
  logClosing = true;
  if (!logStream || logStream.destroyed || logStream.writableFinished) return;

  await new Promise((resolve) => {
    logStream.once('error', resolve);
    logStream.end(resolve);
  });
}

async function cleanup() {
  try {
    await stopOwnedBackend();
  } finally {
    await finishLogging();
  }
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', focusWindow);

  // 所有平台均采用关窗口退出，不保留后台应用或托盘。
  app.on('window-all-closed', () => app.quit());

  app.on('before-quit', (event) => {
    if (cleanupFinished) return;

    event.preventDefault();
    if (quitting) return;

    quitting = true;
    phase = 'quitting';
    writeLog('desktop', '开始退出');

    void cleanup()
      .catch((error) => {
        console.error('退出清理失败：', error.message);
      })
      .finally(() => {
        cleanupFinished = true;
        app.quit();
      });
  });

  // 页面换深浅色时，右上角按钮跟着换色；只认主窗口自己发来的
  ipcMain.on('titlebar-theme', (event, theme) => {
    if (MAC) return; // Mac 上没有这个接口
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return;
    mainWindow.setTitleBarOverlay(TITLE_BAR[theme] ?? TITLE_BAR.dark);
  });

  void app.whenReady().then(async () => {
    if (quitting) return;

    logPath = path.join(app.getPath('userData'), 'logs', 'backend.log');

    session.defaultSession.setPermissionRequestHandler((wc, perm, cb) => {
      cb(perm === 'clipboard-sanitized-write');
    });

    session.defaultSession.setPermissionCheckHandler((wc, perm) => {
      return perm === 'clipboard-sanitized-write';
    });

    try {
      await ensureBackend();
    } catch (error) {
      if (!quitting) {
        writeLog('desktop', `启动失败：${error.message}`);
        dialog.showErrorBox(
          'Inkfall启动失败',
          `${error.message}\n日志：${logPath}`
        );
        app.quit();
      }
      return;
    }

    if (quitting) return;
    phase = 'running';

    try {
      await createWindow();
    } catch (error) {
      if (!quitting && phase === 'running') {
        writeLog('desktop', `界面加载失败：${error.message}`);
        dialog.showErrorBox(
          'Inkfall启动失败',
          `界面加载失败：${error.message}\n日志：${logPath}`
        );
        app.quit();
      }
    }
  }).catch((error) => {
    if (!quitting) {
      dialog.showErrorBox('Inkfall启动失败', String(error.message ?? error));
      app.quit();
    }
  });
}
