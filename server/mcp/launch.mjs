// 本机 MCP 服务的启动命令（设计 10「启动命令」）：把用户写的命令变成"可执行文件 + 参数数组"，不经 shell。
//
// 研究 04 实测：Windows 上 Node 不带 shell 起不了 npx.cmd（EINVAL）。带 shell 又要把参数拼成字符串，
// 有命令注入风险。所以：
//   npx / npm → 用跑工作台的这个 node 直接执行 npm 自带的 npx-cli.js / npm-cli.js
//   node      → process.execPath
//   .exe      → 直接起
//   .cmd/.bat → 经 cmd.exe /d /s /c，每个参数按 cmd 的规则转义（确认页上标警告）

import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { delimiter, dirname, extname, isAbsolute, join } from 'node:path';

// 子进程只拿到这些系统变量 + 服务自己配的；不把工作台的整个环境（可能有中转站密钥）传过去
const WINDOWS_ENV = [
  'PATH', 'PATHEXT', 'SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'TEMP', 'TMP',
  'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'ProgramData',
  'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'CommonProgramFiles', 'CommonProgramFiles(x86)',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS', 'USERNAME', 'USERDOMAIN', 'COMPUTERNAME'
];
const POSIX_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR'];

export class LaunchError extends Error {
  constructor(message) {
    super(message);
    this.name = 'LaunchError';
  }
}

/** 系统必需的变量 + 服务自己的变量（后者优先）。Windows 上变量名不分大小写。 */
export function buildEnv(own = {}, base = process.env, platform = process.platform) {
  const wanted = platform === 'win32' ? WINDOWS_ENV : POSIX_ENV;
  const env = {};
  const lowerBase = new Map(Object.keys(base).map((key) => [key.toLowerCase(), key]));
  for (const name of wanted) {
    const key = platform === 'win32' ? lowerBase.get(name.toLowerCase()) : name;
    if (key !== undefined && base[key] !== undefined) env[name] = base[key];
  }
  for (const [key, value] of Object.entries(own)) {
    if (typeof value !== 'string') continue;
    if (platform === 'win32') {
      for (const existing of Object.keys(env)) {
        if (existing.toLowerCase() === key.toLowerCase()) delete env[existing];
      }
    }
    env[key] = value;
  }
  return env;
}

