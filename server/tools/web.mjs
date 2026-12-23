import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { ToolError } from './files.mjs';
import { createFetchGuard, pageLinks } from './web-origin.mjs';

// 联网只读工具。设计见 docs/design/05-工具循环.md。
// 外部结果标记为 untrusted，发送给模型时加本会话编号边界。
// 硬规则：不访问本机和内网地址（防止碰到本机的模型服务等）。

const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 15_000;
const MAX_BYTES = 2 * 1024 * 1024;
const PAGE_CHARS = 10_000;
const SEARCH_URL = 'https://api.deepseek.com/v1/tools/search';
const SEARCH_HOST = new URL(SEARCH_URL).host;
const SEARCH_LIMIT = 5;

export function webSearchProblem(config, outboundHost) {
  if (config.tools.webSearch !== 'deepseek') return '网页搜索已关闭（tools.webSearch）';
  if (outboundHost !== undefined && outboundHost !== SEARCH_HOST) return '搜索主机与本轮外发目标不一致';
  if (!searchKey(config.remote)) return '需要先在外部接口里配置 DeepSeek 的 key';
  return null;
}

function searchKey(remote) {
  try {
    return new URL(remote?.baseUrl).hostname === SEARCH_HOST ? remote.apiKey : '';
  } catch {
    return '';
  }
}

function redactSearchValue(value, key) {
  return key ? value.replaceAll(key, '[已隐藏]') : value;
}

export function searchInput(args, key) {
  return {
    ...(typeof args?.query === 'string' ? { query: redactSearchValue(args.query, key) } : {}),
    ...(Number.isSafeInteger(args?.count) ? { count: args.count } : {})
  };
}

function searchError(status) {
  if (status === 400) return 'DeepSeek 搜索参数无效';
  if (status === 401) return 'DeepSeek 搜索 key 无效';
  if (status === 402) return 'DeepSeek 余额不足';
  if (status === 504) return 'DeepSeek 搜索下游超时，请稍后重试';
  if (status === 408 || status === 429 || status >= 500) return 'DeepSeek 搜索暂不可用，请稍后重试';
  return `DeepSeek 搜索返回 HTTP ${status}`;
}

function searchText(value, key, limit) {
  return typeof value === 'string' ? Array.from(redactSearchValue(value, key)).slice(0, limit).join('') : '';
}

function searchResult(item, key) {
  let url;
  try {
    const parsed = new URL(item?.url);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password ||
        parsed.href.length > 2048 || item.url.includes(key) || parsed.href.includes(key)) return null;
    url = parsed.href;
  } catch {
    return null;
  }
  return {
    title: searchText(item.title, key, 200).replace(/\s+/g, ' '),
    url,
    date: searchText(item.date, key, 40).replace(/\s+/g, ' '),
    site_name: searchText(item.site_name, key, 100).replace(/\s+/g, ' '),
    summary: searchText(item.summary, key, 800),
    score: Number.isFinite(item.rerank_score) ? item.rerank_score : -1
  };
}

export function webSearchQuery(value) {
  if (typeof value !== 'string' || Array.from(value).length > 128) return null;
  const query = value.trim();
  return query && query.isWellFormed() ? query : null;
}

