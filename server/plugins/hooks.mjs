import { spawn } from 'node:child_process';
import { join, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isObject, utf8 } from './manifest.mjs';

const MAX_IO_BYTES = 16 * 1024;
const MAX_RESULT_BYTES = 8 * 1024;
export const HOOK_STAGE_MS = 2000;
export const HOOK_TIMEOUT_MS = 1000;
const WINDOWS = process.platform === 'win32';
const envPreload = fileURLToPath(new URL('./hook-env.cjs', import.meta.url));

export function hookInput(event, text) {
  // Bound the serialized JSON, including escaping overhead, without splitting a code point.
  const empty = JSON.stringify({ protocol: 1, event, text: '' });
  let remaining = MAX_IO_BYTES - Buffer.byteLength(empty);
  let end = 0;
  for (const char of text) {
    remaining -= Buffer.byteLength(JSON.stringify(char)) - 2;
    if (remaining < 0) break;
    end += char.length;
  }
  return JSON.stringify({ protocol: 1, event, text: text.slice(0, end) });
}

function hookEnv(id, dataDirectory, electron) {
  // libuv copies missing required values from the parent on Windows. Empty
  // placeholders prevent that copy, then the host preload removes the keys.
  const env = {};
  if (WINDOWS) {
    for (const name of [
      'HOMEDRIVE', 'HOMEPATH', 'LOGONSERVER', 'PATH', 'SYSTEMDRIVE',
      'USERDOMAIN', 'USERNAME', 'USERPROFILE', 'WINDIR'
    ]) env[name] = '';
  }
  for (const name of ['SystemRoot', 'TEMP', 'TMP']) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  if (electron) env.ELECTRON_RUN_AS_NODE = '1';
  return { ...env, WORKBENCH_PLUGIN_ID: id, WORKBENCH_PLUGIN_DATA: dataDirectory };
}

function killTree(child, startProcess) {
  if (!child.pid) return;
  if (!WINDOWS) {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
    return;
  }
  const root = process.env.SystemRoot;
  if (!root) {
    child.kill('SIGKILL');
    return;
  }
  const file = win32.join(root, 'System32', 'taskkill.exe');
  return new Promise((resolve) => {
    let timer;
    const finish = () => {
      clearTimeout(timer);
      resolve();
    };
    const fallback = () => {
      child.kill('SIGKILL');
      finish();
    };
    try {
      const killer = startProcess(file, ['/PID', String(child.pid), '/T', '/F'], {
        shell: false, windowsHide: true, stdio: 'ignore'
      });
      timer = setTimeout(() => {
        killer.kill('SIGKILL');
        fallback();
      }, 1500);
      killer.once('error', fallback);
      killer.once('exit', (code) => code === 0 ? finish() : fallback());
    } catch {
      fallback();
    }
  });
}

function parseOutput(chunks, size, event) {
  if (size === 0) return { status: 'empty' };
  const field = event === 'beforeMessage' ? 'contextText' : 'annotationText';
  try {
    const output = JSON.parse(utf8(Buffer.concat(chunks, size)));
    if (!isObject(output) || output.protocol !== 1 || Object.keys(output).length !== 2 ||
        typeof output[field] !== 'string' || !output[field].isWellFormed()) return { status: 'invalidOutput' };
    if (Buffer.byteLength(output[field]) > MAX_RESULT_BYTES) return { status: 'outputTooLarge' };
    return output[field] === '' ? { status: 'empty' } : { status: 'ok', text: output[field] };
  } catch {
    return { status: 'invalidOutput' };
  }
}

export function runHook({ id, directory, dataDirectory, hook, input, signal, deadline, onShutdown, startProcess = spawn }) {
  if (signal.aborted) return Promise.resolve({ status: 'cancelled' });
  if (performance.now() >= deadline) return Promise.resolve({ status: 'timeout' });
  return new Promise((resolve) => {
    let child;
    try {
      // The desktop backend itself runs in Electron's Node mode.
      const electron = Boolean(process.versions.electron) || process.env.ELECTRON_RUN_AS_NODE === '1';
      const args = [...(WINDOWS || electron ? ['--require', envPreload] : []), join(directory, hook.entry)];
      child = startProcess(process.execPath, args, {
        shell: false, windowsHide: true, cwd: directory, env: hookEnv(id, dataDirectory, electron),
        detached: !WINDOWS, stdio: ['pipe', 'pipe', 'ignore']
      });
    } catch {
      resolve({ status: 'spawnError' });
      return;
    }

    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (outcome, kill = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      if (kill) {
        if (child.pid) {
          const closed = child.exitCode !== null || child.signalCode !== null
            ? undefined
            : new Promise((done) => child.once('close', done));
          onShutdown(Promise.all([closed, killTree(child, startProcess)]));
        }
        child.stdin.destroy();
        child.stdout.destroy();
      }
      resolve(outcome);
    };
    const cancel = () => finish({ status: 'cancelled' }, true);
    const timeOut = () => finish({ status: 'timeout' }, true);
    const timer = setTimeout(timeOut, Math.max(0, Math.ceil(deadline - performance.now())));
    child.on('error', () => finish({ status: 'spawnError' }));
    child.stdin.on('error', () => {}); // Early exit is reported by the child.
    child.stdout.on('error', () => finish({ status: 'invalidOutput' }, true));
    child.stdout.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_IO_BYTES) {
        finish({ status: 'outputTooLarge' }, true);
      } else {
        chunks.push(chunk);
      }
    });
    child.once('close', (code) => {
      if (performance.now() >= deadline) timeOut();
      else finish(code === 0 ? parseOutput(chunks, size, hook.event) : { status: 'exitError' });
    });
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    else child.stdin.end(input, 'utf8');
  });
}
