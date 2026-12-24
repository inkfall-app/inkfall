// 把一行 sh/bash 命令拆成一条条简单命令。只求把「哪个词是程序、哪个词是参数」分清楚，不展开变量，也不运行。
//
// 每条命令：{ words, redirects, upstream, input }
//   words：{ text, leading, nested }。leading 说明开头是展开出来的：'var'（变量）、'sub'（$(…) 或反引号）、'proc'（<(…)）
//   nested：这个词里套着的命令；它们也单独列在结果里
//   upstream：同一条管道里排在前面的命令；input：<<EOF 或 <<< 的正文

const MAX_DEPTH = 8;
const RESERVED = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', '!', '{', '}', 'esac', 'coproc']);
const HEADERS = new Set(['for', 'case', 'select']);
const MAX_PIPE = 20;
const OPERATOR = /(?:&>>|&>|<<<|<<-|<<|<>|<&|>>|>&|>\||[<>])/y;
const VARIABLE = /\$(?:[A-Za-z_]\w*|[0-9?@*#!$-])/y;

export class TooDeep extends Error {}

/** 从左括号后面找到配对的右括号，跳过引号里的内容。 */
function closing(line, start) {
  let depth = 1;
  for (let i = start; i < line.length; i++) {
    const char = line[i];
    if (char === '\\') i++;
    else if (char === "'") {
      const end = line.indexOf("'", i + 1);
      if (end < 0) return line.length;
      i = end;
    } else if (char === '"') {
      for (i++; i < line.length && line[i] !== '"'; i++) if (line[i] === '\\') i++;
    } else if (char === '(') depth++;
    else if (char === ')' && --depth === 0) return i;
  }
  return line.length;
}

export function shellCommands(line, depth = 0) {
  if (depth > MAX_DEPTH) throw new TooDeep();
  const commands = [];
  let words = [];
  let redirects = [];
  let word = null;
  let pending = null; // 等着目标词的重定向
  let upstream = [];
  let last = null;
  let open = 0;
  const heredocs = [];

  const begin = () => (word ??= { text: '', leading: null, nested: [], bare: true });
  const expand = (kind, text, nested = []) => {
    begin();
    if (word.text === '' && !word.leading) word.leading = kind;
    word.text += text;
    word.nested.push(...nested);
  };
  const inner = (text) => {
    const found = shellCommands(text, depth + 1);
    commands.push(...found);
    return found;
  };
  /** 只找文字里的 $(…) 和反引号：heredoc 正文、算术式里用。 */
  const substitutions = (text) => {
    for (let i = 0; i < text.length; i++) {
      if (text[i] === '\\') i++;
      else if (text.startsWith('$(', i) && text[i + 2] !== '(') {
        const end = closing(text, i + 2);
        inner(text.slice(i + 2, end));
        i = end;
      } else if (text[i] === '`') {
        const end = text.indexOf('`', i + 1);
        inner(text.slice(i + 1, end < 0 ? text.length : end));
        i = end < 0 ? text.length : end;
      }
    }
  };
  const endWord = () => {
    if (!word) return;
    if (pending) {
      pending.word = word;
      redirects.push(pending);
      if (pending.op.startsWith('<<') && pending.op !== '<<<') heredocs.push(pending);
      pending = null;
    } else words.push(word);
    word = null;
  };
  const endCommand = ({ piped = false, drop = false } = {}) => {
    endWord();
    pending = null;
    while (words.length && words[0].bare && RESERVED.has(words[0].text)) words.shift();
    if (words.length > 2 && words[0].bare && words[0].text === 'function') words = words.slice(words[2].text === '{' ? 3 : 2); // function f { …
    if (words.length && words[0].bare && HEADERS.has(words[0].text)) {
      words = [];
      last = null;
    }
    // a|b) 是 case 的匹配项：前面用 | 隔开的几个也不是命令
    if (drop) for (const item of upstream) commands.splice(commands.lastIndexOf(item), 1);
    if (!drop && (words.length || redirects.length)) {
      last = { words, redirects, upstream };
      commands.push(last);
    }
    upstream = piped && last ? [...last.upstream, last].slice(-MAX_PIPE) : [];
    words = [];
    redirects = [];
  };
  /** 处理 $ 和反引号，返回最后用掉的位置；不是展开就返回 -1。 */
  const expansion = (i) => {
    if (line[i] === '`') {
      let end = i + 1;
      while (end < line.length && line[end] !== '`') end += line[end] === '\\' ? 2 : 1;
      expand('sub', '$()', inner(line.slice(i + 1, end).replace(/\\([`\\$])/g, '$1')));
      return end;
    }
    if (line.startsWith('$((', i)) {
      const end = closing(line, i + 2);
      expand('var', '$N');
      substitutions(line.slice(i + 3, end));
      return end;
    }
    if (line.startsWith('$(', i)) {
      const end = closing(line, i + 2);
      expand('sub', '$()', inner(line.slice(i + 2, end)));
      return end;
    }
    if (line.startsWith('${', i)) {
      const end = line.indexOf('}', i);
      const stop = end < 0 ? line.length : end;
      const body = line.slice(i + 2, stop);
      expand('var', `$${/^\w+/.exec(body)?.[0] ?? 'N'}`, /\$\(|`/.test(body) ? inner(body.slice(body.search(/\$\(|`/))) : []);
      return stop;
    }
    VARIABLE.lastIndex = i;
    const match = VARIABLE.exec(line);
    if (!match) return -1;
    expand('var', match[0]);
    return i + match[0].length - 1;
  };

  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '\\') {
      if (line[i + 1] !== '\n') {
        begin().text += line[i + 1] ?? '';
        word.bare = false;
      }
      i++;
    } else if (char === "'" || (char === '$' && line[i + 1] === "'")) {
      if (char === '$') i++;
      const end = line.indexOf("'", i + 1);
      begin().text += line.slice(i + 1, end < 0 ? line.length : end);
      word.bare = false;
      i = end < 0 ? line.length : end;
    } else if (char === '"') {
      begin().bare = false;
      for (i++; i < line.length && line[i] !== '"'; i++) {
        if (line[i] === '\\' && '"\\$`\n'.includes(line[i + 1])) {
          i++;
          if (line[i] !== '\n') word.text += line[i];
        } else {
          const end = line[i] === '$' || line[i] === '`' ? expansion(i) : -1;
          if (end >= 0) i = end;
          else word.text += line[i];
        }
      }
    } else if (char === '$' || char === '`') {
      const end = expansion(i);
      if (end >= 0) i = end;
      else begin().text += char;
    } else if ((char === '<' || char === '>') && line[i + 1] === '(') {
      const end = closing(line, i + 2);
      expand('proc', '<()', inner(line.slice(i + 2, end)));
      i = end;
    } else if (char === '<' || char === '>' || (char === '&' && line[i + 1] === '>')) {
      if (word?.bare && /^\d+$/.test(word.text)) word = null; // 2> 里的 2
      endWord();
      OPERATOR.lastIndex = i;
      const op = OPERATOR.exec(line)[0];
      pending = { op, word: null };
      i += op.length - 1;
    } else if (char === '\n') {
      endWord();
      // 管道符后面可以换行
      if (words.length || redirects.length || !upstream.length) endCommand();
      for (const doc of heredocs.splice(0)) {
        const body = [];
        while (i + 1 < line.length) {
          const end = line.indexOf('\n', i + 1);
          const raw = line.slice(i + 1, end < 0 ? line.length : end);
          const text = doc.op === '<<-' ? raw.replace(/^\t+/, '') : raw;
          i = end < 0 ? line.length : end;
          if (text === doc.word.text) break;
          body.push(text);
        }
        doc.body = body.join('\n');
        if (doc.word.bare) substitutions(doc.body); // 结束标记没加引号，正文里的 $(…) 会执行
      }
    } else if (char === ';') endCommand();
    else if (char === '&') {
      endCommand();
      if (line[i + 1] === '&') i++;
    } else if (char === '|') {
      const or = line[i + 1] === '|';
      endCommand({ piped: !or });
      if (or || line[i + 1] === '&') i++;
    } else if (char === '(') {
      endCommand({ piped: upstream.length > 0 && !words.length && !word });
      open++;
    } else if (char === ')') {
      // 没有配对的左括号：case 的匹配项，不是命令
      endCommand({ drop: open === 0 });
      if (open > 0) open--;
    } else if (/\s/.test(char)) endWord();
    else if (char === '#' && !word) {
      const end = line.indexOf('\n', i);
      i = (end < 0 ? line.length : end) - 1;
    } else begin().text += char;
  }
  endCommand();
  return commands;
}