async function webSearch(args, ctx) {
  const query = webSearchQuery(args.query);
  if (!query) {
    throw new ToolError('query 必须是 1–128 个字符，且不能全空白');
  }
  const count = args.count ?? 5;
  if (count > 10) throw new ToolError('count 不能大于 10');
  const key = searchKey(ctx.getSearchRemote());
  if (!key) throw new ToolError('需要先在外部接口里配置 DeepSeek 的 key');
  if (query.includes(key)) throw new ToolError('搜索词含有凭据，已拒绝搜索');
  if (ctx.searchBudget.used >= SEARCH_LIMIT) throw new ToolError('每轮最多 5 次搜索');
  ctx.searchBudget.used++;

  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
  let response;
  try {
    signal.throwIfAborted();
    response = await (ctx.fetchImpl ?? fetch)(SEARCH_URL, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ query, count, need_content: false })
    });
  } catch {
    throw searchFailure(signal, timeout);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new ToolError(searchError(response.status));
  }
  let body;
  let cut;
  try {
    let bytes;
    ({ bytes, cut } = await readLimited(response));
    signal.throwIfAborted();
    if (!cut) body = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw searchFailure(signal, timeout);
  }
  if (cut) throw new ToolError('DeepSeek 搜索响应超过大小上限');
  if (!Array.isArray(body?.results)) throw new ToolError('DeepSeek 搜索结果格式无效');
  const results = body.results.map((item) => searchResult(item, key)).filter(Boolean)
    .sort((a, b) => b.score - a.score).slice(0, count);
  const sections = [];
  const rows = [];
  let length = 0;
  let truncated = false;
  for (const { title, url, date, site_name, summary } of results) {
    const heading = [title, url, date, site_name].filter(Boolean).join('\n');
    const prefix = sections.length ? '\n\n' : '';
    const room = PAGE_CHARS - length - prefix.length - heading.length - 1;
    if (room < 0) { truncated = true; break; }
    truncated ||= summary.length > room;
    const section = `${prefix}${heading}\n${summary.slice(0, room).toWellFormed()}`;
    sections.push(section);
    rows.push([title, url].filter(Boolean).join('\n'));
    length += section.length;
  }
  return { content: sections.join('') || '没有搜索结果', untrusted: sections.length > 0,
    ...(truncated ? { notes: [`搜索结果合计只显示前 ${PAGE_CHARS} 个字以内的内容`] } : {}),
    searchCount: rows.length, searchDisplay: rows.join('\n\n') || '没有搜索结果' };
}

function searchFailure(signal, timeout) {
  if (timeout.aborted) return new ToolError('DeepSeek 搜索超时（15 秒），请稍后重试');
  if (signal.aborted) return new ToolError('搜索已取消');
  return new ToolError('无法读取 DeepSeek 搜索响应，请稍后重试');
}

/** 本机、内网、链路本地、保留地址一律不许访问。 */
export function isPrivateAddress(address) {
  const kind = isIP(address);
  if (kind === 4) {
    const [a, b] = address.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224;
  }
  if (kind === 6) {
    const lower = address.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped) return isPrivateAddress(mapped[1]);
    if (lower.startsWith('::ffff:')) return true; // 十六进制写法的 v4 映射，一律拒绝
    return /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower) || lower.startsWith('ff');
  }
  return true;
}

/**
 * 代理软件「假地址」模式（fake-ip，常见于 Clash 一类的 TUN 模式）发的地址：198.18.0.0/15。
 * 这种模式下本机解析任何域名都得到这一段，真实去向由代理决定。
 */
export function isFakeIpAddress(address) {
  if (isIP(address) !== 4) return false;
  const [a, b] = address.split('.').map(Number);
  return a === 198 && (b === 18 || b === 19);
}

/** 程序是否配置了经代理上网（Node 要设 NODE_USE_ENV_PROXY 才会用这些环境变量）。 */
function proxyInUse(env = process.env) {
  return Boolean(env.NODE_USE_ENV_PROXY &&
    (env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy));
}

// 核对不了真实去向时（经代理、假地址模式）只放行标准端口：
// 万一域名其实指向本机，也连不到本机服务的端口（llama-server、工作台后端、别的软件）。
function assertStandardPort(url) {
  if (url.port !== '') {
    throw new ToolError(`这个网址没法核对真实去向，只能用默认端口（80 / 443）：${url.host}`);
  }
}

/** 只看网址字面，不查域名。返回主机名。 */
function assertLiteral(url) {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ToolError(`只能读 http / https 网址：${url.protocol}`);
  }
  if (url.username || url.password) throw new ToolError('网址里不能带账号密码');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new ToolError(`不能访问本机或内网地址：${host}`);
  }
  if (isIP(host) && isPrivateAddress(host)) throw new ToolError(`不能访问本机或内网地址：${host}`);
  return host;
}

