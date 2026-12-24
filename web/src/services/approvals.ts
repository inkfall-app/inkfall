import { create } from 'zustand'
import type { FormSchema, FormValue } from './elicitation.js'
import type { ExecGrantScope } from './tools.js'

/**
 * 工具调用审批（docs/design/10-MCP.md「审批」）：后端在回复流里发 x_approval，等用户点按钮。
 * 这些事件不进消息内容；回复结束（正常、出错、停止）时这次回复的审批一并清掉。
 */

type ToolDecision = 'once' | 'always' | 'allow_session' | 'allow_turn' | 'deny'
export type ElicitationDecision = 'accept' | 'decline' | 'cancel'
type ApprovalDecision = ToolDecision | ElicitationDecision

type ApprovalBase = {
  id: string
  /** MCP 服务的简称 */
  server: string
  expiresAt: number
}

export type FileChange = { path: string; diff: string; added: number; removed: number }
export type SandboxCommandApproval = {
  backend?: undefined
  program: string
  args: string[]
  cwd: string
  timeoutMs: number
  memoryMb: number
  memoryDefaultMb: number
  distro: string
  imported: {
    files: number
    bytes: number
    excluded: Record<'protected' | 'configured' | 'link' | 'nonRegular' | 'unsafe', number>
  }
} & ({ network: 'offline' } | { network: 'packages'; packageHosts: string[] })

/** 信任模式（设计 15 乙）：在 Windows 本机、真实工作区里运行。 */
export type NativeCommandApproval = {
  backend: 'native'
  program: string
  args: string[]
  cwd: string
  timeoutMs: number
  network: 'online'
  viaCmd: boolean
  /** 需要逐次确认的原因（递归删除、git push 等） */
  danger: string[]
}

export type CommandApproval = SandboxCommandApproval | NativeCommandApproval

export type ToolApproval = ApprovalBase & {
  type: 'x_approval'
  /** 工作台自己的确认（不是外部 MCP 服务）：卡片换成工作台的说法 */
  builtin?: boolean
  /** 服务那边的工具原名 */
  tool: string
  toolTitle: string
  /** 服务自己写的说明（可能有引导性文字，只给用户参考） */
  description: string
  /** 模型填的参数 */
  input: unknown
  /** 设为 false 时只显示允许一次和拒绝 */
  allowAlways?: boolean
  session?: string
  fileChange?: FileChange
  fileChanges?: FileChange[]
  directories?: string[]
  skipped?: { path: string; reason: string }[]
  command?: CommandApproval
  /** 读过文件后，模型想打开自己写的网址 */
  webAccess?: { url: string; host: string; redirected: boolean }
  outbound?: { model: string; host: string }
  sessionGrant?: ExecGrantScope
  /** 读过外部资料后，会话授权同时表示「不再因此询问」。resume 是原有授权继续生效 */
  outsideGrant?: 'resume' | 'new'
  /** 读过外部资料后，可以放行这一轮剩下的文件改动 */
  turnGrant?: boolean
  autoApproved: boolean
  /** 放手模式自动允许（设计 2026-12-18-放手模式） */
  release: boolean
  /** 隔离环境里断网、默认内存的命令按设置直接放行（不是会话授权） */
  sandboxAuto?: boolean
  outsideSources: string[]
  outsideRemaining: number
  readWorkspace: boolean
}

type Elicitation = ApprovalBase & { type: 'x_elicitation'; message: string }
export type FormElicitation = Elicitation & {
  mode: 'form'
  schema: FormSchema
  sensitiveWarning: boolean
}
export type UrlElicitation = Elicitation & { mode: 'url'; url: string; host: string }
export type SamplingApproval = ApprovalBase & {
  type: 'x_sampling'
  systemPrompt: string
  messages: { role: 'user' | 'assistant'; content: string }[]
  maxTokens: number
  route: '本地模型' | '外部接口'
}
export type ApprovalRequest = ToolApproval | FormElicitation | UrlElicitation | SamplingApproval

type ApprovalState = {
  items: ApprovalRequest[]
  /** 正在提交的编号 */
  busy: string[]
  /** 提交失败的原因，按编号 */
  errors: Record<string, string>
  grantRevision: number
}

