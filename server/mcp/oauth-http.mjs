import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { isPrivateAddress } from '../tools/web.mjs';
import { isObject, McpLocalError } from './jsonrpc.mjs';

const MAX_BYTES = 1024 * 1024;
const TIMEOUT_MS = 15_000;

export function isLoopback(host) {
  const name = host.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return name === 'localhost' || name.endsWith('.localhost') || name === '::1'
    || (isIP(name) === 4 && name.startsWith('127.'));
}

function oauthError(message) {
  return new McpLocalError(message, 'auth');
}

function parseUrl(text, local) {
  const url = typeof text === 'string' ? URL.parse(text) : null;
  if (!url || url.username || url.password || url.href.includes('#')
    || (url.protocol !== 'https:' && !(url.protocol === 'http:' && local && isLoopback(url.hostname)))) {
    throw oauthError('OAuth 地址必须使用 HTTPS，本机服务可以使用回环 HTTP');
  }
  return url;
}

function untilAbort(promise, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export class OAuthHttp {
  constructor(serverUrl, { lookup = dnsLookup } = {}) {
    this.local = isLoopback(new URL(serverUrl).hostname);
    this.lookup = lookup;
  }

  async target(text, signal) {
    const url = parseUrl(text, this.local);
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const family = isIP(hostname);
    if (!this.local && (isLoopback(hostname) || /\.(local|internal)\.?$/.test(hostname))) {
      throw oauthError('OAuth 地址指向本机或内网');
    }
    const addresses = family ? [{ address: hostname, family }]
      : await untilAbort(this.lookup(hostname, { all: true }), signal);
    if (addresses.length === 0 || (!this.local && addresses.some(({ address }) => isPrivateAddress(address)))
      || (url.protocol === 'http:' && addresses.some(({ address }) => !isLoopback(address)))) {
      throw oauthError('OAuth 地址解析到不允许访问的地址');
    }
    return { url, addresses };
  }

  async validate(text, lifetime) {
    try {
      const { url } = await this.target(text, AbortSignal.any([lifetime, AbortSignal.timeout(TIMEOUT_MS)]));
      return url;
    } catch (error) {
      if (error instanceof McpLocalError) throw error;
      throw oauthError('无法核对 OAuth 地址或核对超时');
    }
  }

  async json(text, lifetime, { body, headers = {}, allowMissing = false } = {}) {
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(TIMEOUT_MS)]);
    try {
      const { url, addresses } = await this.target(text, signal);
      const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
      return await new Promise((resolve, reject) => {
        const req = request(url, {
          method: body === undefined ? 'GET' : 'POST',
          headers: { accept: 'application/json', ...headers, ...(body === undefined ? {} : { 'content-length': Buffer.byteLength(body) }) },
          agent: false,
          signal,
          // 实际建连使用这次检查过的地址，避免 DNS 两次解析的结果不同。
          lookup: (_hostname, options, callback) => {
            const usable = options.family ? addresses.filter(({ family }) => family === options.family) : addresses;
            if (!usable.length) callback(oauthError('OAuth 地址无可用的解析结果'));
            else if (options.all) callback(null, usable);
            else callback(null, usable[0].address, usable[0].family);
          }
        }, (res) => {
          res.on('error', reject);
          const status = res.statusCode;
          if (status < 200 || status >= 300) {
            res.destroy();
            if (allowMissing && [400, 404, 405, 410].includes(status)) resolve(null);
            else reject(oauthError(`OAuth 服务返回 HTTP ${status}`));
            return;
          }
          const chunks = [];
          let size = 0;
          res.on('data', (chunk) => {
            size += chunk.length;
            if (size > MAX_BYTES) {
              reject(oauthError('OAuth 回复超过 1 MB'));
              res.destroy();
            } else chunks.push(chunk);
          });
          res.on('end', () => {
            try {
              const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              if (isObject(data)) {
                resolve(data);
                return;
              }
            } catch { /* 使用固定报错，避免把服务回显的凭据带到日志或页面 */ }
            reject(oauthError('OAuth 服务返回的 JSON 格式不对'));
          });
        });
        req.on('error', reject);
        req.end(body);
      });
    } catch (error) {
      if (error instanceof McpLocalError) throw error;
      throw oauthError(signal.aborted ? 'OAuth 请求已取消或超时' : '连不上 OAuth 服务');
    }
  }
}
