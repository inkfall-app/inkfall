// 模式随请求发送。切入只读时，也撤销已到达后端的同会话旧请求的受限能力。
export class ChatModeGate {
  constructor(approvals, revokeGrants) {
    this.approvals = approvals;
    this.revokeGrants = revokeGrants;
    this.turns = new Set();
    this.readOnlySessions = new Set();
    this.remoteExecDisabled = new Set();
  }

  begin() {
    const turn = {
      sessionId: undefined, controller: new AbortController(), revoked: new Set(),
      remoteExec: new AbortController(), remoteRevoked: new Set()
    };
    this.turns.add(turn);
    return {
      signal: turn.controller.signal,
      remoteExecSignal: turn.remoteExec.signal,
      bind: (sessionId, readOnly, execRemote = false) => {
        turn.sessionId = sessionId;
        if (readOnly) this.enterReadOnly(sessionId);
        if (sessionId && !execRemote) this.revokeGrants?.(sessionId, { remoteOnly: true });
        if (readOnly || this.readOnlySessions.has(sessionId) || turn.revoked.has(sessionId)) turn.controller.abort();
        turn.revoked.clear();
        if (!execRemote || this.remoteExecDisabled.has(sessionId) || turn.remoteRevoked.has(sessionId)) {
          turn.remoteExec.abort();
        }
        turn.remoteRevoked.clear();
      },
      dispose: () => this.turns.delete(turn)
    };
  }

  setExecRemote(sessionId, enabled) {
    this.revokeGrants?.(sessionId);
    if (enabled) {
      this.remoteExecDisabled.delete(sessionId);
    } else {
      this.remoteExecDisabled.add(sessionId);
      for (const turn of this.turns) {
        if (turn.sessionId === sessionId) turn.remoteExec.abort();
        else if (turn.sessionId === undefined) turn.remoteRevoked.add(sessionId);
      }
    }
  }

  revokeRemoteExec() {
    for (const turn of this.turns) turn.remoteExec.abort();
  }

  setReadOnly(sessionId, readOnly) {
    if (readOnly) {
      this.readOnlySessions.add(sessionId);
      this.enterReadOnly(sessionId);
    } else {
      this.readOnlySessions.delete(sessionId);
    }
  }

  enterReadOnly(sessionId) {
    if (!sessionId) return;
    this.revokeGrants?.(sessionId);
    for (const turn of this.turns) {
      if (turn.sessionId === sessionId) turn.controller.abort();
      // 还在读取正文的请求此刻没有会话编号，等 bind 时核对。
      else if (turn.sessionId === undefined) turn.revoked.add(sessionId);
    }
    this.approvals?.cancelForSession(sessionId);
  }
}
