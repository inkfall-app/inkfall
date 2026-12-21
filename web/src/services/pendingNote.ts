import { create } from 'zustand'

/**
 * 回答进行中发的消息（设计 out/inkfall-frontend/2026-12-20-回答中发消息-design.md）。
 * 每个会话最多一条「待送达」：sending 已交给后端、等模型下一步前收下；queued 等这一轮结束后作为新提问发出。
 * 排队期间再发的话接在同一条后面。每段文字记着自己的 id，后端确认送到哪段就去掉哪段。
 */
export type PendingNote = { id: string; text: string; phase: 'sending' | 'queued' }

// posted：这段已经交给后端（撤不回）；没交出去的才能撤回。整条的阶段由各段算出来
type Part = { id: string; text: string; posted: boolean }
type Stored = { parts: Part[] }

export const usePendingNote = create<{
  bySession: Record<string, PendingNote>
  /** 后端回合编号（x_turn），插话时带上 */
  turns: Record<string, string>
}>(() => ({ bySession: {}, turns: {} }))

const without = <T,>(record: Record<string, T>, key: string): Record<string, T> =>
  Object.fromEntries(Object.entries(record).filter(([id]) => id !== key))

const stored = new Map<string, Stored>()

const view = (item: Stored): PendingNote => ({
  id: item.parts[0].id,
  text: item.parts.map((part) => part.text).join('\n'),
  phase: item.parts.every((part) => part.posted) ? 'sending' : 'queued',
})

const publish = (session: string) => {
  const item = stored.get(session)
  usePendingNote.setState((state) => ({
    bySession: item?.parts.length
      ? { ...state.bySession, [session]: view(item) }
      : without(state.bySession, session),
  }))
}

export const noteTurn = (session: string, turn: string) =>
  usePendingNote.setState((state) => ({ turns: { ...state.turns, [session]: turn } }))

export const clearTurn = (session: string) =>
  usePendingNote.setState((state) => ({ turns: without(state.turns, session) }))

/** 这个会话有没有待送达。有的话新的一段只能排队，不能抢在前面直接送（保持先后顺序） */
export const hasPendingNote = (session: string) => Boolean(stored.get(session)?.parts.length)

/** 加一段。已有待送达时一律排队 */
export const addNote = (session: string, text: string, phase: PendingNote['phase'], id: string): PendingNote => {
  const current = stored.get(session)
  const next: Stored = current
    ? { parts: [...current.parts, { id, text, posted: false }] }
    : { parts: [{ id, text, posted: phase === 'sending' }] }
  stored.set(session, next)
  publish(session)
  return view(next)
}

/** 后端确认送到了这段：去掉它，返回剩下的文字；没剩下返回 null */
export const ackNote = (session: string, id: string): string | null => {
  const current = stored.get(session)
  if (!current) {
    return null
  }
  const parts = current.parts.filter((part) => part.id !== id)
  if (parts.length) {
    stored.set(session, { ...current, parts })
  } else {
    stored.delete(session)
  }
  publish(session)
  return parts.length ? view({ ...current, parts }).text : null
}

/** 这段没送成（409、网络失败）：改成排队。只改编号对得上的那段，迟到的旧响应不碰新回合的 */
export const queueNote = (session: string, id: string) => {
  const current = stored.get(session)
  if (current?.parts.some((part) => part.id === id && part.posted)) {
    stored.set(session, { parts: current.parts.map((part) => (part.id === id ? { ...part, posted: false } : part)) })
    publish(session)
  }
}

/** 撤回：只取走没交给后端的那几段，返回文字；已交出去的留着等送到 */
export const takeQueuedText = (session: string): string | null => {
  const current = stored.get(session)
  const queued = current?.parts.filter((part) => !part.posted) ?? []
  if (!current || !queued.length) {
    return null
  }
  const rest = current.parts.filter((part) => part.posted)
  if (rest.length) {
    stored.set(session, { parts: rest })
  } else {
    stored.delete(session)
  }
  publish(session)
  return queued.map((part) => part.text).join('\n')
}

/** 取走并清空 */
export const takeNote = (session: string): PendingNote | null => {
  const current = stored.get(session)
  if (!current) {
    return null
  }
  stored.delete(session)
  publish(session)
  return view(current)
}

/** 这一轮结束时怎么处理待送达：正常结束就发出；停止或出错退回输入框，让用户自己决定 */
export const settleAction = (
  status: 'done' | 'stopped' | 'error',
  note: PendingNote | null
): 'send' | 'restore' | 'none' => (note ? (status === 'done' ? 'send' : 'restore') : 'none')

/** 把这句交给后端，模型下一次请求前收下。202 算送出；409（没有回答、回合换了、在收尾）和网络失败都算没送出，由调用方改成排队 */
export const postNote = async (session: string, turn: string, id: string, text: string): Promise<boolean> => {
  try {
    const response = await fetch('/api/chat/note', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session, turn, id, text }),
    })
    return response.status === 202
  } catch {
    return false
  }
}

const eventFields = (eventName: string, payload: unknown, type: string): Record<string, unknown> | null =>
  payload !== null && typeof payload === 'object' &&
  (eventName === type || (payload as { type?: unknown }).type === type)
    ? (payload as Record<string, unknown>)
    : null

/** 流里的「已送到」事件 */
export const readUserNoteEvent = (eventName: string, payload: unknown): { id: string; text: string } | null => {
  const fields = eventFields(eventName, payload, 'x_user_note')
  return fields && typeof fields.id === 'string' && fields.id && typeof fields.text === 'string' && fields.text
    ? { id: fields.id, text: fields.text }
    : null
}

/** 流里的回合编号事件 */
export const readTurnEvent = (eventName: string, payload: unknown): string | null => {
  const fields = eventFields(eventName, payload, 'x_turn')
  return fields && typeof fields.turn === 'string' && fields.turn ? fields.turn : null
}
