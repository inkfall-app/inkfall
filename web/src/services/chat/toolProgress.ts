export type ToolProgress = { toolCallId: string; progress: number; total?: number; message?: string }
export type ToolProgressBuffer = ReadonlyMap<string, ToolProgress | null>

export const readToolProgress = (eventName: string, payload: unknown): ToolProgress | undefined => {
  if (!payload || typeof payload !== 'object') {
    return undefined
  }
  const { type, toolCallId, progress, total, message } = payload as Record<string, unknown>
  if ((eventName !== 'x_tool_progress' && type !== 'x_tool_progress') ||
    typeof toolCallId !== 'string' || !toolCallId || typeof progress !== 'number' ||
    !Number.isFinite(progress)) {
    return undefined
  }
  return {
    toolCallId,
    progress,
    total: typeof total === 'number' && Number.isFinite(total) && total > 0 ? total : undefined,
    message: typeof message === 'string' ? message : undefined,
  }
}

/** null 标记已收到结果，忽略迟到的进度。调用块尚未到达也可以先存进度。 */
export const updateToolProgress = (
  buffer: ToolProgressBuffer,
  toolCallId: string,
  progress: ToolProgress | null
): ToolProgressBuffer =>
  buffer.get(toolCallId) === null ? buffer : new Map(buffer).set(toolCallId, progress)
