// 能改文件、跑命令的回合里，fetch_url 打开哪些网址不用问（设计 2026-12-22-改文件时联网）。
//
// 要防的是：模型读过用户的文件后，被网页里的话诱导，把文件内容拼进网址发出去。
// 所以只看一件事：这个网址是不是模型自己写的。用户写的、搜索结果和网页里一字不差出现过的，带不出新内容；
// 模型自己写的，读过文件之后就要问（常见文档站除外）。

import { ToolError } from './files.mjs';

const SUMMARY_HEADER = '【工作台记录】此前对话的总结：'; // 和 web/src/services/chat/reply.ts 一致
const MAX_SEEN = 5000;
const MAX_ASK_URL = 2000;
// 这些工具的结果不含用户的文件；没列出的（含 MCP、聊天记录、看图）一律当作读过
const CLEAN_TOOLS = new Set(['fetch_url', 'web_search', 'tool_search', 'write_file', 'remember']);

export const DEFAULT_DOC_HOSTS = Object.freeze([
  'docs.python.org', 'developer.mozilla.org', 'learn.microsoft.com', 'nodejs.org', 'react.dev',
  'www.typescriptlang.org', 'doc.rust-lang.org', 'go.dev', 'en.cppreference.com', 'docs.github.com',
  'git-scm.com', 'www.sqlite.org', 'www.postgresql.org',
  // 包仓库：查版本号常用，访问记录只有官方看得到
  'pypi.org', 'www.npmjs.com', 'registry.npmjs.org'
]);
export const MAX_DOC_HOSTS = 50;
export const validDocHosts = (value) => Array.isArray(value) && value.length <= MAX_DOC_HOSTS &&
  value.every((host) => typeof host === 'string' && host.length <= 253 &&
    /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/.test(host));

