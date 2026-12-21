import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

let cached = null;
let expiresAt = 0;
let inFlight = null;

async function readVram() {
  try {
    const { stdout } = await execFileAsync('nvidia-smi', [
      '--query-gpu=name,memory.used,memory.total',
      '--format=csv,noheader,nounits'
    ], {
      windowsHide: true,
      timeout: 5000,
      maxBuffer: 64 * 1024,
      encoding: 'utf8'
    });

    // 第一版返回第一块 GPU；名称中的逗号从右侧字段分隔。
    const line = stdout.split(/\r?\n/).find((item) => item.trim() !== '');
    if (!line) return null;

    const columns = line.split(',');
    if (columns.length < 3) return null;

    const totalText = columns.pop().trim();
    const usedText = columns.pop().trim();
    let name = columns.join(',').trim();

    if (name.startsWith('"') && name.endsWith('"')) {
      name = name.slice(1, -1).replace(/""/g, '"');
    }

    if (!name || !/^\d+$/.test(usedText) || !/^\d+$/.test(totalText)) {
      return null;
    }

    const usedMiB = Number(usedText);
    const totalMiB = Number(totalText);

    if (!Number.isSafeInteger(usedMiB) ||
        !Number.isSafeInteger(totalMiB) ||
        totalMiB <= 0) {
      return null;
    }

    return { name, usedMiB, totalMiB };
  } catch {
    return null;
  }
}

export async function queryVram() {
  if (Date.now() < expiresAt) {
    return cached === null ? null : { ...cached };
  }

  if (!inFlight) {
    inFlight = (async () => {
      cached = await readVram();
      // 失败也缓存，且并发调用共用一次查询。
      expiresAt = Date.now() + 2000;
      return cached;
    })().finally(() => {
      inFlight = null;
    });
  }

  const result = await inFlight;
  return result === null ? null : { ...result };
}
