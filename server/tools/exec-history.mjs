import { commandCallRecord, commandHistoryStatus, validateCommand } from './exec-command.mjs';
import { fileCallRecord } from './exec-files.mjs';
import { cleanWorkbenchLabel } from './untrusted.mjs';

function submittedText(value, label, history) {
  if (history) {
    const placeholder = new RegExp(`^\\[已提交的${label} (?:0|[1-9]\\d{0,9}) 字，回传时省略\\]$`, 'u').exec(value);
    if (placeholder) return placeholder[0];
  }
  let length = 0;
  for (const _ of value) length += 1;
  return `[已提交的${label} ${length} 字，回传时省略]`;
}

export function execCallRecord(name, args) {
  return commandCallRecord(name, args) ?? fileCallRecord(name, args);
}

export function execContinuationInput({ tool, input }, args, history = false) {
  const nested = input.name === tool;
  const requested = nested ? args?.arguments : args;
  if (!requested || typeof requested !== 'object' || Array.isArray(requested)) return input;

  const visible = nested ? input.arguments : input;
  let continuation;
  if (tool === 'run_command') {
    const { program, args: argv, argCount, cwd, timeout_ms, memory_mb } = requested;
    continuation = visible.program === undefined ? {} : { program: visible.program };
    try {
      validateCommand({ program, cwd });
      continuation.program = cleanWorkbenchLabel(program, 1024);
      if (cwd !== undefined) continuation.cwd = cleanWorkbenchLabel(cwd, 1024);
    } catch {
      // 无效的程序或目录沿用工具卡的降级显示，不回传原始路径。
    }
    const count = Array.isArray(argv) ? argv.length : history ? argCount : argv === undefined ? 0 : undefined;
    if (Number.isSafeInteger(count) && count >= 0 && count <= 64) {
      continuation.args = Array.from({ length: count }, (_, index) => `[参数 ${index + 1}，回传时省略]`);
    }
    if (Number.isSafeInteger(timeout_ms)) continuation.timeout_ms = timeout_ms;
    if (Number.isSafeInteger(memory_mb)) continuation.memory_mb = memory_mb;
  } else {
    continuation = visible.path === undefined ? {} : { path: cleanWorkbenchLabel(visible.path, 1024) };
    const fields = tool === 'write_file' ? [['content', '正文']] : [['old_text', '原文'], ['new_text', '新文']];
    for (const [field, label] of fields) {
      if (typeof requested[field] === 'string') continuation[field] = submittedText(requested[field], label, history);
      else if (history) continuation[field] = `[${label}已省略，历史记录未保留字数]`;
    }
  }
  return nested ? { name: tool, arguments: continuation } : continuation;
}

const TERMINAL_STATUS = new Set(['用户拒绝', '审批超时', '已取消', '操作已取消']);

function fileHistoryStatus(content) {
  const written = /^(已新建|已修改) ([^\r\n\u0085\u2028\u2029]{1,1024})（\+(\d{1,7}) −(\d{1,7})）$/u.exec(content);
  const unchanged = /^内容未变化 ([^\r\n\u0085\u2028\u2029]{1,1024})$/u.exec(content);
  const path = written?.[2] ?? unchanged?.[1];
  if (!path || Buffer.byteLength(path) > 1024) return undefined;
  const label = cleanWorkbenchLabel(path, 1024);
  return written ? `${written[1]} ${label}（+${written[3]} −${written[4]}）` : `内容未变化 ${label}`;
}

export function execHistoryStatus(tool, block) {
  const parse = (content) => {
    if (typeof content !== 'string') return undefined;
    if (TERMINAL_STATUS.has(content)) return content;
    return tool === 'run_command' ? commandHistoryStatus(content) : fileHistoryStatus(content);
  };
  return parse(block.x_exec_status) ?? parse(block.content)
    ?? (tool === 'run_command' && Array.isArray(block.x_notes)
      ? parse([block.x_notes[0], block.x_notes.at(-1)].filter((line) => typeof line === 'string').join('\n')) : undefined)
    ?? (block.is_error ? '工具返回错误（详情已省略）' : '历史记录未保留可识别的状态回执');
}

// 只标记服务端构造的存根。请求 JSON 无法提供这个标记。
export const EXEC_HISTORY_RESULT = Symbol('exec history result');
