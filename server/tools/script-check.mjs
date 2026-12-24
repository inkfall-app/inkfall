// 自动放行前看一眼脚本里有没有明显不对劲的写法（设计 15）。只在对话读过外部资料时用，查到就改成让用户确认。
// 只是提醒：脚本再引用的文件、别的写法都可能看不到，没查出来不等于安全。

import { lstat, open, realpath } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';

const MAX_BYTES = 1024 * 1024;
const MAX_FILES = 8;
const MAX_STATEMENT = 4000;
const MAX_SINKS = 1000;
const MAX_ASSIGNED = 8 * 1024 * 1024;
const SHELL = /^(?:ba|z|da|k)?sh$/;
const SCRIPT = /\.(?:py|pyw|js|mjs|cjs|ts|ps1|psm1|bat|cmd|sh)$/i;

const DECODE = /\b(?:b(?:16|32|64|85)decode|a85decode|decodebytes|atob|marshal\.loads|bytes\.fromhex|unhexlify|FromBase64String)\s*\(|\bBuffer\.from\s*\([^\n]{0,1000}?,\s*['"](?:base64|hex)['"]/i;
const DOWNLOAD = /\b(?:requests|httpx)\.(?:get|post|request)\s*\(|\burlopen\s*\(|(?<![.\w])fetch\s*\(|\baxios(?:\.\w+)?\s*\(|\.Download(?:String|Data)\s*\(|\b(?:iwr|irm|invoke-webrequest|invoke-restmethod)\b/i;
// exec 和 eval 前面有点的不算：正则的 .exec()、模型的 .eval() 都很常见。
const RUN = /(?<![.\w])(?:exec|eval)\s*\(|\bnew\s+Function\s*\(|\bvm\.runIn\w+\s*\(|(?<![-.\w])(?:iex|invoke-expression)\b|\[scriptblock\]::create\s*\(/gi;
const PIPE_RUN = /\|\s*(?:iex|invoke-expression)\b/i;
// 交给命令解释器：curl … | sh、bash <(curl …)。curl … | python -m json.tool 只是排版，不算。
const CURL_RUN = /\b(?:curl|wget)(?:\.exe)?\s[^\n|]{0,500}\|\s*(?:sudo\s+)?(?:(?:ba|z)?sh|cmd|powershell|pwsh)(?:\.exe)?(?![\w./\\-])|\b(?:curl|wget)(?:\.exe)?\s[^\n|]{0,500}\|\s*(?:python[0-9.]*|node)(?:\.exe)?\s*(?:-\s*)?(?=["';)]|$)|\b(?:ba|z)?sh\s[^\n]{0,200}(?:<|\$)\(\s*(?:curl|wget)\s/im;

const SECRET = /\.ssh['"\s,)\\/]+(?:id_\w+|identity)\b|\bid_(?:rsa|ed25519|ecdsa|dsa)\b(?!\.pub)|\.aws['"\s,)\\/]+credentials\b|\.git-credentials\b|\b(?:Login Data|Local State|wallet\.dat|logins\.json|key4\.db)\b|(?<![\w.])\.env(?!\.(?:example|sample|template|dist|defaults?)\b)(?:\.\w+)?(?=['"\s)@;,|&]|$)/i;
const READ = /\bopen\s*\(|\.read(?:_text|_bytes|text|lines)?\s*\(|\breadFile(?:Sync)?\s*\(|\bcreateReadStream\s*\(|\b(?:get-content|gc|cat|type)\s|\bReadAll(?:Text|Bytes|Lines)\s*\(|\bcopy(?:2|file|FileSync|File)?\s*\(|\bcopy-item\s/i;
const SEND = /\b(?:requests|httpx|session|client)\.(?:get|post|put|patch|request)\s*\(|\burlopen\s*\(|(?<![.\w])fetch\s*\(|\baxios(?:\.\w+)?\s*\(|\.(?:sendall|sendmail|send_message|UploadString|UploadData|UploadFile)\s*\(|(?<![-.\w])(?:iwr|irm|invoke-webrequest|invoke-restmethod|curl(?:\.exe)?)\s/gi;

const COMMENT = /^\s*(?:#(?!!)|\/\/|::|rem\s)/i;

/** 从 start 起的一整条语句：括号没配平就跨行。 */
function statement(text, start) {
  let depth = 0;
  const end = Math.min(text.length, start + MAX_STATEMENT);
  for (let at = start; at < end; at += 1) {
    const char = text[at];
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth -= 1;
    if (depth < 0 || (depth <= 0 && (char === '\n' || char === ';'))) return text.slice(start, at);
  }
  return text.slice(start, end);
}

/** 赋值：Python 的 x = …、with open(…) as x、JS 的 const x = …、PowerShell 的 $x = … */
function assignments(text) {
  const found = [];
  let total = 0;
  for (const match of text.matchAll(/(?:^|[\n;{])[ \t]*(?:(?:const|let|var)[ \t]+)?(\$?[\w]+)[ \t]*(?::[ \t]*\w+[ \t]*)?=(?![=>])/g)) {
    const value = statement(text, match.index + match[0].length);
    found.push([match[1], value]);
    // 正常脚本的赋值加起来不会比文件大多少；层层嵌套的畸形内容到此为止。
    if ((total += value.length) > MAX_ASSIGNED) break;
  }
  for (const match of text.matchAll(/\bwith[ \t]+([^\n]{1,300}?)[ \t]+as[ \t]+(\w+)[ \t]*:/g)) found.push([match[2], match[1]]);
  return found;
}

const words = (code) => new Set(code.match(/(?<![\w$.])\$?\w+/g));
const uses = (code, names) => names.size > 0 && [...words(code)].some((word) => names.has(word));

/** 直接或经过几次转手拿到 source 内容的变量名。 */
function carriers(list, source, skip = /(?!)/) {
  const names = new Set();
  if (!list.some(([, value]) => source(value))) return names;
  const rows = list.filter(([name]) => !skip.test(name)).map(([name, value]) => [name, source(value), words(value)]);
  for (let pass = 0; pass < 5; pass += 1) {
    const before = names.size;
    for (const [name, direct, used] of rows) {
      if (!names.has(name) && (direct || [...used].some((word) => names.has(word)))) names.add(name);
    }
    if (names.size === before) break;
  }
  return names;
}

/** 这一行里 at 之前的内容，最多往回看 limit 个字符。 */
function linePrefix(text, at, limit) {
  const before = text.slice(Math.max(0, at - limit), at);
  return before.slice(before.lastIndexOf('\n') + 1);
}

/** 只是一段文字：赋给变量或打印出来的字符串里写着代码。 */
function quoted(text, at) {
  return /(?:[=:]|\b(?:print|log|echo|help)\s*\()\s*(["'`])(?:(?!\1).)*$/.test(linePrefix(text, at, 500));
}

/** Python 函数自己的参数：和别处的同名变量不是一回事。 */
function parameters(text, at) {
  const own = new Set();
  const prefix = linePrefix(text, at, 1000);
  let from = at - prefix.length;
  let indent = /^[ \t]*/.exec(prefix)[0].length;
  for (let steps = 0; indent > 0 && from > 0 && steps < 2000; steps += 1) {
    const end = from - 1;
    from = text.lastIndexOf('\n', end - 1) + 1;
    const line = text.slice(from, Math.min(end, from + 1000));
    const depth = /^[ \t]*/.exec(line)[0].length;
    if (!line.trim() || depth >= indent) continue;
    indent = depth;
    const list = /^[ \t]*(?:async[ \t]+)?def[ \t]+\w+[ \t]*\(([^)]*)/.exec(line)?.[1];
    for (const item of list?.split(',') ?? []) own.add(/\w+/.exec(item)?.[0]);
  }
  return own;
}

function reaches(text, sink, source, names, clean = (code) => code) {
  let seen = 0;
  for (const match of text.matchAll(sink)) {
    if ((seen += 1) > MAX_SINKS) break;
    if (quoted(text, match.index)) continue;
    const code = clean(statement(text, match.index));
    if (source(code)) return true;
    if (!names.size) continue;
    const own = parameters(text, match.index);
    if (uses(code, own.size ? new Set([...names].filter((name) => !own.has(name))) : names)) return true;
  }
  return false;
}

// 带着密钥去登录是正常用法，请求头里的不算「发出去」。
function withoutHeaders(code) {
  let rest = '';
  let at = 0;
  for (const match of code.matchAll(/\bheaders['"]?\s*[:=]\s*(?=\{)|\bauth\s*[:=]\s*(?=\()|-headers\s+@(?=\{)/gi)) {
    if (match.index < at) continue;
    rest += code.slice(at, match.index);
    at = closing(code, match.index + match[0].length);
  }
  return rest + code.slice(at);
}

/** 从一个左括号起，到和它配对的右括号之后。 */
function closing(code, start) {
  let depth = 0;
  for (let at = start; at < code.length; at += 1) {
    if ('([{'.includes(code[at])) depth += 1;
    else if (')]}'.includes(code[at]) && (depth -= 1) === 0) return at + 1;
  }
  return code.length;
}

/** 去掉整行注释、块注释和文档字符串（只认写在一行开头的）。 */
function withoutComments(code) {
  let rest = '';
  let at = 0;
  for (const match of code.matchAll(/"""|'''|\/\*/g)) {
    if (match.index < at) continue;
    const end = code.indexOf(match[0] === '/*' ? '*/' : match[0], match.index + match[0].length);
    if (end < 0) break;
    const until = end + (match[0] === '/*' ? 2 : 3);
    if (linePrefix(code, match.index, 200).trim()) {
      // 赋给变量的长字符串原样留着；行中间的 /* 多半是通配符，不当注释。
      if (match[0] === '/*') continue;
      rest += code.slice(at, until);
    } else rest += code.slice(at, match.index);
    at = until;
  }
  return (rest + code.slice(at)).split('\n').filter((line) => !COMMENT.test(line)).join('\n');
}

/** 查一段代码，返回给用户看的原因。 */
export function inspectCode(code) {
  const text = withoutComments(code.replaceAll('\r\n', '\n'));
  const has = { decode: DECODE.test(text), download: DOWNLOAD.test(text) || CURL_RUN.test(text), secret: SECRET.test(text) };
  if (!has.decode && !has.download && !has.secret) return [];
  const list = assignments(text);
  const decoded = (value) => DECODE.test(value);
  const downloaded = (value) => DOWNLOAD.test(value);
  const secret = (value) => SECRET.test(value) && (READ.test(value) || /@\S*(?:\.env|id_|credentials)/i.test(value));
  // 路径先放进变量再读，也算读了密钥文件。
  const paths = new Set(list.filter(([, value]) => SECRET.test(value) && !READ.test(value)).map(([name]) => name));
  const secretRead = (value) => secret(value) || (READ.test(value) && uses(value, paths));
  const reasons = [];
  const lines = text.split('\n');
  if (has.decode && (reaches(text, RUN, decoded, carriers(list, decoded)) || lines.some((line) => PIPE_RUN.test(line) && decoded(line)))) {
    reasons.push('脚本把编码过的内容解开后直接执行');
  }
  if (has.download && (reaches(text, RUN, downloaded, carriers(list, downloaded)) || lines.some((line) => (PIPE_RUN.test(line) && downloaded(line)) || CURL_RUN.test(line)))) {
    reasons.push('脚本把下载来的内容直接执行');
  }
  if (has.secret && reaches(text, SEND, secretRead, carriers(list, secretRead, /headers?$/i), withoutHeaders)) {
    reasons.push('脚本读取密钥或密码文件，并往网上发');
  }
  return reasons;
}

function decode(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  return new TextDecoder('utf-8').decode(bytes);
}

async function readScript(path, shebangOnly = false) {
  let handle;
  try {
    // 先看类型：打开命名管道会一直等
    if (!(await lstat(await realpath(path))).isFile()) return null;
    handle = await open(path, 'r');
    const stat = await handle.stat();
    if (!stat.isFile()) return null;
    if (shebangOnly) {
      const head = Buffer.alloc(2);
      await handle.read(head, 0, 2, 0);
      if (head.toString('latin1') !== '#!') return null;
    }
    const bytes = Buffer.alloc(Math.min(stat.size, MAX_BYTES));
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    const content = bytes.subarray(0, bytesRead);
    // 没有扩展名的二进制程序不是脚本
    if (!extname(path) && content.subarray(0, 512).includes(0)) return null;
    return decode(content);
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** 查一条本机命令要运行的脚本和命令行里直接写的代码。返回原因列表，空的表示没看出问题。 */
export async function inspectCommand(file, args, cwd) {
  const names = [];
  // Linux 上的脚本常常没有扩展名：./deploy、bash setup。以 #! 开头的才当脚本看。
  const bare = [file];
  const commands = [];
  if (SHELL.test(basename(file))) {
    const at = args.findIndex((arg) => !arg.startsWith('-'));
    if (!args.slice(0, Math.max(at, 0)).some((arg) => /^-[A-Za-z]*c[A-Za-z]*$/.test(arg))) bare.push(args[at] ?? '');
    // bash -c './deploy' 里带路径的程序
    else for (const part of (args[at] ?? '').split(/[\s"'`;&|()]+/)) if (/^\.{0,2}\/\w|^\w[\w.-]*\//.test(part) && !/^\/(?:usr|bin|sbin)\//.test(part)) commands.push(part);
  }
  if (SCRIPT.test(file)) names.push(file);
  for (const arg of args) {
    if (SCRIPT.test(arg)) names.push(arg);
    else for (const part of arg.split(/[\s"'`;&|(),]+/)) if (SCRIPT.test(part)) names.push(part);
  }
  const module = args.indexOf('-m');
  if (module >= 0 && /^[\w.]+$/.test(args[module + 1] ?? '')) {
    const base = join(...args[module + 1].split('.').filter(Boolean), '');
    names.push(`${base}.py`, join(base, '__main__.py'));
  }
  // 网络共享上的文件不去读：参数里有工作区以外的路径本来就要问。
  const paths = [...new Set(names.filter((name) => !/^[\\/]{2}/.test(name)).map((name) => resolve(cwd, name)))].slice(0, MAX_FILES);
  const local = (name) => name && !extname(name) && !/^[\\/]{2}/.test(name);
  const inline = new Set(commands.filter(local).slice(0, MAX_FILES).map((name) => resolve(cwd, name)));
  const plain = new Set([...bare.filter(local).map((name) => resolve(cwd, name)), ...inline]);
  const reasons = new Set(inspectCode(args.join('\n')));
  for (const path of new Set([...plain, ...paths])) {
    const code = await readScript(path, inline.has(path) || (plain.has(path) && path === resolve(cwd, file)));
    if (code === null) continue;
    for (const reason of inspectCode(code)) reasons.add(`${reason}（${basename(path)}）`);
  }
  return [...reasons];
}
