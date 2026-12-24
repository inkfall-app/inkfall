// 信任模式的危险命令识别（设计 15 乙）。只看程序名和参数原文，认不出变量、别名、拼接、
// 先写脚本再运行、编码后的命令等变形写法。真正的兜底是审批、读外部资料后先问一次和撤销。

import { win32 } from 'node:path';
import { classifyPosixCommand } from './exec-danger-posix.mjs';

const { basename, isAbsolute, relative, resolve } = win32; // 这个文件只管 Windows；在别的系统上测也按 Windows 路径算

// 直接拒绝：动系统、动磁盘、动账户和权限。
const BLOCK = [
  [/\bformat(?:\.com)?\s+[a-z]:/, '格式化磁盘'],
  [/\b(?:format-volume|clear-disk|initialize-disk|diskpart|bcdedit|bcdboot)\b/, '磁盘分区或启动配置'],
  [/\breg(?:\.exe)?\s+(?:add|delete|import|restore|load|unload|copy)\b[^\n]*\b(?:hklm|hkey_local_machine)\b/, '改写系统注册表（HKLM）'],
  [/\b(?:set-itemproperty|new-itemproperty|remove-itemproperty|new-item|remove-item|set-item|rename-itemproperty)\b[^\n]*\b(?:hklm|hkey_local_machine):/, '改写系统注册表（HKLM）'],
  [/\bset-executionpolicy\b/, '修改 PowerShell 执行策略'],
  [/\bschtasks(?:\.exe)?\s+\/(?:create|change|delete)\b|\b(?:register|unregister|set)-scheduledtask\b/, '创建或修改计划任务'],
  [/\bsc(?:\.exe)?\s+(?:create|config|delete|failure)\b|\b(?:new|set|remove)-service\b/, '创建或修改系统服务'],
  [/\bnet(?:\.exe)?\s+(?:user|localgroup)\b|\b(?:new|set|remove)-localuser\b|\b(?:add|remove)-localgroupmember\b/, '修改系统账户'],
  [/\bvssadmin(?:\.exe)?\s+(?:delete|resize)\b|\bwmic\b[^\n]*\bshadowcopy\b[^\n]*\bdelete\b|\bwbadmin\b[^\n]*\bdelete\b/, '删除系统备份或卷影副本'],
  [/\bcipher(?:\.exe)?\s+\/w\b/, '擦除磁盘空闲空间'],
  [/\bshutdown(?:\.exe)?\b|\b(?:restart|stop)-computer\b/, '关机或重启'],
  [/\b(?:takeown|icacls|cacls)(?:\.exe)?\b|\bset-acl\b/, '修改文件所有权或权限'],
  [/\b(?:disable-computerrestore|bcdedit)\b/, '关闭系统还原']
];

// 必须逐次确认，会话授权不放行。
const ASK = [
  [/\b(?:iwr|irm|invoke-webrequest|invoke-restmethod|curl(?:\.exe)?|wget)\b[^\n]*\|\s*(?:iex|invoke-expression|sh|bash|cmd|powershell|pwsh|python[0-9.]*)\b/, '下载后直接执行'],
  [/\b(?:invoke-expression|iex)\b/, '执行拼出来的命令文本（Invoke-Expression）'],
  [/(?:^|\s)-e(?:nc|ncodedcommand)?\s+[a-z0-9+/=]{16,}/, '执行编码后的命令'],
  [/\bcertutil(?:\.exe)?\b[^\n]*-urlcache\b|\bbitsadmin\b|\bstart-bitstransfer\b/, '用系统工具下载文件'],
  [/\bnpm(?:\.cmd)?\s+(?:i|install|add|update|uninstall|remove)\b[^\n]*(?:\s-g\b|--global\b)|\b(?:winget|choco|scoop)(?:\.exe|\.cmd)?\b/, '全局安装或卸载软件'],
  [/\bgit(?:\.exe)?\b[^\n]*\bpush\b/, 'git push（会把提交发到远程仓库）'],
  [/\b(?:taskkill|stop-process|kill|pkill)\b/, '结束进程（可能结束工作台本身）'],
  [/\b(?:setx|\[environment\]::setenvironmentvariable)\b/, '修改永久环境变量'],
  [/\b(?:start-process)\b[^\n]*-verb\s+runas\b|\brunas(?:\.exe)?\b/, '请求管理员权限']
];

const RECURSIVE_DELETE = [
  /\b(?:rd|rmdir)\b[^\n]*\/s\b/,
  /\b(?:del|erase)\b[^\n]*\/s\b/,
  /\b(?:remove-item|ri|rm|del|erase|rmdir|rd)\b[^\n]*\s-r(?:ecurse|e|ec|ecu|ecur|ecurs)?\b/,
  /\brm(?:\.exe)?\s+-[a-z]*r[a-z]*\b/,
  /\bshutil\.rmtree\b/
];

