// OAuth 凭据单独存放，沿用看图密钥的 dataDir 文件方案；旧的明文文件下次保存时换成加密的。
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openSecret, sealSecret } from '../secret-box.mjs';

function parseOAuthFile(text) {
  const data = JSON.parse(text);
  if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  throw new Error('读取 MCP 登录文件失败');
}

export class OAuthFiles {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.dir = dataDir && join(dataDir, 'mcp-oauth');
  }

  forConfig(config) {
    if (!config || !Object.keys(config).length) return this;
    return {
      load: (id) => ({ ...this.load(id), ...config }),
      save: (id, data) => {
        this.save(id, Object.fromEntries(Object.entries(data).filter(([key]) => !Object.hasOwn(config, key))));
        return { ...data, ...config };
      }
    };
  }

  file(id) {
    if (!/^mcp_[a-f0-9]{12}$/.test(id)) throw new Error('MCP 服务编号不合法');
    return join(this.dir, `${id}.json`);
  }

  load(id) {
    if (!this.dir) return {};
    try {
      return parseOAuthFile(openSecret(this.dataDir, readFileSync(this.file(id), 'utf8')).text);
    } catch (error) {
      if (error.code === 'ENOENT') return {};
    }
    throw new Error('读取 MCP 登录文件失败');
  }

  async loadAsync(id, signal) {
    if (!this.dir) return {};
    try {
      return parseOAuthFile(openSecret(this.dataDir, await readFile(this.file(id), { encoding: 'utf8', signal })).text);
    } catch (error) {
      if (error.code === 'ENOENT') return {};
      throw new Error('读取 MCP 登录文件失败');
    }
  }

  save(id, data) {
    if (!Object.keys(data).length && !this.dir) return;
    if (!this.dir) throw new Error('未设置 MCP 登录文件目录');
    const file = this.file(id);
    if (!Object.keys(data).length) {
      rmSync(file, { force: true });
      return;
    }
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomBytes(8).toString('hex')}.tmp`;
    try {
      writeFileSync(temporary, `${sealSecret(this.dataDir, JSON.stringify(data))}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      if (process.platform !== 'win32') chmodSync(temporary, 0o600);
      renameSync(temporary, file);
    } finally {
      rmSync(temporary, { force: true });
    }
  }
}

export function withoutTokens({ access_token, refresh_token, expires_at, scope, token_type, requestedScope, ...client }) {
  return client;
}

export function expiredWithoutRefresh(data, now = Date.now()) {
  const refresh = typeof data.refresh_token === 'string' && data.refresh_token !== '';
  return typeof data.access_token === 'string' && data.access_token !== '' &&
    Number.isSafeInteger(data.expires_at) && data.expires_at <= now && !refresh;
}

export function hasManualAuthorization(server) {
  return Object.keys(server.headers ?? {}).some((key) => key.toLowerCase() === 'authorization');
}
