// Display-only check. Inputs are already available in this turn; no I/O or new calls.
// A mismatch concerns a literal identifier at an observed line, not the truth of the answer.
const SOURCE = 'read_file ';
const CODE = /^[A-Za-z0-9][A-Za-z0-9_-]{1,63}$/;
const INVALID = /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff:*?"<>|@]/u;
// Silence is safer than attaching corrections to examples, alternatives or retractions.
const EXAMPLE = /原封不动|照抄|原样(?:抄|写|复述|保留|复制)|逐字|保留占位|不(?:要|用|必|需)?(?:替换|填)|无需替换|示例|举例|例如|反例|演示|假(?:如|设)|\bexample\b/iu;
const UNCERTAIN = /[误错疑]|待核|待确认|可能|也许|应为|并非|有待|未(?:能|核|确认|验证|找到|经)|不(?:是|应|能|用|可|要|对|确定|正确|存在|成立|符|该|宜|可信)|撤(?:回|销)|无(?:效|关|法)|勿|修正|纠正|更正|忽略|作废|过期|备选|或者|仅供参考|\b(?:instead|wrong|invalid|incorrect|maybe|not|ignore)\b/iu;
const FILE_SLOTS = new Set(['文件名', '文件', '路径', '文件路径', '相对路径', '相对文件名', '相对文件路径']);

function pathKey(raw) {
  if (typeof raw !== 'string' || raw.length > 260 || INVALID.test(raw)) return;
  const file = raw.replaceAll('\\', '/').replace(/^\.\//, '');
  if (file.split('/').some(s => !s || s === '.' || s === '..' || s.trim() !== s || s.endsWith('.'))) return;
  if (!/\.(txt|md|log|csv|tsv|ini|cfg|toml|ya?ml|jsonl?)$/i.test(file)) return;
  return file;
}

export function addRead(pages, item) {
  if (!item || item.call?.name !== 'read_file' || item.isError || item.merged ||
      item.untrusted !== true || typeof item.source !== 'string' || !item.source.startsWith(SOURCE) || typeof item.content !== 'string' ||
      !item.content.length || item.content.length >= 19_999 || item.truncated || item.clipped ||
      (Array.isArray(item.notes) && item.notes.some(n => typeof n === 'string' && /行太长|截断|仅展示开头/.test(n)))) return;
  const file = pathKey(item.source.slice(SOURCE.length));
  const start = item.args?.offset ?? 1;
  // Source is assigned by the local tool; a path in document text is never evidence.
  if (!file || (item.args?.path && pathKey(item.args.path) !== file) || !Number.isSafeInteger(start) || start < 1 || start > 999_999_999) return;
  const whole = start === 1 && !item.notes?.length && !item.args?.limit && !item.turnNotice;
  pages.push({ file, start, content: item.content, whole });
}

function unwrap(s) {
  for (const mark of ['**', '\x60', '__']) {
    if (s.startsWith(mark) && s.endsWith(mark) && s.length > 2 * mark.length) return s.slice(mark.length, -mark.length).trim();
  }
  return s;
}

function parseLine(s) {
  const hit = /^([^@\s]{1,64})@([^@\r\n:]{1,260}):([1-9]\d{0,8})$/u.exec(unwrap(s.replace(/[。.!！]$/u, '').trim()));
  if (!hit) return;
  const file = pathKey(hit[2]);
  if (file) return { label: hit[1], file, line: Number(hit[3]) };
}

function isCode(s) {
  return CODE.test(s) && /[a-z]/i.test(s) && /\d/.test(s);
}

function explicit(first) {
  // Only one affirmative identifier, without alternatives, comparisons or free trailing text.
  const prefix = /^(?:(?:最终|对应|目标|查到的|找到的|确认的|核对|查询|检索)?(?:结果|编号|代码|答案|记录|代号|出处|引用|位置|批次|单号)(?:为|是|[：:])\s*)/u;
  const spot = parseLine(first.replace(/^[-*•]\s+/u, '').replace(prefix, ''));
  if (spot && isCode(spot.label)) return { ...spot, code: spot.label, kind: 'explicit' };
}

function readLines(pages, file) {
  const lines = new Map();
  for (const page of pages) {
    if (page.file !== file) continue;
    const rows = page.content.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
    for (let i = 0; i < rows.length; i++) {
      const number = page.start + i;
      if (rows[i].includes('\r') || (lines.has(number) && lines.get(number) !== rows[i])) return;
      lines.set(number, rows[i]);
    }
  }
  return lines;
}

// Underscores and hyphens are part of a code. Never treat X5 as X50 or X5-B.
function contains(line, value) {
  const tokens = line.match(/[A-Za-z0-9_-]+/g);
  return tokens?.some(t => t === value || t === '__' + value + '__' || t === '_' + value + '_') === true;
}

function nearby(lines, code) {
  let only;
  for (const [n, text] of lines) {
    if (!contains(text, code)) continue;
    if (only !== undefined) return;
    only = n;
  }
  return only;
}

// A copied placeholder alone is not evidence. Link one new, explicitly stated
// value to a field requested by the user and seen on exactly one observed line.
function assertedValue(statement, prompt) {
  const values = new Set();
  for (const token of statement.matchAll(/[A-Za-z0-9_-]+/g)) {
    const value = token[0];
    if (!isCode(value) && !/^\d{1,16}$/.test(value)) continue;
    const left = statement.slice(0, token.index);
    const right = statement.slice(token.index + value.length);
    if (/第\s*$/u.test(left) && /^\s*行/u.test(right)) continue;
    if (contains(prompt, value)) continue; // typically the identifier used for the lookup
    values.add(value);
    if (values.size > 1) return;
  }
  if (values.size === 1) return values.values().next().value;
}

function binds(statement, field, code) {
  const index = statement.indexOf(code);
  if (index < 0 || statement.lastIndexOf(code) !== index) return false;
  const left = statement.slice(0, index);
  const right = statement.slice(index + code.length);
  // Do not compare prefixes of decimals, ranges, sub-identifiers or compound answers.
  if (!/^(?:$|[\s。，,;；！!、）)]|\.(?![A-Za-z0-9]))/u.test(right)) return false;
  const label = left.trimEnd().replace(/[为是=：:]$/u, '').trimEnd();
  if (left === label || !label.endsWith(field)) return false;
  const prefix = label.slice(0, -field.length).trimEnd();
  return !/(?:历史|旧|原|曾|之前的|过去的|备选|非|可能的|错误的|其他|对比|参考|不|未|[A-Za-z0-9_])$/u.test(prefix);
}

