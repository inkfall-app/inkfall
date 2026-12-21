/** 工具调用日志（后端 /api/toolcalls，落盘最近 1000 条；见 docs/design/05-工具循环.md 第 5 步）。 */

export type ToolLogEntry = {
  id: number
  at: number
  sessionId: string | null
  /** call：工具调用；stop：工具循环被掐断；hook：插件钩子 */
  kind: 'call' | 'stop' | 'hook' | 'auto-approved'
  name: string
  /** 合法 JSON 时是对象，否则是模型给的原文 */
  args: unknown
  isError: boolean
  elapsedMs: number | null
  result: string
}

export const fetchToolLog = async (limit = 50): Promise<ToolLogEntry[]> => {
  const response = await fetch(`/api/toolcalls?limit=${limit}`, { cache: 'no-store' })
  if (!response.ok) {
    let message = `${response.status}`
    try {
      message = ((await response.json()) as { error?: string }).error ?? message
    } catch {
      // 非 JSON 错误体
    }
    throw new Error(message)
  }
  return ((await response.json()) as { items: ToolLogEntry[] }).items
}
