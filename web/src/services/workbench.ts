import { useEffect } from 'react'
import { create } from 'zustand'
import { bilingual } from '../i18n/index.js'

export type LlamaState = 'stopped' | 'starting' | 'running' | 'external' | 'stopping' | 'error'

export type LlamaParams = {
  model: string
  ctx: number
  cpuMoe: number
  threads: number
}

export type LlamaStatus = {
  state: LlamaState
  ownedByUs: boolean
  pid: number | null
  startedAt: string | null
  lastError: string | null
  /** external 时为 null（不知道外部实例的参数） */
  params: LlamaParams | null
  upstream: string
}

export type VramInfo = {
  totalMiB: number
  usedMiB: number
  freeMiB?: number
  name?: string
}

export type ModelFile = {
  name: string
  path: string
  sizeBytes: number
  mtime: string
  cpuMoeDefault?: number
  /** 按估算推荐的 cpuMoe（只对 MoE 模型）；没有估算或不适用时为 null */
  cpuMoeRecommended?: number | null
}

export type LogLine = {
  seq: number
  ts: string
  stream: 'out' | 'err'
  text: string
}

export type StatusResponse = {
  llama: LlamaStatus
  vram: VramInfo | null
}

/** 后端只返回 lines；下一次增量拉取用最后一行的 seq */
export type LogsResponse = {
  lines: LogLine[]
}

export type StartLlamaParams = Partial<LlamaParams>

/** 字段按 server/ 的实际返回核对过（2026-11-15）：models 为 { dir, models }，logs 为 { lines }。 */
type ModelsResponse = {
  models: ModelFile[]
}

/** 后端当前命中的模型档案（GET /api/profile），界面按 capabilities 决定显示哪些开关 */
export type ProfileInfo = {
  id: string
  capabilities: {
    tools: boolean
    thinking: boolean
    vision: boolean
    search: boolean
    contextLength: number
  }
  /** 上下文长度是本机 Ollama、LM Studio 自己报的 */
  serviceContext?: boolean
}

type WorkbenchStore = {
  status: LlamaStatus | null
  vram: VramInfo | null
  error: string | null
  busy: boolean
  profile: ProfileInfo | null
  routeVersion: number
}

export const useWorkbench = create<WorkbenchStore>(() => ({
  status: null,
  vram: null,
  error: null,
  busy: false,
  profile: null,
  routeVersion: 0,
}))

/** 运行中模型变了（含启动/停止）才重新取模型档案，避免每轮轮询都多一个请求 */
let profileKey: string | undefined
let profileRequest = 0
const refreshProfile = async (llama: LlamaStatus | null, force = false) => {
  const key = `${llama?.state ?? ''}|${llama?.params?.model ?? ''}`
  if (!force && key === profileKey) {
    return
  }
  profileKey = key
  const sequence = ++profileRequest
  try {
    const response = await request('/api/profile')
    const body: unknown = await response.json()
    if (sequence === profileRequest && isRecord(body) && isRecord(body.profile)) {
      useWorkbench.setState({ profile: body.profile as ProfileInfo })
    }
  } catch {
    if (sequence === profileRequest) {
      profileKey = undefined // 下一轮再试
    }
  }
}

/** 发送长对话前核对实际上下文长度；本机 Ollama 没加载模型时会先加载，可能要等一会儿。失败就沿用现有的。 */
export const prepareProfile = async (signal: AbortSignal) => {
  const sequence = ++profileRequest
  try {
    const body: unknown = await (await request('/api/profile?prepare=1', { signal })).json()
    if (sequence === profileRequest && isRecord(body) && isRecord(body.profile)) {
      useWorkbench.setState({ profile: body.profile as ProfileInfo })
    }
  } catch { /* 停止或没连上：由后面的请求处理 */ }
}

export const refreshCurrentProfile = () => refreshProfile(useWorkbench.getState().status, true)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const request = async (path: string, init?: RequestInit): Promise<Response> => {
  const response = await fetch(path, {
    ...init,
    cache: 'no-store',
  })

  if (!response.ok) {
    let message = response.statusText || `HTTP ${response.status}`

    try {
      const body: unknown = await response.json()
      if (isRecord(body) && typeof body.error === 'string') {
        message = body.error
      }
    } catch {
      // 非 JSON 错误响应使用 HTTP 状态文本。
    }

    throw new Error(message)
  }

  return response
}

export const requestJson = async <T>(path: string, init?: RequestInit): Promise<T> => {
  const response = await request(path, init)
  const body: unknown = await response.json()
  return body as T
}

// 手动刷新与共享轮询复用同一个状态请求。
let statusRequest: Promise<StatusResponse> | null = null

export const fetchStatus = (): Promise<StatusResponse> => {
  if (statusRequest) {
    return statusRequest
  }

  const pending = requestJson<StatusResponse>('/api/status')
  statusRequest = pending

  const release = () => {
    if (statusRequest === pending) {
      statusRequest = null
    }
  }

  void pending.then(release, release)
  return pending
}

export const fetchModels = async (): Promise<ModelFile[]> => {
  const response = await requestJson<ModelsResponse>('/api/models')
  return response.models
}

export const fetchLogs = (since: number): Promise<LogsResponse> => {
  const sequence = Number.isSafeInteger(since) && since >= 0 ? since : 0
  return requestJson<LogsResponse>(`/api/llama/logs?since=${sequence}`)
}

