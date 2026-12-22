import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openSecret, sealSecret, secretEncryptionOn } from './secret-box.mjs';

export function loadKeyFile(dataDir, name) {
  let stored;
  try {
    stored = readFileSync(join(dataDir, name), 'utf8').trim();
  } catch {
    return '';
  }
  let opened;
  try {
    opened = openSecret(dataDir, stored);
  } catch (error) {
    // 当作没填，文件留着不动
    console.warn(`[密钥] ${name} 读不出来：${error.message}`);
    return '';
  }
  if (!opened.sealed && opened.text && secretEncryptionOn()) {
    // 以前存的明文：读到就换成加密的
    try {
      saveKeyFile(dataDir, name, opened.text);
    } catch (error) {
      console.warn(`[密钥] ${name} 没能转成加密保存：${error.message}`);
    }
  }
  return opened.text;
}

export function saveKeyFile(dataDir, name, key) {
  const file = join(dataDir, name);
  if (key === '') {
    rmSync(file, { force: true });
    return;
  }

  mkdirSync(dataDir, { recursive: true });
  const temporary = join(dataDir, `.${name}-${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, `${sealSecret(dataDir, key)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** 界面上填的密钥：可见 ASCII，不含空白，最长 512。 */
export function checkApiKey(value) {
  if (typeof value !== 'string') throw new Error('密钥必须是字符串');
  const key = value.trim();
  if (key.length > 512) throw new Error('密钥太长了');
  if (key !== '' && !/^[!-~]+$/.test(key)) throw new Error('密钥里不能有空格、换行或中文');
  return key;
}
