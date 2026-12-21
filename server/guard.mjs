// 请求来源检查。后端只监听 127.0.0.1，但用户浏览器里打开的任何网页都能向本机地址发请求，
// 所以要确认请求确实来自工作台自己的页面（或命令行工具），而不是别的网站。
//
// 两道检查：
//   1. Host 头必须是本机名字。挡住"DNS 重绑定"：恶意网站把自己的域名解析到 127.0.0.1，
//      浏览器就以为是同一个网站，能读到我们的响应；但这时 Host 头是它的域名。
//   2. 带 Origin 头的请求，Origin 必须就是后端自己：http、本机名字、端口和 Host 头一致。挡住别的网站
//      和本机别的端口上的网页直接发 POST 改设置（浏览器发跨源请求时一定会带上 Origin）。
//      命令行工具不带 Origin，不受影响。开发服务器转发时把页面的 Origin 改成后端的（web/rspack.config.ts）。
//   3. 浏览器自动带的 Sec-Fetch-Site 必须是 same-origin（工作台页面自己发的）或 none（用户在地址栏
//      输入、书签打开）。本机别的端口上的网页对现代浏览器来说是 same-site，这一道和第 2 道各挡一次；
//      不带这个头的老浏览器只靠第 2 道。从别的网页点链接打开工作台页面
//      （跨站的整页跳转，GET，非接口路径）仍然放行，只是打开页面，不会执行任何操作。
//      不带这个头的（命令行、很老的浏览器）只靠前两道。

import { matchPanelPath } from './plugins/panels.mjs';

export const OAUTH_CALLBACK = '/api/mcp/oauth/callback';

const LOCAL_NAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

function parseHost(value) {
  if (typeof value !== 'string' || value === '') return null;
  // IPv6 字面量带方括号；没写端口就是 http 默认的 80
  const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(value.trim().toLowerCase());
  return match ? { name: match[1], port: match[2] ? Number(match[2]) : 80 } : null;
}

/** Origin 是不是后端自己：http、本机名字（三种叫法都算）、端口相同 */
function isOwnOrigin(origin, port) {
  let url;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  const name = url.hostname.toLowerCase();
  return url.protocol === 'http:' &&
    (LOCAL_NAMES.has(name) || LOCAL_NAMES.has(`[${name}]`)) &&
    (url.port === '' ? 80 : Number(url.port)) === port;
}

const API_PATH = /^\/(api|llm)(\/|$)/;
const PANEL_DESTINATIONS = new Set(['iframe', 'script', 'style', 'image', 'font']);

// 面板豁免按原始路径匹配，路由却用 URL 规范化后的路径：%2e%2e、反斜杠这类会被规范化成 ..，
// 能把"面板文件"变成别的接口。只有规范化前后一致的路径才豁免。
function isNormalPath(path) {
  if (/%2e|%2f|%5c|\\/i.test(path)) return false;
  try {
    return new URL(path, 'http://127.0.0.1').pathname === path;
  } catch {
    return false;
  }
}

/** 返回 null 表示放行，否则返回拒绝的原因。method、path 用于放行跨站的整页跳转。 */
export function rejectForeignRequest(headers, { method = 'GET', path = '/' } = {}) {
  const host = parseHost(headers.host);
  if (host === null || !LOCAL_NAMES.has(host.name)) {
    return '只接受发往本机地址的请求';
  }
  // 授权服务从外站导航回来。仅这一条 GET 用一次性 state 校验，仍检查 Host。
  if (method === 'GET' && path === OAUTH_CALLBACK) return null;
  const site = headers['sec-fetch-site'];
  const origin = headers.origin;
  const destination = headers['sec-fetch-dest'];
  if (method === 'GET' && (origin === undefined || origin === 'null') &&
      (destination === undefined || PANEL_DESTINATIONS.has(destination)) && matchPanelPath(path) &&
      isNormalPath(path)) {
    return null;
  }
  if (site !== undefined && site !== 'same-origin' && site !== 'none') {
    const navigation = headers['sec-fetch-mode'] === 'navigate' &&
      (method === 'GET' || method === 'HEAD') &&
      !API_PATH.test(path);
    if (!navigation) return '只接受来自工作台页面的请求';
  }
  if (origin !== undefined && origin !== 'null') {
    if (!isOwnOrigin(origin, host.port)) return '只接受来自工作台页面的请求';
  } else if (origin === 'null') {
    // 沙盒页面、本地文件等"不透明来源"：不是工作台页面
    return '只接受来自工作台页面的请求';
  }
  return null;
}