async function assertPublic(url, lookup, viaProxy) {
  const host = assertLiteral(url);
  let addresses;
  if (isIP(host)) {
    addresses = [host];
  } else {
    try {
      addresses = (await lookup(host, { all: true })).map((item) => item.address);
    } catch {
      // 经代理上网时域名由代理解析，本机解析不了是正常的（云端容器、部分代理软件）。
      // 这时没法核对解析结果，只能靠上面的字面检查；局限见 docs/design/05-工具循环.md。
      if (viaProxy) {
        assertStandardPort(url);
        return;
      }
      throw new ToolError(`找不到这个网站：${host}`);
    }
    // 域名全部解析到假地址段：是代理软件的假地址模式，放行，由代理去连真实网站。
    // 这时没法核对真实去向，只能靠上面的字面检查（和经代理上网一样）；直接写 198.18.x.x 的网址仍然拒绝。
    if (addresses.length > 0 && addresses.every(isFakeIpAddress)) {
      assertStandardPort(url);
      return;
    }
  }
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
    throw new ToolError(`不能访问本机或内网地址：${host}`);
  }
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', middot: '·', hellip: '…', mdash: '—', ndash: '–', copy: '©' };

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body) => {
    if (body[0] === '#') {
      const code = body[1].toLowerCase() === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[body.toLowerCase()] ?? whole;
  });
}

/** 朴素的 HTML → 正文：去掉脚本样式等，块级标签换行，其余标签去掉。不执行任何脚本。 */
export function htmlToText(html) {
  const title = decodeEntities((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '').replace(/\s+/g, ' ').trim());
  const text = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg|head|title|template|iframe)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<(br|hr)\b[^>]*>/gi, '\n')
    .replace(/<\/(p|div|section|article|header|footer|main|aside|nav|li|ul|ol|tr|table|h[1-6]|blockquote|pre|dd|dt|figure|figcaption)\s*>/gi, '\n')
    .replace(/<(li)\b[^>]*>/gi, '- ')
    .replace(/<\/(td|th)\s*>/gi, ' | ')
    .replace(/<[^>]+>/g, '');
  const body = decodeEntities(text)
    .split('\n')
    .map((line) => line.replace(/[ \t\r\f\v ]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { title, body };
}

function charsetOf(contentType, bytes) {
  const header = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType ?? '')?.[1];
  if (header) return header;
  const head = bytes.subarray(0, 2048).toString('latin1');
  return /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head)?.[1] ?? 'utf-8';
}

async function readLimited(response) {
  const chunks = [];
  let size = 0;
  let cut = false;
  if (response.body) {
    for await (const chunk of response.body) {
      const buffer = Buffer.from(chunk);
      if (size + buffer.length > MAX_BYTES) {
        chunks.push(buffer.subarray(0, MAX_BYTES - size));
        cut = true;
        break;
      }
      chunks.push(buffer);
      size += buffer.length;
    }
  }
  return { bytes: Buffer.concat(chunks), cut };
}