export const useApprovals = create<ApprovalState>(() => ({ items: [], busy: [], errors: {}, grantRevision: 0 }))
const refreshGrants = () => useApprovals.setState(({ grantRevision }) => ({ grantRevision: grantRevision + 1 }))
const isAuto = (item: ApprovalRequest) => item.type === 'x_approval' && item.autoApproved
const isExec = (item: ApprovalRequest | undefined) =>
  item?.type === 'x_approval' && Boolean(item.fileChange || item.fileChanges || item.command || item.webAccess)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const str = (value: unknown) => (typeof value === 'string' ? value : '')
const isFileChange = (value: unknown): value is FileChange =>
  isRecord(value) && typeof value.path === 'string' && typeof value.diff === 'string' &&
  typeof value.added === 'number' && typeof value.removed === 'number'

const isSkipped = (value: unknown): value is { path: string; reason: string } =>
  isRecord(value) && typeof value.path === 'string' && typeof value.reason === 'string'

const readNativeCommand = (value: Record<string, unknown>): NativeCommandApproval | undefined => {
  if (typeof value.program !== 'string' || typeof value.cwd !== 'string' || typeof value.timeoutMs !== 'number' ||
    !Array.isArray(value.args) || !value.args.every((arg) => typeof arg === 'string')) {
    return undefined
  }
  const danger = Array.isArray(value.danger) ? value.danger.filter((item): item is string => typeof item === 'string') : []
  return { backend: 'native', program: value.program, args: value.args as string[], cwd: value.cwd,
    timeoutMs: value.timeoutMs, network: 'online', viaCmd: value.viaCmd === true, danger: danger.slice(0, 16) }
}

const readCommand = (value: unknown): CommandApproval | undefined => {
  if (!isRecord(value)) {
    return undefined
  }
  if (value.backend === 'native') {
    return readNativeCommand(value)
  }
  return isSandboxCommand(value) ? value : undefined
}

const isSandboxCommand = (value: unknown): value is SandboxCommandApproval => {
  if (!isRecord(value) || typeof value.program !== 'string' || typeof value.cwd !== 'string' ||
    typeof value.distro !== 'string' || typeof value.timeoutMs !== 'number' ||
    (value.network !== 'offline' && (value.network !== 'packages' || !Array.isArray(value.packageHosts) ||
      !value.packageHosts.length || value.packageHosts.length > 32 || !value.packageHosts.every((host) => typeof host === 'string'))) ||
    !Array.isArray(value.args) || !value.args.every((arg) => typeof arg === 'string') ||
    !isRecord(value.imported) || typeof value.imported.files !== 'number' ||
    typeof value.imported.bytes !== 'number' || !isRecord(value.imported.excluded)) {
    return false
  }
  const { excluded } = value.imported
  return ['protected', 'configured', 'link', 'nonRegular', 'unsafe'].every((key) => typeof excluded[key] === 'number')
}

const requestTypes = new Set(['x_approval', 'x_elicitation', 'x_sampling'])
const doneTypes = new Set(['x_approval_done', 'x_elicitation_done', 'x_sampling_done'])
let restoring: Promise<void> | undefined
const changedWhileRestoring = new Set<string>()

const remove = (id: string) => {
  if (restoring) {
    changedWhileRestoring.add(id)
  }
  useApprovals.setState((state) => ({
    items: state.items.filter((item) => item.id !== id),
    busy: state.busy.filter((item) => item !== id),
    errors: Object.fromEntries(Object.entries(state.errors).filter(([key]) => key !== id)),
  }))
}

