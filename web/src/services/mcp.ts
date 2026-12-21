/**
 * MCP 服务管理（后端 /api/mcp/*，见 docs/design/10-MCP.md）。
 * 服务的环境变量、请求头可能是密钥：后端只回名字（envKeys / headerKeys），不回值。
 */

import { create } from 'zustand'

export type McpTransport = 'stdio' | 'http'
export type McpActiveTransport = 'stdio' | 'streamable-http' | 'sse'

export type McpAuth = 'none' | 'needs_login' | 'needs_client' | 'logged_in'
export type McpOAuthClient = { clientId?: string; clientSecret?: string; scopes?: string[] }
export type McpOAuthPatch = Omit<McpOAuthClient, 'clientId' | 'clientSecret'> & {
  clientId?: string | null
  clientSecret?: string | null
}
export type McpOAuthStart =
  | { authorizationUrl: string }
  | { auth: 'needs_client'; authError?: string; error: string; redirectUri: string }

/** review 新出现待看 / enabled / disabled / changed 说明或参数变了，已自动停用，待确认 */
export type McpToolState = 'review' | 'enabled' | 'disabled' | 'changed'

/** ask 每次调用前问用户 / always 总是允许 */
export type McpApproval = 'ask' | 'always'

export type McpTool = {
  serverId: string
  /** 服务那边的原名 */
  name: string
  title: string
  /** 服务自己写的说明（外部内容，可能有引导模型的文字） */
  description: string
  inputSchema: unknown
  annotations: Record<string, unknown>
  hash: string
  state: McpToolState
  approval: McpApproval
  /** state 为 changed 时：用户之前确认过的那一版 */
  previous: { title: string; description: string; inputSchema: unknown; wasEnabled: boolean } | null
  updatedAt: number
}

export type McpServerState = 'stopped' | 'connecting' | 'ready' | 'error' | 'needs_login' | 'needs_client'

export type McpServerStatus = {
  state: McpServerState
  auth: McpAuth
  authError?: string
  authScopes?: string[]
  expiresAt?: number
  transport: McpActiveTransport | null
  /** 最近一次连接失败的原因 */
  error: string
  /** modern = 2026-07-28 起的新版协议；legacy = 要 initialize 握手的旧版 */
  era: 'modern' | 'legacy' | null
  protocolVersion: string | null
  serverInfo: { name: string; version: string; title?: string } | null
  instructions: string
  /** 启动命令的警告（批处理文件、包没写版本号等） */
  warnings: string[]
  contentVersion: number
}

export type McpServer = {
  id: string
  /** 简称：小写字母和数字，最长 12，是工具名前缀 mcp_<简称>_ */
  alias: string
  transport: McpTransport
  command: string
  args: string[]
  cwd: string
  url: string
  enabled: boolean
  /** 走外部接口时给不给这个服务的工具（还要设置 → 工具里的全局开关） */
  onRemote: boolean
  envKeys: string[]
  headerKeys: string[]
  ownerPlugin?: string
  ownerPluginName?: string
  ownerServiceName?: string
  pluginLocked?: boolean
  requiredEnvKeys?: string[]
  requiredHeaderKeys?: string[]
  fixedOAuthClient?: boolean
  oauth?: { clientId: string | null; hasClientSecret: boolean; scopes: string[] }
  createdAt: number
  updatedAt: number
  status: McpServerStatus
  tools: McpTool[]
}

/** 配置更新和服务端内容通知都能使目录失效。 */
export const mcpCatalogVersion = (server: McpServer) =>
  `${server.updatedAt}:${server.status.contentVersion}`

/** 添加服务时提交的内容。env / headers 的值只在这里出现，之后后端不再回给前端 */
export type McpServerInput =
  | {
      alias: string
      transport: 'stdio'
      command: string
      args: string[]
      cwd?: string
      env?: Record<string, string>
      enabled?: boolean
      onRemote?: boolean
    }
  | {
      alias: string
      transport: 'http'
      url: string
      headers?: Record<string, string>
      oauth?: McpOAuthClient
      enabled?: boolean
      onRemote?: boolean
    }

/** 修改：只含要改的项；env / headers 里值为 null 表示删掉这一项，没提到的保持不变 */
export type McpServerPatch = Partial<{
  alias: string
  command: string
  args: string[]
  cwd: string
  env: Record<string, string | null>
  url: string
  headers: Record<string, string | null>
  oauth: McpOAuthPatch
  previewToken: string
  enabled: boolean
  onRemote: boolean
}>

/** 添加前的确认信息（不保存） */
export type McpPreview =
  | {
      transport: 'stdio'
      alias: string
      /** 用户写的命令 */
      display: string
      /** 真正会执行的程序和参数（npx 会变成当前 node + npx-cli.js，.cmd 会变成 cmd.exe） */
      file: string
      args: string[]
      cwd: string
      envKeys: string[]
      warnings: string[]
    }
  | {
      transport: 'http'
      alias: string
      /** 不含查询串（可能带令牌） */
      url: string
      headerKeys: string[]
      warnings: string[]
    }

export type McpEnablePreview = McpPreview & { previewToken: string }

/** 连接并拉工具的结果；ok 为 false 时服务照样加上了，error 是原因 */
export type McpRefresh =
  | {
      ok: true
      count: number
      /** 不合规被剔除的工具 */
      rejected: { name: string; reason: string }[]
      summary?: { added: string[]; changed: string[]; removed: string[] }
    }
  | { ok: false; error: string }

export type McpLogLine = { at: number; stream: string; text: string }

export type McpResource = {
  name: string
  title?: string
  description?: string
  uri: string
  mimeType?: string
  size?: number
}

export type McpResourceTemplate = Omit<McpResource, 'uri' | 'size'> & { uriTemplate: string }

