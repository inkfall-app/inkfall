// Linux / macOS：结束一个进程和它的全部后代。Windows 用 taskkill /T，不走这里。
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';

function exists(pid) {
  if (process.platform === 'linux') return existsSync(`/proc/${pid}`);
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) { return error.code === 'EPERM'; /* 别的用户的进程 */ }
}

/** 按父子关系找后代。自己另开会话或进程组的后代只能这样找，而且要趁中间的父进程还活着。 */
function descendants(pid) {
  const children = new Map();
  try {
    const list = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] });
    for (const line of list.split('\n')) {
      const [id, parent] = line.trim().split(/\s+/).map(Number);
      if (id > 1) children.set(parent, [...(children.get(parent) ?? []), id]);
    }
  } catch {
    return []; // 没有 ps：只能靠进程组
  }
  const found = [];
  for (const queue = [pid]; queue.length;) {
    for (const id of children.get(queue.pop()) ?? []) {
      found.push(id);
      queue.push(id);
    }
  }
  return found;
}

/**
 * 环境变量里带着这条标记的进程。中间的父进程退出、又自成会话的后代，只能靠它找到。
 * macOS 用 ps -E 看环境变量；系统自带的程序（/bin/sleep 之类）系统不给看，会漏掉。
 */
function marked(marker) {
  if (process.platform === 'darwin') {
    try {
      const list = execFileSync('ps', ['-A', '-E', '-ww', '-o', 'pid=,command='], { encoding: 'utf8', timeout: 2000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
      return list.split('\n').filter((line) => line.split(' ').includes(marker)).map((line) => Number.parseInt(line, 10)).filter((pid) => pid > 1);
    } catch { return []; }
  }
  if (process.platform !== 'linux') return [];
  let names;
  try { names = readdirSync('/proc'); } catch { return []; }
  return names.filter((name) => {
    if (!/^\d+$/.test(name)) return false;
    try {
      return readFileSync(`/proc/${name}/environ`, 'latin1').split('\0').includes(marker);
    } catch { return false; /* 已退出，或是别的用户的进程 */ }
  }).map(Number);
}

/**
 * 全程同步：工作台退出时来不及等异步步骤。返回有没有结束到进程。
 * group：pid 是进程组组长（启动时用了 detached）。组长先退出后，组里剩下的进程照样能结束。
 * exited：pid 已经退出，编号可能被重用，不再单独发给它。
 * marker：启动时放进环境变量的「名字=值」，用来找走散的后代。
 */
export function killProcessTree(pid, { group = false, exited = false, marker = null } = {}) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  // 组长已退出、编号却又有了进程：编号被别的程序重用了，那个组不是我们的
  const reused = exited && exists(pid);
  const targets = [...(group && !reused ? [-pid] : []), ...(exited ? [] : [pid, ...descendants(pid)])];
  if (marker) targets.push(...marked(marker).filter((id) => id !== process.pid && !targets.includes(id)));
  let killed = false;
  for (const target of targets) {
    try {
      process.kill(target, 'SIGKILL');
      killed = true;
    } catch { /* 已退出 */ }
  }
  return killed;
}