const readApproval = (type: string, payload: Record<string, unknown>): ApprovalRequest | null => {
  const id = str(payload.id)
  if (!id) {
    return null
  }
  const base = {
    id,
    server: str(payload.server),
    expiresAt: typeof payload.expiresAt === 'number' ? payload.expiresAt : Date.now() + 5 * 60_000,
  }
  switch (type) {
    case 'x_approval': {
      const fileChange = isFileChange(payload.fileChange) ? payload.fileChange : undefined
      const fileChanges = Array.isArray(payload.fileChanges) && payload.fileChanges.every(isFileChange)
        ? payload.fileChanges : undefined
      const command = readCommand(payload.command)
      const access = payload.webAccess
      const webAccess = isRecord(access) && typeof access.url === 'string' && typeof access.host === 'string'
        ? { url: access.url, host: access.host, redirected: access.redirected === true } : undefined
      const directories = Array.isArray(payload.directories)
        ? payload.directories.filter((value): value is string => typeof value === 'string').slice(0, 16) : undefined
      const skipped = Array.isArray(payload.skipped) ? payload.skipped.filter(isSkipped) : undefined
      const session = typeof payload.session === 'string' ? payload.session : undefined
      const target = payload.outbound
      const outbound = isRecord(target) && typeof target.model === 'string' && target.model &&
        typeof target.host === 'string' && target.host ? { model: target.model, host: target.host } : undefined
      if (target !== undefined && !outbound) {
        return null
      }
      if ((payload.command || payload.fileChanges || payload.fileChange) &&
        (!session || (!fileChange && !fileChanges && !command))) {
        return null
      }
      const scope = payload.sessionGrant
      const sessionGrant: ExecGrantScope | undefined = isRecord(scope) && (scope.kind === 'directory' || scope.kind === 'program' || scope.kind === 'site') &&
        Array.isArray(scope.values) && scope.values.every((value) => typeof value === 'string')
        ? { kind: scope.kind, values: scope.values as string[], packages: scope.packages === true, native: scope.native === true }
        : undefined
      return {
        ...base,
        type,
        tool: str(payload.tool),
        toolTitle: str(payload.toolTitle),
        description: str(payload.description),
        input: payload.input ?? {},
        allowAlways: !fileChange && !fileChanges && !command && payload.allowAlways !== false,
        ...(payload.builtin === true ? { builtin: true } : {}),
        session,
        fileChange,
        fileChanges,
        directories,
        skipped,
        command,
        ...(webAccess ? { webAccess } : {}),
        outbound,
        sessionGrant,
        ...(payload.outsideGrant === 'resume' || payload.outsideGrant === 'new' ? { outsideGrant: payload.outsideGrant } : {}),
        ...(payload.turnGrant === true ? { turnGrant: true } : {}),
        autoApproved: payload.autoApproved === true,
        release: payload.release === true,
        ...(payload.sandboxAuto === true ? { sandboxAuto: true } : {}),
        outsideSources: Array.isArray(payload.outsideSources)
          ? payload.outsideSources.filter((value): value is string => typeof value === 'string').slice(0, 5) : [],
        outsideRemaining: typeof payload.outsideRemaining === 'number' ? payload.outsideRemaining : 0,
        readWorkspace: payload.readWorkspace === true,
      }
    }
    case 'x_elicitation': {
      const message = str(payload.message)
      if (payload.mode === 'form' && isRecord(payload.schema) &&
        isRecord(payload.schema.properties) && Array.isArray(payload.schema.required)) {
        return {
          ...base, type, message, mode: 'form',
          schema: payload.schema as FormSchema,
          sensitiveWarning: payload.sensitiveWarning === true,
        }
      }
      if (payload.mode === 'url' && typeof payload.url === 'string') {
        try {
          const url = new URL(payload.url)
          if (url.protocol === 'https:' ||
            (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
            return { ...base, type, message, mode: 'url', url: payload.url, host: url.host }
          }
        } catch {
          return null
        }
      }
      return null
    }
    case 'x_sampling':
      if ((payload.route !== '本地模型' && payload.route !== '外部接口') ||
        typeof payload.maxTokens !== 'number' || !Array.isArray(payload.messages)) {
        return null
      }
      return {
        ...base, type, route: payload.route, maxTokens: payload.maxTokens,
        systemPrompt: str(payload.systemPrompt),
        messages: payload.messages.filter((message): message is SamplingApproval['messages'][number] =>
          isRecord(message) && (message.role === 'user' || message.role === 'assistant') &&
          typeof message.content === 'string'
        ),
      }
    default:
      return null
  }
}

/** 页面打开或重新聚焦时补回还在等待的卡片。请求期间收到的流事件和决定优先。 */
export const restoreApprovals = (): Promise<void> => {
  restoring ??= fetch('/api/approvals', { cache: 'no-store' })
    .then(async (response) => {
      if (!response.ok) {
        return
      }
      const data: unknown = await response.json()
      if (!isRecord(data) || !Array.isArray(data.approvals)) {
        return
      }
      const snapshot = new Map<string, ApprovalRequest>()
      for (const payload of data.approvals) {
        if (isRecord(payload) && !changedWhileRestoring.has(str(payload.id))) {
          const item = readApproval(str(payload.type), payload)
          if (item && item.expiresAt > Date.now()) {
            snapshot.set(item.id, item)
          }
        }
      }
      useApprovals.setState(({ items, busy, errors }) => {
        const next = items.filter((item) => isAuto(item) || snapshot.delete(item.id) || changedWhileRestoring.has(item.id))
        next.push(...snapshot.values())
        const ids = new Set(next.map(({ id }) => id))
        return {
          items: next,
          busy: busy.filter((id) => ids.has(id)),
          errors: Object.fromEntries(Object.entries(errors).filter(([id]) => ids.has(id))),
        }
      })
    })
    .catch(() => {})
    .finally(() => {
      changedWhileRestoring.clear()
      restoring = undefined
    })
  return restoring
}

/**
 * 流里的审批事件。是审批事件就处理并返回 true（调用方跳过它）；seen 记下这次回复出现过的编号。
 */
export const handleApprovalEvent = (
  eventName: string,
  payload: unknown,
  seen: Set<string>
): boolean => {
  if (!isRecord(payload)) {
    return false
  }
  const type = requestTypes.has(eventName) || doneTypes.has(eventName) ? eventName : str(payload.type)
  if (!requestTypes.has(type) && !doneTypes.has(type)) {
    return false
  }
  const id = str(payload.id)
  if (!id) {
    return true
  }
  if (doneTypes.has(type)) {
    const item = useApprovals.getState().items.find((item) => item.id === id)
    remove(id)
    if (isExec(item)) {
      refreshGrants()
    }
    return true
  }
  const item = readApproval(type, payload)
  if (item) {
    if (!isAuto(item)) {
      seen.add(id)
    }
    if (restoring) {
      changedWhileRestoring.add(id)
    }
    useApprovals.setState(({ items }) => ({
      items: items.some((existing) => existing.id === id) ? items : [...items, item],
    }))
  }
  return true
}

/** 回复结束：这次回复的审批都作废（后端那边已经按取消处理）。 */
export const clearApprovals = (ids: Iterable<string>) => {
  for (const id of ids) {
    remove(id)
  }
}

export const clearAutoApprovals = (session: string | undefined) => {
  useApprovals.setState(({ items }) => ({
    items: items.filter((item) => item.type !== 'x_approval' || !item.autoApproved || item.session !== session),
  }))
}

/** 提交用户的决定。恢复的卡片也能在请求成功时关闭。 */
export const decideApproval = async (
  id: string,
  decision: ApprovalDecision,
  content?: Record<string, FormValue>
) => {
  const { busy, items } = useApprovals.getState()
  const item = items.find((item) => item.id === id)
  if (busy.includes(id) || !item) {
    return
  }
  useApprovals.setState((state) => ({
    busy: [...state.busy, id],
    errors: { ...state.errors, [id]: '' },
  }))
  try {
    const response = await fetch(`/api/approvals/${encodeURIComponent(id)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision, content }),
    })
    if (response.status === 404) {
      // 已经超时或答过了：卡片没用了
      remove(id)
      return
    }
    if (!response.ok) {
      let message = `${response.status}`
      try {
        message = ((await response.json()) as { error?: string }).error ?? message
      } catch {
        // 非 JSON 错误体
      }
      throw new Error(message)
    }
    remove(id)
    if (isExec(item)) {
      refreshGrants()
    }
  } catch (error) {
    useApprovals.setState((state) => state.items.some((item) => item.id === id) ? ({
      busy: state.busy.filter((item) => item !== id),
      errors: { ...state.errors, [id]: error instanceof Error ? error.message : String(error) },
    }) : state)
  }
}
