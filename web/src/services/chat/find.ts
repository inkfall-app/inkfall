import { getVisibleMessages } from './branches.js'
import type { Session } from './types.js'

/** 与后端全文搜索保持一致。正文可分散在多条消息里，思考、工具结果和模板不参与。 */
export const searchTerms = (query: string) => query.trim().split(/\s+/).filter(Boolean).slice(0, 5)

export const findMessages = (session: Session, query: string) => {
  const terms = searchTerms(query).map((term) => term.toLowerCase())
  const visible = new Set(getVisibleMessages(session).map((message) => message.id))
  const hits: { id: string; visible: boolean }[] = []
  for (const message of session.messages) {
    // 回答中用户补充的话是用户说的，拒答轮也算
    const content = message.role === 'user' ? [message.content] : message.blocks.flatMap((block) =>
      block.type === 'x_user_note' ? [block.text]
        : block.type === 'text' && !block.isTemplate && message.stopReason !== 'refusal' ? [block.text] : [])
    if (content.some((text) => {
      const lower = text.toLowerCase()
      return terms.some((term) => lower.includes(term))
    })) {
      hits.push({ id: message.id, visible: visible.has(message.id) })
    }
  }
  return hits
}

/** 沿父链只改通往目标的选择。损坏、缺父或成环的消息树不做修改。 */
export const revealMessage = (session: Session, id: string): Session => {
  if (session.rootMessageId === undefined) {
    return session
  }
  const byId = new Map(session.messages.map((message) => [message.id, message]))
  let node = byId.get(id)
  if (!node) {
    return session
  }
  const path = new Map<string, string>()
  while (node.parentId != null) {
    if (path.has(node.parentId)) {
      return session
    }
    path.set(node.parentId, node.id)
    node = byId.get(node.parentId)
    if (!node) {
      return session
    }
  }
  if (node.role !== 'user' || node.parentId !== null) {
    return session
  }
  return {
    ...session,
    rootMessageId: node.id,
    messages: session.messages.map((message) => {
      const child = path.get(message.id)
      return child && child !== message.selectedChildId ? { ...message, selectedChildId: child } : message
    }),
  }
}

/** 上下键循环选择；首个向上键选择最后一条。 */
export const moveResult = (index: number, length: number, delta: 1 | -1) =>
  length === 0 ? -1 : index < 0 ? (delta > 0 ? 0 : length - 1) : (index + delta + length) % length
