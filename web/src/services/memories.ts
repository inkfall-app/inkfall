/** 记忆（后端 /api/memories，见 docs/design/08-记忆.md）。模型能新增，也能改写合并自己记的非常驻记忆；用户的、常驻的只在这里由用户改删。 */

export type MemoryKind = 'preference' | 'fact' | 'project' | 'environment' | 'other'

export type Memory = {
  id: string
  text: string
  kind: MemoryKind
  /** 常驻：每次对话都带上 */
  pinned: boolean
  createdBy: 'model' | 'user'
  /** 模型记的时候所在的对话 */
  sourceSession: string | null
  createdAt: number
  updatedAt: number
}

export const MEMORY_KINDS: MemoryKind[] = ['preference', 'fact', 'project', 'environment', 'other']

const read = async <T>(response: Response): Promise<T> => {
  if (!response.ok) {
    let message = `${response.status}`
    try {
      message = ((await response.json()) as { error?: string }).error ?? message
    } catch {
      // 非 JSON 错误体
    }
    throw Object.assign(new Error(message), { status: response.status })
  }
  return (await response.json()) as T
}

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})

export const fetchMemories = async (): Promise<Memory[]> =>
  (await read<{ memories: Memory[] }>(await fetch('/api/memories', { cache: 'no-store' }))).memories

export const addMemory = async (text: string, kind: MemoryKind): Promise<Memory> =>
  (await read<{ memory: Memory }>(await fetch('/api/memories', json('POST', { text, kind })))).memory

export const updateMemory = async (
  id: string,
  patch: Partial<Pick<Memory, 'text' | 'kind' | 'pinned'>>
): Promise<Memory> =>
  (
    await read<{ memory: Memory }>(
      await fetch(`/api/memories/${encodeURIComponent(id)}`, json('PATCH', patch))
    )
  ).memory

/** 撤销模型的一次改写；404 没有这次改写，409 之后又被改过（抛出带 status 的错误） */
export const undoMemoryRevision = async (id: string): Promise<void> => {
  await read(await fetch(`/api/memories/revisions/${encodeURIComponent(id)}/undo`, json('POST', {})))
}

/** 删除；已经不在了（404）时抛出带 status 的错误，调用方可以按"已删除"处理 */
export const deleteMemory = async (id: string): Promise<void> => {
  await read(await fetch(`/api/memories/${encodeURIComponent(id)}`, { method: 'DELETE' }))
}