function requestedSlot(prompt, spot, pages) {
  if (!/格式|输出|写|交付|答|替换|按|返回|填|给出|用|只给|引用|标明|标注|注明|出处|末行/.test(prompt)) return false;
  const normalized = prompt.replaceAll('\\', '/').replaceAll('@./', '@');
  const at = normalized.indexOf('@');
  if (at < 1 || at !== normalized.lastIndexOf('@') || !normalized.slice(0, at).endsWith(spot.label)) return false;
  const field = /^([^：:\r\n]{1,260})[:：]行号/u.exec(normalized.slice(at + 1));
  if (!field) return false;
  if (field[1] === spot.file) return true;
  // A placeholder for the file itself is usable only with one exact, unambiguous source.
  return FILE_SLOTS.has(field[1]) && pages.every(page => page.file === spot.file);
}

function template(parts, prompt, pages) {
  if (parts.length < 2 || parts.length > 8 || typeof prompt !== 'string' || prompt.length > 8192) return;
  const [reference, tail, extra] = parts.at(-1).split(/[，,]/u, 3);
  const statement = parts.slice(0, -1).join('\n').replaceAll('**', '').replaceAll('\x60', '');
  if (extra !== undefined || /[或?？]|否定|没有|猜测|分别|候选|并不|并列|推测|二选|暂定|尚未|大概|约为/.test(statement)) return;
  const spot = parseLine(reference);
  if (!spot || !/^[\p{Script=Han}]{1,10}$/u.test(spot.label)) return;
  if (!requestedSlot(prompt, spot, pages)) return;
  const code = assertedValue(statement, prompt);
  if (!code) return;
  const lines = readLines(pages, spot.file);
  if (!lines?.has(spot.line) || contains(lines.get(spot.line), code)) return;
  const n = nearby(lines, code);
  if (!n || n === spot.line) return;
  const fields = lines.get(n).matchAll(/(?:^|[|;；，,\t ])([\p{Script=Han}A-Za-z][\p{Script=Han}A-Za-z0-9_-]{0,23})[ \t]*[=：:][ \t]*([A-Za-z0-9_-]{1,64})(?=$|[|;；，,\t ])/gu);
  const matches = [];
  for (const [, key, value] of fields) {
    if (value === code && prompt.includes(key) && binds(statement, key, code)) matches.push(key);
  }
  if (matches.length !== 1) return;
  if (tail !== undefined && tail.replace(/\s+/g, '') !== matches[0] + '=' + code) return;
  return { kind: 'template', line: spot.line, other: n };
}

