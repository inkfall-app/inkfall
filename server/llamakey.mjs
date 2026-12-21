// 本机 llama-server 的访问密钥。
//
// llama-server 只监听 127.0.0.1，但它不检查请求来自哪个网页，还默认允许任何网站跨域读响应：
// 用户浏览器里打开的任何网页都能让它跑推理、读结果（DNS 重绑定也能绕过"只监听本机"）。
// 所以工作台启动它时带上 --api-key-file，自己发过去的请求都带这个密钥；网页拿不到密钥，请求会被拒。
//
// 密钥放在 dataDir（已在 .gitignore 里，不进仓库），跨重启保持不变：
// 上次后端启动的 llama-server 如果还在跑，这次接管时密钥还对得上。

import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const LLAMA_KEY_FILE = 'llama-api-key';

/** 读出（没有就生成）密钥文件，返回 { key, file }。 */
export function loadLlamaKey(dataDir) {
  const file = join(dataDir, LLAMA_KEY_FILE);
  try {
    const key = readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{64}$/.test(key)) return { key, file };
  } catch {
    // 没有文件：下面生成
  }
  mkdirSync(dataDir, { recursive: true });
  const key = randomBytes(32).toString('hex');
  writeFileSync(file, `${key}\n`, { encoding: 'utf8', mode: 0o600 });
  return { key, file };
}