// 轮询成功不能覆盖尚未被成功操作清除的启停错误。
let operationError: string | null = null

const runOperation = async (path: string, params?: StartLlamaParams): Promise<void> => {
  if (useWorkbench.getState().busy) {
    throw new Error(bilingual('上一个操作还没完成', 'The previous action is still running'))
  }

  useWorkbench.setState({ busy: true })

  try {
    await request(path, {
      method: 'POST',
      ...(params === undefined
        ? {}
        : {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(params),
          }),
    })

    operationError = null
    useWorkbench.setState({ error: null })
    // 启停后立即刷新一次状态，不等下一轮轮询（绕过最小间隔，但仍合并在途请求）
    try {
      const { llama, vram } = await fetchStatus()
      useWorkbench.setState({ status: llama, vram })
    } catch {
      // 刷新失败交给下一轮轮询
    }
  } catch (cause: unknown) {
    const error = cause instanceof Error ? cause : new Error(String(cause))
    operationError = error.message
    useWorkbench.setState({ error: error.message })
    throw error
  } finally {
    useWorkbench.setState({ busy: false })
  }
}

export const startLlama = (params: StartLlamaParams = {}): Promise<void> =>
  runOperation('/api/llama/start', params)

export const stopLlama = (): Promise<void> => runOperation('/api/llama/stop')

const MIN_POLL_INTERVAL = 2000
const MAX_TIMER_INTERVAL = 2147483647

// 每次挂载持有独立引用，允许多个相同间隔的订阅分别卸载。
const pollingSubscribers = new Map<symbol, number>()

let pollingTimer: ReturnType<typeof setInterval> | null = null
let pollingInterval: number | null = null
let pollingInFlight = false
let pollingGeneration = 0
let lastPollStartedAt = -Infinity

const normalizeInterval = (intervalMs: number): number =>
  Number.isFinite(intervalMs)
    ? Math.min(MAX_TIMER_INTERVAL, Math.max(MIN_POLL_INTERVAL, intervalMs))
    : MIN_POLL_INTERVAL

const pollStatus = async (): Promise<void> => {
  if (pollingSubscribers.size === 0 || pollingInFlight || document.visibilityState === 'hidden') {
    return
  }

  const now = performance.now()

  // 防止重新挂载、切换间隔或恢复可见时绕过最小请求间隔。
  if (now - lastPollStartedAt < MIN_POLL_INTERVAL) {
    return
  }

  pollingInFlight = true
  lastPollStartedAt = now
  const generation = pollingGeneration

  try {
    const response = await fetchStatus()

    if (generation === pollingGeneration && pollingSubscribers.size > 0) {
      useWorkbench.setState({
        status: response.llama,
        vram: response.vram,
        error: operationError,
      })
      void refreshProfile(response.llama)
    }
  } catch (cause: unknown) {
    if (generation === pollingGeneration && pollingSubscribers.size > 0) {
      useWorkbench.setState({
        error: operationError ?? (cause instanceof Error ? cause.message : String(cause)),
      })
    }
  } finally {
    pollingInFlight = false
  }
}

const onVisibilityChange = () => {
  if (document.visibilityState === 'visible') {
    void pollStatus()
  }
}

const updatePollingTimer = () => {
  let nextInterval: number | null = null

  for (const interval of pollingSubscribers.values()) {
    nextInterval = nextInterval === null ? interval : Math.min(nextInterval, interval)
  }

  if (nextInterval === pollingInterval) {
    return
  }

  if (pollingTimer !== null) {
    clearInterval(pollingTimer)
    pollingTimer = null
  }

  pollingInterval = nextInterval

  if (nextInterval !== null) {
    pollingTimer = setInterval(() => {
      void pollStatus()
    }, nextInterval)
  }
}

/**
 * 所有调用方共享一个定时器和一个在途轮询，间隔取当前订阅的最小值。
 * 最后一个订阅卸载后停止调度，并忽略此前在途轮询的结果。
 */
export const useWorkbenchPolling = (intervalMs: number): void => {
  const interval = normalizeInterval(intervalMs)

  useEffect(() => {
    const token = Symbol('workbench-polling')
    const firstSubscriber = pollingSubscribers.size === 0

    pollingSubscribers.set(token, interval)

    if (firstSubscriber) {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }

    updatePollingTimer()

    // 新订阅（如打开弹窗）立即刷新一次；pollStatus 自带最小间隔和在途去重
    void pollStatus()

    return () => {
      pollingSubscribers.delete(token)
      updatePollingTimer()

      if (pollingSubscribers.size === 0) {
        pollingGeneration += 1
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
    }
  }, [interval])
}

export type RouteInfo = {
  route: 'direct' | 'remote'
  /** 外部接口；后端没配置时 configured 为 false，不显示该选项 */
  remote?: {
    configured: boolean
    host: string
    model: string
  }
}

export const fetchRoute = (): Promise<RouteInfo> => requestJson<RouteInfo>('/api/route')

export const invalidateRouteInfo = () =>
  useWorkbench.setState((state) => ({ routeVersion: state.routeVersion + 1 }))

export const setRoute = async (body: {
  route?: RouteInfo['route']
}): Promise<RouteInfo> => {
  const response = await request('/api/route', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const result: unknown = await response.json()
  if (body.route !== undefined) {
    invalidateRouteInfo()
    void refreshCurrentProfile()
  }
  return result as RouteInfo
}