export type McpResourceCatalog = { resources: McpResource[]; templates: McpResourceTemplate[] }

export type McpPrompt = {
  name: string
  title?: string
  description?: string
  arguments: { name: string; description?: string; required: boolean }[]
}

type McpText = { text: string; truncated: boolean }

export const mcpErrorMessage = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause)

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

const send = (method: string, body?: unknown): RequestInit => ({
  method,
  ...(body === undefined
    ? {}
    : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
})

const serverPath = (id: string) => `/api/mcp/servers/${encodeURIComponent(id)}`

export const useMcpServers = create<{ servers: McpServer[] }>(() => ({ servers: [] }))

let serverListVersion = 0
let publishedServerListVersion = 0

export const fetchMcpServers = async (signal?: AbortSignal): Promise<McpServer[]> => {
  const version = ++serverListVersion
  const { servers } = await read<{ servers: McpServer[] }>(
    await fetch('/api/mcp', { cache: 'no-store', signal })
  )
  if (!signal?.aborted && version > publishedServerListVersion) {
    publishedServerListVersion = version
    useMcpServers.setState({ servers })
  }
  return servers
}

const publishMcpServer = (id: string, server?: McpServer) => {
  publishedServerListVersion = ++serverListVersion
  useMcpServers.setState(({ servers }) => ({
    servers: servers.some((entry) => entry.id === id)
      ? servers.flatMap((entry) => (entry.id !== id ? [entry] : server ? [server] : []))
      : server ? [...servers, server] : servers,
  }))
}

export const previewMcpServer = async (input: McpServerInput): Promise<McpPreview> =>
  read<McpPreview>(await fetch('/api/mcp/preview', send('POST', input)))

export const previewMcpEnable = async (serverId: string): Promise<McpEnablePreview> =>
  read<McpEnablePreview>(await fetch('/api/mcp/preview', send('POST', { serverId })))

/** 添加后后端会马上连一次、拉工具（工具都是待审） */
export const addMcpServer = async (
  input: McpServerInput
): Promise<{ server: McpServer; refresh: McpRefresh }> => {
  const result = await read<{ server: McpServer; refresh: McpRefresh }>(
    await fetch('/api/mcp/servers', send('POST', input))
  )
  publishMcpServer(result.server.id, result.server)
  return result
}

export const updateMcpServer = async (id: string, patch: McpServerPatch): Promise<McpServer> => {
  const { server } = await read<{ server: McpServer }>(
    await fetch(serverPath(id), send('PATCH', patch))
  )
  publishMcpServer(id, server)
  return server
}

export const startMcpOAuth = async (id: string, signal: AbortSignal): Promise<McpOAuthStart> => {
  const response = await fetch(`${serverPath(id)}/oauth/start`, { ...send('POST'), signal })
  if (response.status === 409) {
    return (await response.json()) as Extract<McpOAuthStart, { auth: 'needs_client' }>
  }
  return read<{ authorizationUrl: string }>(response)
}

export const logoutMcpOAuth = async (id: string, forgetClient: boolean): Promise<McpServer> => {
  const { server } = await read<{ server: McpServer }>(
    await fetch(`${serverPath(id)}/oauth/logout`, send('POST', { forgetClient }))
  )
  publishMcpServer(id, server)
  return server
}

export const deleteMcpServer = async (id: string): Promise<void> => {
  await read(await fetch(serverPath(id), send('DELETE')))
  publishMcpServer(id)
}

/** 连上、重新拉工具 */
export const refreshMcpServer = async (
  id: string
): Promise<{ server: McpServer; refresh: McpRefresh }> => {
  const result = await read<{ server: McpServer; refresh: McpRefresh }>(
    await fetch(`${serverPath(id)}/refresh`, send('POST'))
  )
  publishMcpServer(id, result.server)
  return result
}

/** 断开（本机服务就是关进程） */
export const stopMcpServer = async (id: string): Promise<McpServer> => {
  const { server } = await read<{ server: McpServer }>(
    await fetch(`${serverPath(id)}/stop`, send('POST'))
  )
  publishMcpServer(id, server)
  return server
}

export const fetchMcpLogs = async (id: string): Promise<McpLogLine[]> =>
  (
    await read<{ lines: McpLogLine[] }>(
      await fetch(`${serverPath(id)}/logs`, { cache: 'no-store' })
    )
  ).lines

/** 审查：state 只能设 enabled / disabled（changed 的工具设 enabled 即确认新版） */
export const updateMcpTool = async (
  serverId: string,
  name: string,
  patch: Partial<{ state: 'enabled' | 'disabled'; approval: McpApproval }>
): Promise<McpTool> =>
  (
    await read<{ tool: McpTool }>(
      await fetch(`${serverPath(serverId)}/tools/${encodeURIComponent(name)}`, send('PATCH', patch))
    )
  ).tool

export const fetchMcpResources = async (id: string, signal: AbortSignal): Promise<McpResourceCatalog> =>
  read(await fetch(`${serverPath(id)}/resources`, { cache: 'no-store', signal }))

export const readMcpResource = async (
  id: string,
  uri: string,
  signal: AbortSignal
): Promise<McpText & { uri: string }> =>
  read(await fetch(`${serverPath(id)}/resource?${new URLSearchParams({ uri })}`, {
    cache: 'no-store',
    signal,
  }))

export const fetchMcpPrompts = async (id: string): Promise<{ prompts: McpPrompt[] }> =>
  read(await fetch(`${serverPath(id)}/prompts`, { cache: 'no-store' }))

export const getMcpPrompt = async (
  id: string,
  name: string,
  args: Record<string, string>,
  signal: AbortSignal
): Promise<McpText> =>
  read(await fetch(`${serverPath(id)}/prompts/get`, { ...send('POST', { name, arguments: args }), signal }))