function envValue(env, name, platform) {
  if (platform !== 'win32') return env[name];
  const key = Object.keys(env).find((item) => item.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
}

/** Linux / macOS：PATH 里同名但没有执行权限的文件要跳过。 */
function runnable(path) {
  if (process.platform === 'win32') return existsSync(path);
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** 在 PATH 里找命令；Windows 上按 PATHEXT 补扩展名。找不到返回 null。 */
export function findOnPath(command, env, platform = process.platform, exists = runnable) {
  const hasDir = command.includes('/') || (platform === 'win32' && command.includes('\\'));
  const exts = platform === 'win32'
    ? (envValue(env, 'PATHEXT', platform) ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : [''];
  const candidates = (base) => {
    if (platform !== 'win32' || extname(base) !== '') return [base];
    return exts.map((ext) => base + ext.toLowerCase());
  };
  if (hasDir || isAbsolute(command)) {
    return candidates(command).find((item) => exists(item)) ?? null;
  }
  const dirs = (envValue(env, 'PATH', platform) ?? '').split(platform === 'win32' ? ';' : delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const item of candidates(join(dir, command))) {
      if (exists(item)) return item;
    }
  }
  return null;
}

// cmd.exe 的转义（思路同 cross-spawn）：参数先按 C 运行库规则加引号，再给 cmd 的特殊字符加 ^
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

function escapeCmdCommand(file) {
  return file.replace(CMD_META, '^$1');
}

export function escapeCmdArgument(arg, doubleEscape = false) {
  let text = String(arg);
  // 引号前面的反斜杠加倍，引号本身转义
  text = text.replace(/(\\*)"/g, '$1$1\\"');
  // 末尾的反斜杠加倍（后面要接一个收尾引号）
  text = text.replace(/(\\*)$/, '$1$1');
  text = `"${text}"`;
  text = text.replace(CMD_META, '^$1');
  // node_modules\.bin 里的 .cmd 小壳会再让 cmd 解析一遍参数
  if (doubleEscape) text = text.replace(CMD_META, '^$1');
  return text;
}

/** 包名没写版本号时给提醒（"锁定服务器版本"，研究 04 第 1 节）。 */
function versionWarning(name, args) {
  const lower = name.toLowerCase();
  const runner = ['npx', 'npm', 'uvx', 'pnpx', 'bunx'].find((item) => lower === item || lower === `${item}.cmd` || lower === `${item}.exe`);
  if (!runner) return null;
  const list = runner === 'npm' ? (args[0] === 'exec' ? args.slice(1) : []) : args;
  const pkg = list.find((item) => !item.startsWith('-'));
  if (!pkg) return null;
  const pinned = runner === 'uvx'
    ? /[=@]=?\d/.test(pkg)
    : /^(@[^/]+\/)?[^@]+@\d/.test(pkg);
  return pinned ? null : `包「${pkg}」没写版本号：服务更新后会自动用上新版本，可能和你看过的不一样（建议写成 名字@版本）`;
}

/**
 * 解析启动命令。返回 { file, args, windowsVerbatimArguments, display, warnings }。
 * options：platform / execPath / env / exists 可替换，方便测试。
 */
export function resolveLaunch(command, args = [], options = {}) {
  const platform = options.platform ?? process.platform;
  const execPath = options.execPath ?? process.execPath;
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;
  if (typeof command !== 'string' || command.trim() === '') throw new LaunchError('没有填启动命令');
  if (!Array.isArray(args) || args.some((item) => typeof item !== 'string')) {
    throw new LaunchError('参数必须是字符串数组');
  }
  const name = command.trim();
  const warnings = [];
  const pinWarning = versionWarning(name.split(/[\\/]/).at(-1), args);
  if (pinWarning) warnings.push(pinWarning);
  const display = [name, ...args].map((item) => (/[\s"]/.test(item) ? JSON.stringify(item) : item)).join(' ');
  const base = name.split(/[\\/]/).at(-1).toLowerCase().replace(/\.(cmd|exe)$/, '');

  if (base === 'node' && !name.includes('/') && !name.includes('\\')) {
    return { file: execPath, args: [...args], windowsVerbatimArguments: false, display, warnings };
  }
  if ((base === 'npx' || base === 'npm') && !name.includes('/') && !name.includes('\\')) {
    // Windows 安装包和 node.exe 放在一起；Linux / macOS 在 ../lib 下面
    const cli = [join(dirname(execPath), 'node_modules'), ...(platform === 'win32' ? [] : [join(dirname(execPath), '..', 'lib', 'node_modules')])]
      .map((dir) => join(dir, 'npm', 'bin', `${base}-cli.js`)).find((path) => exists(path));
    if (cli) {
      return { file: execPath, args: [cli, ...args], windowsVerbatimArguments: false, display, warnings };
    }
    // 找不到 npm 自带的脚本（node 不是官方安装包装的）：退回 PATH 里的那个
  }

  const found = findOnPath(name, env, platform, options.exists);
  if (!found) throw new LaunchError(`找不到命令「${name}」（不在 PATH 里，也不是存在的文件）`);
  const ext = extname(found).toLowerCase();
  if (platform === 'win32' && (ext === '.cmd' || ext === '.bat')) {
    warnings.push(`「${found}」是批处理文件，要经过 cmd.exe 启动（参数已逐个转义）`);
    const doubleEscape = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i.test(found);
    const line = [escapeCmdCommand(found), ...args.map((item) => escapeCmdArgument(item, doubleEscape))].join(' ');
    const comspec = envValue(env, 'ComSpec', platform) ?? 'cmd.exe';
    return {
      file: comspec,
      args: ['/d', '/s', '/c', `"${line}"`],
      windowsVerbatimArguments: true,
      display,
      warnings
    };
  }
  return { file: found, args: [...args], windowsVerbatimArguments: false, display, warnings };
}
