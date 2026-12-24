// macOS 从访达或程序坞打开的程序只有 /usr/bin:/bin 这几个目录，找不到 Homebrew、nvm 装的 node、python、git。
// 按用户终端里的 PATH 补上；读不到就补几个常见目录。
import { execFile } from 'node:child_process';
import { userInfo } from 'node:os';

const COMMON = ['/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin'];
const MARK = '__INKFALL_PATH__';

/** 从 shell 输出里取 PATH；配置文件可能还打印了别的内容，所以只认两个标记中间的。 */
export function parseLoginPath(output) {
  const value = String(output).split(MARK)[1];
  // 只留绝对路径：外壳配置写错时混进来的文字不要
  return value ? value.split(':').filter((dir) => dir.startsWith('/') && !/[\r\n\0]/.test(dir)) : [];
}

export function mergePath(...lists) {
  return [...new Set(lists.flat().filter(Boolean))].join(':');
}

function shellPath(shell, timeout) {
  return new Promise((resolve) => {
    // printenv 不管哪种 shell（zsh、bash、fish）写法都一样
    const child = execFile(shell, ['-ilc', `printf ${MARK}; /usr/bin/printenv PATH | /usr/bin/tr -d '\\n'; printf ${MARK}`],
      { encoding: 'utf8', timeout, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 },
      // 配置文件里某一步报错时退出码不是 0，PATH 仍可能打印出来了
      (_error, stdout) => resolve(parseLoginPath(stdout ?? '')));
    child.stdin?.end();
  });
}

export async function loginPath(current = process.env.PATH ?? '', { shell, timeout = 4000 } = {}) {
  let program = shell ?? process.env.SHELL;
  if (!program) {
    try { program = userInfo().shell; } catch { /* 查不到就用系统默认 */ }
  }
  const found = await shellPath(program || '/bin/zsh', timeout).catch(() => []);
  return mergePath(found, current.split(':'), COMMON);
}