const ABSOLUTE = /(?:^|[\s"'=(,])((?:[a-z]:[\\/]|\\\\)[^\s"'|;,)]*)/gi;

function inside(root, path) {
  const rel = relative(root.toLowerCase(), resolve(path).toLowerCase());
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function absolutePaths(text) {
  return [...text.matchAll(ABSOLUTE)].map((match) => match[1].replace(/[\\/]+$/, (tail) => tail.slice(0, 1)));
}

const PIP = /\bpip[0-9.]*(?:\.exe)?\s+install\b|\bpython[0-9.]*(?:\.exe)?\b[^\n]*-m\s+pip\s+install\b/;
// 壳里的 pip 调用：捕获解释器前面的目录，例如 & '.\.venv\Scripts\python.exe' -m pip install。
const SHELL_PIP = /(?:^|[\s"'&(;|])((?:[^\s"'&;|()]*[\\/])?)(?:python[0-9.]*(?:\.exe)?["']?\s+(?:-[a-z]+\s+)*-m\s+pip|pip[0-9.]*(?:\.exe)?["']?)\s+install\b/g;
const SHELL = /^(?:powershell|pwsh|cmd)(?:\.exe)?$/;

/** pip 装包时，解释器是否可能不在工作区里（全局 Python）。 */
function pipOutsideVenv(program, file, args, workspace, text) {
  if (!SHELL.test(program)) return PIP.test(text) && !inside(workspace, file);
  const line = args.join(' ').toLowerCase();
  let seen = 0;
  for (const match of line.matchAll(SHELL_PIP)) {
    seen += 1;
    const dir = match[1];
    if (!dir) return true;
    if (win32.isAbsolute(dir) ? !inside(workspace, dir) : dir.split(/[\\/]/).includes('..')) return true;
  }
  // 认出了 pip install 却没认出解释器路径（写法变形）时，按全局处理。
  return seen === 0 && PIP.test(line);
}

const isDriveRoot =(path) => /^[a-z]:[\\/]?$/i.test(path) || /^\\\\[^\\]+\\[^\\]+\\?$/.test(path) || win32.parse(path).root === path;

/**
 * 判断一条本机命令。file 是解析后的完整程序路径。
 * 返回 { block: 原因 } 直接拒绝，{ ask: [原因...] } 必须逐次确认，或 {}。
 */
export function classifyNativeCommand(file, args, workspace, platform = process.platform) {
  if (platform !== 'win32') return classifyPosixCommand(file, args, workspace);
  const program = basename(file).toLowerCase();
  const text = [program, ...args].join(' ').toLowerCase();
  for (const [pattern, reason] of BLOCK) if (pattern.test(text)) return { block: reason };

  const paths = absolutePaths([...args].join(' '));
  const outside = paths.filter((path) => !inside(workspace, path));
  const recursive = RECURSIVE_DELETE.some((pattern) => pattern.test(text));
  if (recursive && (paths.some(isDriveRoot) || outside.length || /(?:^|\s)[\\/](?:\s|$)|\s~[\\/]?(?:\s|$)|\$env:|%[a-z_]+%/i.test(text))) {
    return { block: '递归删除磁盘根目录、工作区以外或用变量拼出的路径' };
  }

  const ask = [];
  if (recursive) ask.push('递归删除');
  for (const [pattern, reason] of ASK) if (pattern.test(text) && !ask.includes(reason)) ask.push(reason);
  if (pipOutsideVenv(program, file, args, workspace, text)) ask.push('pip 可能装到全局 Python（不在工作区的虚拟环境里）');
  if (outside.length) ask.push(`参数里有工作区以外的路径：${outside.slice(0, 3).join('、')}`);
  // 工作区自己放在临时目录时，工作区里的程序（比如 .venv 里的 python）不算。
  if (!(workspace && inside(workspace, file)) && (/[\\/](?:temp|tmp|downloads)[\\/]/i.test(file) || /\\appdata\\local\\temp\\/i.test(file))) {
    ask.push('运行临时目录或下载目录里的程序');
  }
  return ask.length ? { ask } : {};
}

// 改了之后不经用户再点头就可能被执行的文件：装依赖、跑测试、推送、双击时顺带运行。
const RUNS_BY_ITSELF = /(?:^|\/)(?:package\.json|\.npmrc|\.pnpmfile\.cjs|makefile|setup\.py|setup\.cfg|pyproject\.toml|conftest\.py|\.pre-commit-config\.yaml|\.gitattributes)$|(?:^|\/)(?:\.github|\.gitlab|\.husky|\.circleci)(?:\/|$)|\.(?:ps1|psm1|bat|cmd|sh|vbs|lnk|reg|pth)$|(?:^|\/)\.gitlab-ci\.yml$/i;

/** 读过外部资料后，这类文件不能靠「这一轮都允许」放行。path 是工作区里的相对路径。 */
export function runsByItself(path) {
  return RUNS_BY_ITSELF.test(String(path).replaceAll('\\', '/'));
}
