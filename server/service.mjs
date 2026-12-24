// 服务器用法：把后端装成 systemd 用户服务，没有桌面也能跑，开机自动启动。只支持 Linux。
//   源码：  node server/service.mjs install [--port 8093]
//   安装版：ELECTRON_RUN_AS_NODE=1 /opt/Inkfall/inkfall /opt/Inkfall/resources/server/service.mjs install
// 其它命令：uninstall（只去掉服务，数据不动）、status。
// 用当前用户的身份跑，不用 root：模型会在里面执行命令。后端仍只监听 127.0.0.1，远程用 SSH 隧道访问。
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, hostname, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const UNIT = 'inkfall.service';
const DEFAULT_PORT = 8093;
const serverDir = dirname(fileURLToPath(import.meta.url));

/** systemd 单元文件里的一个参数：% 是占位符，要写成 %%；引号和反斜杠要转义；ExecStart 里 $ 还要写成 $$ */
export function unitQuote(value, { exec = false } = {}) {
  if (/[\p{Cc}]/u.test(value)) throw new Error('路径里有换行等控制字符，写不进服务文件');
  const text = value.replace(/[\\"]/g, '\\$&').replaceAll('%', '%%');
  return `"${exec ? text.replaceAll('$', '$$$$') : text}"`;
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!['install', 'uninstall', 'status'].includes(command)) throw new Error('用法：service.mjs install [--port 端口] | uninstall | status');
  if (!rest.length) return { command };
  const port = Number(rest[1]);
  if (command !== 'install' || rest.length !== 2 || rest[0] !== '--port') throw new Error(`不认识的参数：${rest.join(' ')}`);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('端口要在 1024 到 65535 之间');
  return { command, port };
}

/** 安装版和桌面版共用数据目录，桌面版以后打开时会直接连这个后端；源码运行沿用仓库里的默认位置 */
export function serviceLayout({ execPath, packaged, dir, configHome }) {
  const userData = join(configHome, 'model-workbench-desktop');
  return {
    userData: packaged ? userData : null,
    env: packaged ? {
      ELECTRON_RUN_AS_NODE: '1',
      WORKBENCH_DATA_DIR: join(userData, 'data'),
      WORKBENCH_LOG_DIR: join(userData, 'logs'),
      WORKBENCH_WEB_DIR: join(dirname(dir), 'web')
    } : {},
    command: [execPath, join(dir, 'index.mjs')]
  };
}

export function unitText({ command, env }) {
  return `[Unit]
Description=Inkfall
StartLimitIntervalSec=120
StartLimitBurst=5

[Service]
ExecStart=${command.map((part) => unitQuote(part, { exec: true })).join(' ')}
${Object.entries(env).map(([name, value]) => `Environment=${unitQuote(`${name}=${value}`)}`).join('\n')}
Restart=on-failure
RestartSec=5
KillMode=mixed
TimeoutStopSec=20

[Install]
WantedBy=default.target
`;
}

function run(program, args) {
  const result = spawnSync(program, args, { encoding: 'utf8', env: {
    ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid()}`
  } });
  return { ok: result.status === 0, text: `${result.stdout ?? ''}${result.stderr ?? ''}${result.error?.message ?? ''}`.trim() };
}

function systemctl(...args) {
  const result = run('systemctl', ['--user', ...args]);
  if (!result.ok) throw new Error(`systemctl --user ${args.join(' ')} 没成功：${result.text}`);
}

const portFree = (port) => new Promise((resolve) => {
  const probe = createServer();
  probe.once('error', () => resolve(false));
  probe.listen({ port, host: '127.0.0.1', exclusive: true }, () => probe.close(() => resolve(true)));
});

async function waitReady(port) {
  for (let i = 0; i < 40; i += 1) {
    const ready = await fetch(`http://127.0.0.1:${port}/api/profile`).then((res) => res.ok, () => false);
    if (ready) return true;
    await new Promise((resolve) => { setTimeout(resolve, 500); });
  }
  return false;
}

function savedPort(userData) {
  try {
    const { port } = JSON.parse(readFileSync(join(userData, 'desktop.json'), 'utf8'));
    return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : null;
  } catch {
    return null;
  }
}

async function install(unitPath, configHome, wantedPort) {
  const layout = serviceLayout({ execPath: process.execPath, packaged: Boolean(process.versions.electron), dir: serverDir, configHome });
  const port = wantedPort ?? (layout.userData && savedPort(layout.userData)) ?? DEFAULT_PORT;
  const webDir = layout.env.WORKBENCH_WEB_DIR ?? join(serverDir, '..', 'web', 'dist');
  if (!existsSync(join(webDir, 'index.html'))) throw new Error(`没有网页文件：${webDir}。源码运行要先构建前端（见 README）`);
  // 重装时先停掉旧的，再看端口；还占着就是别的程序（多半是开着的桌面版），两个后端不能共用一份数据
  if (existsSync(unitPath)) systemctl('stop', UNIT);
  if (!await portFree(port)) throw new Error(`端口 ${port} 被占用。开着 Inkfall 桌面版的话先关掉它；是别的程序就用 --port 换一个`);
  mkdirSync(dirname(unitPath), { recursive: true });
  // PATH 用安装时的：服务自己的 PATH 很短，模型跑命令时会找不到用户装的工具
  writeFileSync(unitPath, unitText({ ...layout, env: { ...layout.env, WORKBENCH_PORT: String(port), PATH: process.env.PATH ?? '/usr/bin:/bin' } }));
  systemctl('daemon-reload');
  run('systemctl', ['--user', 'reset-failed', UNIT]);
  systemctl('enable', '--now', UNIT);
  if (!await waitReady(port)) throw new Error(`服务装好了，但 20 秒内没有响应。看日志：journalctl --user -u ${UNIT} -n 50`);

  const { username } = userInfo();
  const linger = run('loginctl', ['enable-linger', username]);
  console.log(`已启动：http://127.0.0.1:${port}（只有这台机器自己能访问）`);
  console.log(linger.ok ? '开机会自动启动，不用登录。'
    : `还差一步：现在要登录后才会启动。想开机就启动，运行：sudo loginctl enable-linger ${username}`);
  console.log(`
在你自己的电脑上运行下面这条，窗口别关，然后用浏览器打开 http://127.0.0.1:${port}
  ssh -N -L ${port}:127.0.0.1:${port} ${username}@${hostname()}
（@ 后面换成你平时连这台服务器用的地址。）

注意：打开这个地址不用密码，能登录这台服务器的其他用户也能打开，并以你的身份运行命令。多人共用的服务器不要装。`);
}

async function main() {
  if (process.platform !== 'linux') throw new Error('只支持 Linux（用 systemd 的发行版）');
  const { command, port } = parseArgs(process.argv.slice(2));
  if (process.getuid() === 0) throw new Error('不要用 root 或 sudo 运行：模型会在里面执行命令。换成普通用户再装');
  const configHome = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  const unitPath = join(configHome, 'systemd', 'user', UNIT);
  if (command === 'install') return install(unitPath, configHome, port);
  if (command === 'status') {
    console.log(run('systemctl', ['--user', 'status', '--no-pager', UNIT]).text);
    return;
  }
  if (!existsSync(unitPath)) throw new Error('没有装过这个服务');
  systemctl('disable', '--now', UNIT);
  rmSync(unitPath);
  systemctl('daemon-reload');
  console.log(`已停止并去掉开机启动，聊天记录和设置都还在。\n开机免登录的设置没动，别的服务可能也在用；不需要就运行：sudo loginctl disable-linger ${userInfo().username}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
