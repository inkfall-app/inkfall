import type { LlamaState } from './workbench.js'

/** 语义检索的嵌入模型（后端 /api/embed/*，见 docs/design/07-语义检索.md）。 */

export type EmbedStatus = {
  embed: {
    state: LlamaState
    configured: boolean
    ownedByUs: boolean
    lastError: string | null
  }
  index: {
    /** 聊天记录切成的块数 */
    total: number
    /** 已用当前嵌入模型算好向量的块数 */
    done: number
    indexing: boolean
    lastError: string | null
  }
}

const read = async <T>(response: Response): Promise<T> => {
  if (!response.ok) {
    let message = `${response.status}`
    try {
      message = ((await response.json()) as { error?: string }).error ?? message
    } catch {
      // 非 JSON 错误体
    }
    throw new Error(message)
  }
  return (await response.json()) as T
}

export const fetchEmbedStatus = async (): Promise<EmbedStatus> =>
  read<EmbedStatus>(await fetch('/api/embed/status', { cache: 'no-store' }))

export const startEmbed = async (): Promise<void> => {
  await read(await fetch('/api/embed/start', { method: 'POST' }))
}

export const stopEmbed = async (): Promise<void> => {
  await read(await fetch('/api/embed/stop', { method: 'POST' }))
}
