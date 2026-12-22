// 密钥落盘前的加密。Windows 上文件权限位（0o600）不起作用，明文密钥文件谁都能顺手读走，所以：
//   主密钥：随机 32 字节，用 Windows 自带的 DPAPI 绑定到当前 Windows 用户，存 dataDir/secret-key.dpapi
//   密钥文件：用主密钥做 AES-256-GCM，内容形如 inkfall-enc-v1:<base64>
// 挡得住：拷走数据目录、离线读盘、别的 Windows 账户。挡不住：以同一用户身份运行的程序（它也能调 DPAPI）。
// 不用 Electron 的 safeStorage：浏览器版和桌面版可以共用数据目录，两边都要读得出来。
// 非 Windows 不加密，照旧靠文件权限。
import { execFileSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const PREFIX = 'inkfall-enc-v1:';
export const MASTER_FILE = 'secret-key.dpapi';

/** DPAPI 明确拒绝：换了电脑或 Windows 用户，或文件坏了。和「PowerShell 没跑起来」分开。 */
export class SecretRefused extends Error {}

function runDpapi(action, data) {
  const script = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; " +
    '$b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); ' +
    `try { $r=[Security.Cryptography.ProtectedData]::${action}($b,$null,'CurrentUser') } catch { 'REFUSED'; exit 0 }; ` +
    '[Convert]::ToBase64String($r)';
  const out = execFileSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script],
    // 数据走标准输入，不出现在命令行里
    { input: data.toString('base64'), encoding: 'utf8', timeout: 20_000, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] }).trim();
  if (out === 'REFUSED') throw new SecretRefused('Windows 拒绝解密');
  if (!/^[A-Za-z0-9+/]+=*$/.test(out)) throw new Error('DPAPI 没有返回结果');
  return Buffer.from(out, 'base64');
}

export const dpapi = {
  protect: (data) => runDpapi('Protect', data),
  unprotect: (data) => runDpapi('Unprotect', data)
};

let protector = null;
// dataDir → 主密钥；null = 这次运行里解不开（不反复重试，免得同一份数据一会儿有密钥一会儿没有）
const masters = new Map();

/** 后端启动时调一次。测试默认不开，要测就传假的 protector；传 null 关掉。 */
export function enableSecretEncryption(value = process.platform === 'win32' ? dpapi : null) {
  protector = value;
  masters.clear();
}

export const secretEncryptionOn = () => protector !== null;

function readMaster(dataDir) {
  const master = (protector ?? dpapi).unprotect(Buffer.from(readFileSync(join(dataDir, MASTER_FILE), 'utf8').trim(), 'base64'));
  if (master.length !== 32) throw new SecretRefused('主密钥长度不对');
  return master;
}

function master(dataDir, create) {
  const key = resolve(dataDir);
  const cached = masters.get(key);
  if (cached) return cached;
  if (cached === null && !create) return null;
  const file = join(dataDir, MASTER_FILE);
  let value = null;
  try {
    value = readMaster(dataDir);
  } catch (error) {
    const missing = error.code === 'ENOENT';
    if (create && (missing || error instanceof SecretRefused)) {
      // 永远解不开的旧主密钥改名留着，不删
      if (!missing) renameSync(file, `${file}.unreadable-${Date.now()}`);
      const fresh = randomBytes(32);
      const wrapped = protector.protect(fresh);
      mkdirSync(dataDir, { recursive: true });
      try {
        writeFileSync(file, `${wrapped.toString('base64')}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        value = fresh;
      } catch (writeError) {
        // 另一个后端抢先建好了：用它的
        if (writeError.code !== 'EEXIST') throw writeError;
        value = readMaster(dataDir);
      }
    } else if (create) {
      throw error;
    } else {
      console.warn(`[密钥] 主密钥读不出来：${error.message}`);
    }
  }
  masters.set(key, value);
  return value;
}

/** 加密一段文本。没开加密就原样返回；DPAPI 用不了时也原样返回并告警，不让用户存不了密钥。 */
export function sealSecret(dataDir, text) {
  if (!protector) return text;
  let key;
  try {
    key = master(dataDir, true);
  } catch (error) {
    console.warn(`[密钥] 加密用不了，这次按明文保存：${error.message}`);
    return text;
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
}

/** 解开一段文本，返回 { text, sealed }。旧的明文原样返回；加密过但解不开就抛错。 */
export function openSecret(dataDir, stored) {
  if (!stored.startsWith(PREFIX)) return { text: stored, sealed: false };
  const key = master(dataDir, false);
  if (!key) throw new SecretRefused('密钥解不开：可能换了电脑或 Windows 用户，请重新填写');
  const data = Buffer.from(stored.slice(PREFIX.length).trim(), 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
  decipher.setAuthTag(data.subarray(12, 28));
  return { text: Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8'), sealed: true };
}
