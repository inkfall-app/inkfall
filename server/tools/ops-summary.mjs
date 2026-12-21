// 本轮操作摘要（设计 out/inkfall-frontend/2026-12-19-本轮操作摘要-design.md）。
// 只依据工具回执，回答结束时列在回复下方：改了什么、哪些没做、为什么。不额外调用模型，也不去读文件核验。
import { cleanWorkbenchLabel } from './untrusted.mjs';

export const OPS_ANNOTATION = 'inkfall.ops';
const MAX_LINES = 30;
// 命令改动的文件：每条命令下面最多列这么多个，其余看工具卡
const MAX_CHANGES = 5;
const FILE_OK = /^(已新建|已修改|内容未变化) /u;
const REASONS = new Map([
  ['用户拒绝', '你拒绝了授权'],
  ['审批超时', '审批超时，没有执行'],
  ['已取消', '已取消'],
  ['操作已取消', '已取消'],
]);

const slash = (text) => String(text).replaceAll('\\', '/');

function targetOf({ tool, input }) {
  const args = input?.name === tool && input.arguments ? input.arguments : input ?? {};
  const raw = tool === 'run_command' ? args.program : args.path;
  return typeof raw === 'string' && raw ? cleanWorkbenchLabel(raw, 200) : tool;
}

/** 一轮里的改动类操作：文件按「工具 + 目标」记下每次尝试，命令每次一项 */
export function createOpsLog() {
  const items = new Map();
  return {
    items,
    /** record：execCallRecord 的结果；status：x_exec_status；content：原始回执（报错时取第一行作原因） */
    note(record, status, isError, content = '') {
      if (!record?.tool) return;
      const target = targetOf(record);
      // 文件操作按目标合并（重试算同一项）；命令每次单独一项，同一程序前后几次的拒绝、失败都要看得到
      const key = record.tool === 'run_command' ? `run_command\u0000${items.size}` : `${record.tool}\u0000${target}`;
      const item = items.get(key) ?? { tool: record.tool, target, attempts: [] };
      item.attempts.push({ status: typeof status === 'string' ? status : '', isError: Boolean(isError), content: String(content ?? '') });
      items.set(key, item);
    }
  };
}

function reasonOf({ status, content }) {
  if (REASONS.has(status)) return REASONS.get(status);
  const first = (content || status).split('\n').map((line) => line.trim()).find(Boolean) ?? '执行失败';
  return first.length > 80 ? `${first.slice(0, 80)}…` : first;
}

function lineOf({ tool, target, attempts }) {
  const last = attempts.at(-1);
  const retried = attempts.length > 1 && attempts.slice(0, -1).some((a) => a.isError);
  if (tool === 'run_command') {
    const [status, changes, ...listed] = last.status.split('\n');
    const ran = /^(已退出（退出码 (\d+)）|被信号终止|运行超时|内存超限)/u.exec(status ?? '');
    if (ran && !REASONS.has(status)) {
      const state = status.replace(/，\d+ ms$/u, '');
      const counted = /^改动 \d+ 项$/u.test(changes ?? '');
      const files = counted ? listed.filter((line) => line.includes(' · ')) : [];
      const hidden = Number(/^其余 (\d+) 项未在回执展开$/u.exec(listed.at(-1) ?? '')?.[1] ?? 0);
      const rest = Math.max(0, files.length - MAX_CHANGES) + hidden;
      const extra = [...files.slice(0, MAX_CHANGES).map((line) => `　${line}`), ...(rest ? [`　其余 ${rest} 项见工具卡`] : [])];
      const changedCount = counted ? Number(/\d+/u.exec(changes)[0]) : 0;
      return { ok: true, changed: changedCount > 0, failed: ran[2] !== '0',
        text: `运行 ${target}：${state}${counted ? `，${changes}` : ''}${ran[2] === '0' ? ' · 产物未核验' : ''}`, extra };
    }
    return { ok: false, text: `${target} 未运行：${reasonOf(last)}` };
  }
  if (!last.isError && FILE_OK.test(last.status)) {
    return { ok: true, changed: !last.status.startsWith('内容未变化'), text: `${last.status}${retried ? ` · 第 ${attempts.length} 次尝试成功` : ''}` };
  }
  return { ok: false, text: `${target} 未${tool === 'edit_file' ? '修改' : '写入'}：${reasonOf(last)}` };
}

/** 返回摘要的各行；这一轮没有改动类操作时返回 null。release：放手模式自动批准的描述（describeApproval） */
export function summarizeOps(log, release = []) {
  if (!log.items.size && !release.length) return null;
  const left = new Set(release);
  const entries = [];
  let changed = false;
  for (const item of log.items.values()) {
    const { ok, changed: did, failed, text, extra } = lineOf(item);
    changed ||= Boolean(did);
    const tag = ok && [...left].find((r) => slash(r) === slash(`${item.tool} ${item.target}`) ||
      (item.tool === 'run_command' && r.startsWith(`run_command ${item.target}`)));
    if (tag) left.delete(tag);
    entries.push({ bad: !ok || Boolean(failed), lines: [tag ? `${text} · 放手自动批准` : text, ...(extra ?? [])] });
  }
  for (const rest of left) entries.push({ bad: false, lines: [`放手自动批准：${rest}`] });
  // 放不下时，没做成的（拒绝、失败）排前面，免得被截掉
  const total = entries.reduce((sum, entry) => sum + entry.lines.length, 0);
  const ordered = total > MAX_LINES ? [...entries.filter((e) => e.bad), ...entries.filter((e) => !e.bad)] : entries;
  const lines = ordered.flatMap((entry) => entry.lines);
  const shown = lines.slice(0, MAX_LINES);
  if (lines.length > MAX_LINES) shown.push(`另有 ${lines.length - MAX_LINES} 项`);
  if (changed || left.size) shown.push('需要时可用「撤销文件改动」撤回。');
  return shown;
}