// 只核对一次完整读取中可逐字定位的表格值。复杂 CSV、歧义键、分页或自由回答不推断。
function tableFinding(pages, text, question) {
  if (pages.length !== 1 || !pages[0].whole || typeof question !== 'string' || question.length > 420 ||
      !/^[\w-]{1,48}$/.test(text.trim()) || /[\r\n]/.test(question)) return;
  const { file, content } = pages[0];
  const delimiter = /\.csv$/i.test(file) ? ',' : /\.tsv$/i.test(file) ? '\t' : null;
  if (!delimiter || /["\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/u.test(content)) return;
  const request = question.trim().replace(/^(?:请)?(?:用\s*read_file\s*)?(?:查找|查询|查|核对|读取)\s*(?:在|从)?\s*/u, '');
  if (!request.startsWith(file)) return;
  const ask = /^\s*(?:中|里|内)(?:的)?\s*([\p{Script=Han}A-Za-z_][\p{Script=Han}\w]{0,23})\s*(?:为|是|=|:|：)?\s*([A-Za-z0-9_-]{2,48})\s*的\s*([\p{Script=Han}A-Za-z_][\p{Script=Han}\w]{0,23})[，,。]\s*(?:请)?(?:只|仅)(?:写|答|返回|输出|给出)(?:实际值|原值|字段值)[。.]?$/u.exec(request.slice(file.length));
  if (!ask || !/\d/.test(ask[2])) return;
  const [, key, id, field] = ask;
  const lines = content.replaceAll('\r\n', '\n').replace(/\n$/, '').split('\n');
  if (lines.length < 2 || lines.length > 200 || lines.some(s => s.includes('\r'))) return;
  const header = lines[0].split(delimiter);
  const k = header.indexOf(key), col = header.indexOf(field);
  if (k < 0 || col < 0 || k === col || header.length > 24 ||
      new Set(header.map(h => h.toLowerCase())).size !== header.length) return;
  const seen = new Set();
  let hit;
  for (const [i, line] of lines.entries()) {
    const cells = line.split(delimiter);
    if (cells.length !== header.length || cells.some(c => !c || c.trim() !== c || c.includes('\t'))) return;
    if (!i) continue;
    const code = cells[k].toLowerCase();
    if (seen.has(code) || !/^[a-z0-9_-]{1,64}$/.test(code)) return;
    seen.add(code);
    if (cells[k] === id && /^[\w-]{1,48}$/.test(cells[col]) && cells[col] !== text.trim()) {
      hit = { kind: 'cell', line: i + 1, column: col + 1 };
    }
  }
  return hit;
}

export function finding(pages, text, request) {
  if (typeof text === 'string' && text.length <= 64 && typeof request === 'string' && !EXAMPLE.test(request)) {
    const table = tableFinding(pages, text, request);
    if (table) return table;
  }
  if (!pages.length || typeof text !== 'string' || text.length > 4096 ||
      text.indexOf('@') < 0 || text.indexOf('@') !== text.lastIndexOf('@') ||
      (typeof request === 'string' && EXAMPLE.test(request)) || EXAMPLE.test(text) || UNCERTAIN.test(text) || /[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/u.test(text)) return;
  const parts = text.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (!parts.length || parts[0].length > 320) return;
  const spot = explicit(parts[0]);
  if (!spot) return template(parts, request, pages);
  const lines = readLines(pages, spot.file);
  if (!lines?.has(spot.line) || contains(lines.get(spot.line), spot.code)) return;
  return { kind: 'explicit', line: spot.line, other: nearby(lines, spot.code) };
}

export function referenceNotice(pages, text, request, after, send) {
  const result = finding(pages, text, request);
  if (!result) return after;
  // Never echo untrusted words, filenames or markup. Never add the notice to the answer.
  const detail = result.kind === 'cell'
    ? '回答和本轮读到的第 ' + result.line + ' 行第 ' + result.column + ' 列没有逐字对应。'
    : result.kind === 'template'
    ? '引用保留了模板占位符。第 ' + result.line + ' 行未见正文所述的完整字段值。'
    : '本轮读到的第 ' + result.line + ' 行未见引用中的完整编号。';
  const hint = result.other ? '在本轮已读的第 ' + result.other + ' 行找到了该值。' : '';
  return (emit = send) => {
    const items = [];
    after?.(event => {
      if (event.type === 'workbench_plugin_annotations') items.push(...event.items);
      else emit(event);
    });
    items.push({
      pluginId: 'inkfall.local.reference', pluginName: '工作台 · 引用核对', hookId: 'afterMessage',
      text: detail + hint + '请展开文件回执核对。'
    });
    emit({ type: 'workbench_plugin_annotations', items });
  };
}
