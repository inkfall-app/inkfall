import { create } from 'zustand'
import type { ToolProgressBuffer } from './toolProgress.js'

/** 只在回复流存续期间使用，不进入会话数据。 */
export const useToolProgress = create<{ replies: ReadonlyMap<string, ToolProgressBuffer> }>(
  () => ({ replies: new Map() })
)

export const publishToolProgress = (replyId: string, buffer: ToolProgressBuffer) =>
  useToolProgress.setState(({ replies }) => ({ replies: new Map(replies).set(replyId, buffer) }))

export const clearToolProgress = (replyId: string) =>
  useToolProgress.setState((state) => {
    if (!state.replies.has(replyId)) {
      return state
    }
    const replies = new Map(state.replies)
    replies.delete(replyId)
    return { replies }
  })