/** 比较用的写法：去掉 # 后面的部分（不会发给网站）。不是 http(s) 网址返回 null。 */
export function urlKey(value) {
  try {
    const url = new URL(value);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return null;
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

/** 文字里的网址。句末标点可能属于网址也可能不属于，两种都记；bare：也认没写 https:// 的。 */
function urlsIn(text, { bare = false } = {}) {
  const found = [];
  const add = (value) => {
    found.push(value);
    const trimmed = value.replace(/[.,;:!?)\]}*_~|]+$/, '');
    if (trimmed !== value) found.push(trimmed);
  };
  for (const [match] of text.matchAll(/https?:\/\/[^\s<>"'`\\，。；：！？、（）【】「」《》“”‘’…]+/giu)) add(match);
  if (bare) {
    for (const [, match] of text.matchAll(/(?:^|[^\w/.@:-])((?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s<>"'`\\，。；：！？、（）【】「」《》“”‘’…]*)?)/giu)) {
      add(`https://${match}`);
    }
  }
  return found;
}

const textOf = (content) => typeof content === 'string' ? content
  : Array.isArray(content) ? content.filter((block) => typeof block?.text === 'string').map((block) => block.text).join('\n') : '';

/** 一段对话里出现过哪些网址、模型有没有读过用户的文件。同一个对象跟着一次回复走完。 */
export class WebOrigins {
  #seen = new Set();
  #calls = new Map(); // 调用编号 → { name, url, composed }
  #queue = Promise.resolve();
  privateRead = false;

  markPrivate() {
    this.privateRead = true;
  }

  has(url) {
    return this.#seen.has(urlKey(url));
  }

  /** 模型自己写的，而且写之前已经读过用户的文件 */
  composed(url) {
    return this.privateRead && !this.has(url);
  }

  #add(value) {
    const key = urlKey(value);
    if (key && this.#seen.size < MAX_SEEN) this.#seen.add(key);
  }

  noteUser(text) {
    for (const url of urlsIn(text, { bare: true })) this.#add(url);
  }

  /** 要在同一批结果记进来之前调用：判断的是模型写下网址那一刻的情况 */
  noteCall(id, name, args) {
    if (name === 'call_tool') ({ name, arguments: args } = args ?? {});
    const url = name === 'fetch_url' && typeof args?.url === 'string' ? args.url : null;
    this.#calls.set(id, { name, url, composed: url !== null && this.composed(url) });
  }

  noteResult(id, content, isError) {
    const call = this.#calls.get(id);
    if (!call || !CLEAN_TOOLS.has(call.name)) {
      this.privateRead = true;
      return;
    }
    // 出错信息会带上模型写的网址，不能算「出现过」
    if (isError || (call.name !== 'fetch_url' && call.name !== 'web_search')) return;
    // 同一个网址已经发出去过，再读（比如用 offset 续读）不会带出新内容
    if (call.url) this.#add(call.url);
    // 页面可能把请求里的内容原样印出来（比如搜索框回显），借此夹带别的网站的网址：只认同一网站的
    const host = call.composed ? hostOf(call.url) : null;
    for (const url of urlsIn(textOf(content))) {
      if (!call.composed || hostOf(url) === host) this.#add(url);
    }
  }

  /** 一次只弹一张网址卡片：前一张选了「允许这个网站」，后面同网站的就不用再问 */
  exclusive(work) {
    const result = this.#queue.then(work);
    this.#queue = result.catch(() => {});
    return result;
  }
}

function hostOf(value) {
  try {
    return new URL(value).host;
  } catch {
    return null;
  }
}

/** 从浏览器发来的原始消息恢复。必须用原始消息：后面拼进去的文件清单、插件文字不算用户写的。 */
export function webOriginsFrom(messages) {
  const origins = new WebOrigins();
  for (const message of Array.isArray(messages) ? messages : []) {
    const blocks = typeof message?.content === 'string' ? [{ type: 'text', text: message.content }]
      : Array.isArray(message?.content) ? message.content : [];
    for (const block of blocks) {
      if (block?.type === 'tool_use') origins.noteCall(block.id, block.name, block.input);
      else if (block?.type === 'tool_result') origins.noteResult(block.tool_use_id, block.content, block.is_error === true);
      else if (message.role !== 'user') continue;
      else if (block?.type !== 'text' || typeof block.text !== 'string') origins.markPrivate(); // 附件
      // 压缩总结是模型写的，里面的网址不算用户写的；被压掉的轮次读没读过文件已经查不到，按读过算
      else if (block.text.startsWith(SUMMARY_HEADER)) origins.markPrivate();
      else origins.noteUser(block.text);
    }
  }
  return origins;
}

/**
 * fetch_url 每次发请求（含跳转）之前调用。返回 null 放行，或者一条拒绝结果。
 * 要在查域名之前：DNS 查询本身就会把写在域名里的内容发出去。
 */
export function createFetchGuard(first, ctx) {
  // 没有来源记录时按最严处理
  const origins = ctx.webOrigins ?? Object.assign(new WebOrigins(), { privateRead: true });
  // 起点带不出内容，跳到哪里也带不出
  if (!origins.composed(first.href)) return async () => null;
  let allowedHost = null; // 「打开一次」包含同一网站内的跳转
  const passes = (url) => {
    if (url.host === allowedHost || origins.has(url.href)) return true;
    if (url.protocol === 'https:' && ctx.webDocHosts?.includes(url.host)) return true;
    const grant = ctx.execGrantBinding;
    return Boolean(grant && ctx.getExecGrantPolicy?.() === grant.policy &&
      ctx.execFiles.grants.matches(grant, { kind: 'site', values: [url.host] }));
  };
  return async (url, redirected = false) => {
    if (passes(url)) return null;
    if (url.href.length > MAX_ASK_URL) {
      throw new ToolError(`自己写的网址太长（超过 ${MAX_ASK_URL} 个字符），没有打开。不要把文件内容放进网址`);
    }
    return origins.exclusive(async () => {
      if (passes(url)) return null;
      const grant = ctx.execGrantBinding;
      const policy = ctx.getExecGrantPolicy?.();
      const usable = grant && policy === grant.policy;
      const release = usable ? ctx.execFiles.grants.release(grant.session, policy) : null;
      const outside = ctx.execReading?.outside ?? [];
      let decision;
      // 放手模式和改文件、跑命令一个口径：读过外部资料就暂停。打开了哪个网址，工具卡上有。
      if (release && (!outside.length || release.trustOutside)) {
        decision = 'once';
      } else {
        decision = ctx.approve ? await ctx.approve({
          server: '网页', tool: 'fetch_url', builtin: true, allowAlways: false, toolCallId: ctx.toolCallId, session: ctx.sessionId,
          webAccess: { url: url.href, host: url.host, ...(redirected ? { redirected: true } : {}) },
          ...(usable ? { sessionGrant: { kind: 'site', values: [url.host] } } : {})
        }) : 'unavailable';
      }
      ctx.checkCapability?.();
      if (decision === 'allow_session' && usable && ctx.getExecGrantPolicy() === grant.policy) {
        ctx.execFiles.grants.add(grant, { kind: 'site', values: [url.host] });
        decision = 'once';
      }
      if (decision === 'once') {
        allowedHost = url.host;
        return null;
      }
      const reason = { deny: '用户拒绝打开这个网址', timeout: '审批超时', unavailable: '这个网址要用户确认，当前没有审批通道' }[decision] ?? '已取消';
      return { content: `${reason}，没有访问 ${url.host}。`, isError: true, untrusted: false, denied: decision === 'allow_session' ? 'cancelled' : decision };
    });
  };
}

const MAX_LINKS = 40;

/** 正文区；没有标出正文区就去掉导航、页头、页脚。用 indexOf 逐段找，网页写得再怪也不会越找越慢。 */
function linkArea(html) {
  const lower = html.toLowerCase();
  for (const tag of ['main', 'article']) {
    const start = lower.indexOf(`<${tag}`);
    const end = lower.lastIndexOf(`</${tag}`);
    if (start >= 0 && end > start) return html.slice(start, end);
  }
  let out = '';
  let at = 0;
  for (const { 0: open, 1: tag, index } of lower.matchAll(/<(nav|header|footer)[\s>]/g)) {
    if (index < at) continue;
    const end = lower.indexOf(`</${tag}`, index + open.length);
    if (end < 0) break;
    out += html.slice(at, index);
    at = end;
  }
  return out + html.slice(at);
}

/** 网页正文里的链接，附在正文后面，让模型用现成的网址，不用猜。优先取正文区，没有就去掉导航和页脚。 */
export function pageLinks(html, base, decode) {
  const main = linkArea(html);
  const self = urlKey(base.href);
  const links = new Map();
  for (const match of main.matchAll(/<a\s[^>]{0,400}?\bhref\s*=\s*(["'])([^"'<>]{1,1000})\1[^>]{0,400}>/gi)) {
    let key = null;
    try { key = urlKey(new URL(decode(match[2]), base).href); } catch { /* 坏链接 */ }
    if (!key || key === self || key.length > 500 || links.has(key)) continue;
    const start = match.index + match[0].length;
    const label = decode(main.slice(start, start + 400).split(/<\/a/i)[0].replace(/<[^>]*(?:>|$)/g, ''))
      .replace(/\s+/g, ' ').trim().slice(0, 80);
    links.set(key, label);
    if (links.size >= MAX_LINKS) break;
  }
  return [...links].map(([url, label]) => `- ${label ? `${label} ` : ''}${url}`);
}
