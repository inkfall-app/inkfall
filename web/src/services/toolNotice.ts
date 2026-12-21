import { create } from 'zustand'

/**
 * 工具次数到点提示（设计 out/inkfall-frontend/2026-12-19-模型提议固定任务-design.md 甲）：
 * 后端每到 64 次发一次 x_tool_notice，不截断；用户可以点暂停，模型收尾后给出「继续」。
 */
// turn：后端回合编号，暂停时带回去，免得迟到的请求暂停了下一次回答
export type ToolNotice = { count: number; turn?: string; pausing: boolean }

export const useToolNotice = create<{ bySession: Record<string, ToolNotice> }>(() => ({ bySession: {} }))

const set = (session: string, value: ToolNotice | undefined) =>
  useToolNotice.setState((state) => ({
    bySession: value
      ? { ...state.bySession, [session]: value }
      : Object.fromEntries(Object.entries(state.bySession).filter(([key]) => key !== session)),
  }))

/** 流里的提示事件：返回次数和回合编号；不是提示事件返回 null */
export const readToolNotice = (eventName: string, payload: unknown): { count: number; turn?: string } | null => {
  if (payload === null || typeof payload !== 'object') {
    return null
  }
  const { type, count, turn } = payload as { type?: unknown; count?: unknown; turn?: unknown }
  if (eventName !== 'x_tool_notice' && type !== 'x_tool_notice') {
    return null
  }
  if (!Number.isSafeInteger(count) || (count as number) <= 0) {
    return null
  }
  return typeof turn === 'string' && turn ? { count: count as number, turn } : { count: count as number }
}

export const noteToolNotice = (session: string | undefined, notice: { count: number; turn?: string }) => {
  if (session) {
    const current = useToolNotice.getState().bySession[session]
    set(session, { ...notice, pausing: current?.turn === notice.turn ? current.pausing : false })
  }
}

/** 回答结束（正常、出错或停止）时清掉 */
export const clearToolNotice = (session: string | undefined) => {
  if (session && useToolNotice.getState().bySession[session]) {
    set(session, undefined)
  }
}

export const pauseTools = async (session: string) => {
  const current = useToolNotice.getState().bySession[session]
  if (current) {
    set(session, { ...current, pausing: true })
  }
  // 失败时把按钮恢复成可点；只恢复同一回合的，提示已换成新回答就不动
  const release = () => {
    const latest = useToolNotice.getState().bySession[session]
    if (latest && latest.turn === current?.turn) {
      set(session, { ...latest, pausing: false })
    }
  }
  let response: Response
  try {
    response = await fetch('/api/chat/pause', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(current?.turn ? { session, turn: current.turn } : { session }),
    })
  } catch (failure) {
    release()
    throw failure
  }
  if (!response.ok && response.status !== 409) {
    release()
    const json = await response.json().catch(() => null)
    throw new Error(typeof json?.error === 'string' ? json.error : `HTTP ${response.status}`)
  }
}