async function fetchUrl(args, ctx) {
  const fetchImpl = ctx.fetchImpl ?? fetch;
  const lookup = ctx.lookup ?? dnsLookup;
  const viaProxy = ctx.viaProxy ?? proxyInUse();
  let url;
  try {
    url = new URL(args.url);
  } catch {
    throw new ToolError(`不是有效的网址：${args.url}（要写完整，例如 https://example.com/page）`);
  }

  // 能改文件、跑命令的回合：模型自己写的网址可能要先问用户
  const guard = ctx.webGated ? createFetchGuard(url, ctx) : null;
  let response;
  for (let hop = 0; ; hop++) {
    if (guard) {
      assertLiteral(url);
      const refused = await guard(url, hop > 0);
      if (refused) return refused;
    }
    await assertPublic(url, lookup, viaProxy);
    try {
      response = await fetchImpl(url, {
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: {
          'user-agent': 'Mozilla/5.0 (compatible; model-workbench)',
          accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5',
          'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8'
        }
      });
    } catch (error) {
      throw new ToolError(
        error.name === 'TimeoutError' ? `打开网页超时（${TIMEOUT_MS / 1000} 秒）：${url.host}` : `打不开这个网页：${url.host}`
      );
    }
    if (response.status < 300 || response.status >= 400) break;
    const location = response.headers.get('location');
    if (!location) break;
    if (hop >= MAX_REDIRECTS) throw new ToolError('网页跳转次数太多');
    await response.body?.cancel?.();
    try {
      url = new URL(location, url);
    } catch {
      throw new ToolError('网页跳转到了无效的地址');
    }
  }
  if (!response.ok) throw new ToolError(`网站返回 ${response.status}：${url.href}`);

  const contentType = response.headers.get('content-type') ?? '';
  const isHtml = /html|xml/i.test(contentType);
  if (contentType && !isHtml && !/^text\/|json|javascript|markdown/i.test(contentType)) {
    await response.body?.cancel?.();
    throw new ToolError(`这个网址不是文本网页（${contentType.split(';')[0]}），读不了`);
  }
  const { bytes, cut } = await readLimited(response);
  let decoded;
  try {
    decoded = new TextDecoder(charsetOf(contentType, bytes)).decode(bytes);
  } catch {
    decoded = bytes.toString('utf8');
  }
  const looksHtml = isHtml || (!contentType && /<html[\s>]/i.test(decoded.slice(0, 2000)));
  const { title, body } = looksHtml ? htmlToText(decoded) : { title: '', body: decoded };
  if (body.trim() === '') {
    throw new ToolError('这个网页没有可读的文字（可能要运行脚本才显示内容，本工具不运行脚本）');
  }

  const chars = Array.from(body);
  const offset = args.offset ?? 0;
  if (offset >= chars.length) throw new ToolError(`offset=${offset} 超出范围：正文一共 ${chars.length} 个字`);
  const part = chars.slice(offset, offset + PAGE_CHARS).join('');
  const end = Math.min(chars.length, offset + PAGE_CHARS);
  const notes = [];
  if (offset > 0 || end < chars.length) {
    notes.push(`已显示第 ${offset + 1}-${end} 个字，正文共 ${chars.length} 个字` +
      (end < chars.length ? `。用 offset=${end} 继续读取` : ''));
  }
  const links = ctx.webGated && looksHtml && offset === 0 ? pageLinks(decoded, url, decodeEntities) : [];
  if (cut) notes.push(`网页超过 ${MAX_BYTES / 1024 / 1024} MB，后面的部分没有下载`);
  return {
    content: (title ? `${title}\n\n${part}` : part) + (links.length ? `\n\n网页里的链接：\n${links.join('\n')}` : ''),
    source: `fetch_url ${url.href}`,
    notes
  };
}

export const webTools = [
  {
    name: 'fetch_url',
    group: 'web',
    core: true,
    readOnly: true,
    capability: 'network',
    untrusted: true,
    description:
      '打开一个网址，返回网页的标题和正文文字。用户给了链接、或者需要查看某个已知网页的内容时用。' +
      '一次最多返回 10000 个字，更长时结果末尾会写明总字数和继续读取用的 offset。' +
      '不运行网页脚本（靠脚本加载内容的页面可能读不到）；不能读图片、PDF、视频；不能访问本机和内网地址；不能搜索（没有网址时不要瞎猜网址）。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '完整网址，以 http:// 或 https:// 开头，例如 https://example.com/docs/intro' },
        offset: { type: 'integer', minimum: 0, description: '从正文第几个字之后开始读，用来续读长网页。不写就是 0' }
      },
      required: ['url']
    },
    run: fetchUrl
  },
  {
    name: 'web_search',
    group: 'web',
    core: true,
    readOnly: true,
    capability: 'network',
    untrusted: true,
    description: '搜索网页，返回相关结果的标题、链接、日期、站点和摘要。搜索词支持 site:、-site:、双引号、lang:、after: 和 before:。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 128, description: '搜索词，不能全空白' },
        count: { type: 'integer', minimum: 1, maximum: 10, default: 5, description: '最多返回几条，不写就是 5' }
      },
      required: ['query']
    },
    run: webSearch
  }
];
