// 调用审批（设计 10「审批」）：工具循环要调一个需要批准的工具时，在回复流里发一个审批事件，
// 等界面上用户点「允许一次 / 总是允许 / 拒绝」（POST /api/approvals/:id）；5 分钟没答当拒绝。
//
// 流里的事件（前端 client.ts 截下来，不进消息内容）：
//   event: x_approval       { type, id, server, tool, toolTitle, description, input, expiresAt }
//   event: x_approval_done  { type, id, decision }

import { randomBytes } from 'node:crypto';
import { McpInputError } from './store.mjs';

export const DECISIONS = Object.freeze(['once', 'always', 'deny']);
const ELICIT_DECISIONS = ['accept', 'decline', 'cancel'];
const SAMPLE_DECISIONS = ['once', 'deny'];
const KEEPALIVE_MS = 15_000;

export class ApprovalHub {
  constructor({ timeoutMs = 5 * 60_000, elicitationTimeoutMs = 10 * 60_000, samplingTimeoutMs = 5 * 60_000 } = {}) {
    this.timeoutMs = timeoutMs;
    this.elicitationTimeoutMs = elicitationTimeoutMs;
    this.samplingTimeoutMs = samplingTimeoutMs;
    this.pending = new Map(); // id → { info, settle }
  }

  /**
   * 发出审批请求，等用户决定。send(event) 往这次回复的流里写；signal 中止（用户停止回复）= cancelled。
   * 执行提案可以另外提供由后端确定的会话授权范围。
   */
  async request(info, stream) {
    const { decision } = await this.wait('approval', info, stream, {
      timeoutMs: this.timeoutMs, expired: 'timeout', aborted: 'cancelled',
      decisions: [...DECISIONS, ...(info.sessionGrant ? ['allow_session'] : []), ...(info.turnGrant ? ['allow_turn'] : [])]
    });
    return decision;
  }

  elicit(info, stream, validate) {
    return this.wait('elicitation', info, stream, {
      timeoutMs: this.elicitationTimeoutMs, expired: 'cancel', aborted: 'cancel',
      decisions: ELICIT_DECISIONS, validate
    });
  }

  sample(info, stream) {
    return this.wait('sampling', info, stream, {
      timeoutMs: this.samplingTimeoutMs, expired: 'deny', aborted: 'cancel', decisions: SAMPLE_DECISIONS
    });
  }

  wait(type, info, { send, signal, completed, sessionId } = {}, { timeoutMs, expired, aborted, decisions, validate }) {
    const id = `apr_${randomBytes(8).toString('hex')}`;
    const expiresAt = Date.now() + timeoutMs;
    const deadline = performance.now() + timeoutMs;
    const event = { ...info, type: `x_${type}`, id, expiresAt };
    return new Promise((resolve) => {
      let done = false;
      const settle = (decision, content) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearInterval(keepalive);
        signal?.removeEventListener('abort', onAbort);
        completed?.removeEventListener('abort', onComplete);
        this.pending.delete(id);
        safeSend(send, { type: `x_${type}_done`, id, decision });
        resolve(content === undefined ? { decision } : { decision, content });
      };
      const onAbort = () => settle(aborted);
      const onComplete = () => settle('accept');
      const timer = setTimeout(() => settle(expired), timeoutMs);
      // 等待期间流上没有别的数据：发注释行保活，免得中间的代理把连接掐了
      const keepalive = setInterval(() => safeSend(send, null), KEEPALIVE_MS);
      keepalive.unref?.();
      this.pending.set(id, { info: event, settle, decisions, validate, aborted, sessionId, deadline, expired });
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      completed?.addEventListener('abort', onComplete, { once: true });
      safeSend(send, event);
    });
  }

  /** 用户的决定。不认识的编号（已超时、已答过）返回 false。 */
  decide(id, decision, content) {
    const entry = this.pending.get(id);
    const decisions = entry?.decisions ?? [...DECISIONS, 'allow_session', ...ELICIT_DECISIONS];
    if (decision === 'allow_session' && entry?.info.outsideSources?.length && !entry.info.sessionGrant) {
      throw new McpInputError('已读外部资料，本次只能逐次审批');
    }
    if (!decisions.includes(decision)) throw new McpInputError(`decision 只能是 ${decisions.join(' / ')}`);
    if (!entry) return false;
    if (performance.now() >= entry.deadline) {
      entry.settle(entry.expired);
      return false;
    }
    if (decision === 'always' && entry.info.allowAlways === false) throw new McpInputError('这次审批只支持允许一次或拒绝');
    entry.settle(decision, decision === 'accept' ? entry.validate?.(content) : undefined);
    return true;
  }

  cancelForSession(sessionId) {
    for (const entry of this.pending.values()) {
      if (entry.sessionId === sessionId) entry.settle(entry.aborted);
    }
  }

  cancelForServer(serverId) {
    for (const entry of this.pending.values()) {
      if (entry.info.serverId === serverId) entry.settle(entry.aborted);
    }
  }

  /** 还在等的（页面刷新后可以重新显示）。 */
  list() {
    return [...this.pending.values()].map((entry) => entry.info);
  }
}

function safeSend(send, event) {
  try {
    send?.(event);
  } catch {
    // 流已经断了：等超时或中止信号收尾
  }
}

/** 往 SSE 回复里写审批事件；event 为 null 时写保活注释。 */
export function sseSender(res) {
  return (event) => {
    if (res.writableEnded || res.destroyed) return;
    res.write(event === null ? ': waiting for approval\n\n' : `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  };
}
