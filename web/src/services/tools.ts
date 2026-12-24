import { create } from 'zustand'
import type { TranslationKey } from '../i18n/index.js'

/** 工具设置与状态：后端的 /api/tools（见 docs/design/05-工具循环.md）。 */

export type ToolSettings = {
  /** 文件类工具只能读这个文件夹；空 = 不提供文件类工具 */
  workspace: string
  projectNotes: boolean
  userInstructions: string
  execFiles: boolean
  execCommand: boolean
  execLocal: boolean
  /** 本地模型也能「本会话允许」；关 = 每次都问 */
  execLocalGrants: boolean
  /** 隔离环境里断网、默认内存的命令不弹确认 */
  execAutoOffline: boolean
  /** 信任模式（设计 15 乙）开启时的工作区路径；空 = 关。只在等于 workspace 时生效 */
  execTrustedWorkspace: string
  execLimits: Record<ExecLimitKey, number>
  filesOnRemote: boolean
  execOnRemote: boolean
  web: boolean
  webSearch: 'off' | 'deepseek'
  /** 读过文件后，模型自己写的网址里哪些网站不用问 */
  webDocHosts: string[]
  archiveResults: boolean
  /** 走外部接口时也带记忆（常驻记忆和记忆工具） */
  memoryOnRemote: boolean
  /** 走外部接口时也给聊天记录搜索工具 */
  sessionsOnRemote: boolean
  /** 走外部接口时也给 MCP 工具（还要服务自己允许，见 docs/design/10-MCP.md） */
  mcpOnRemote: boolean
}

export type ExecLimitKey = 'callsPerTurn' | 'commandsPerTurn' | 'commandMaxSeconds' | 'turnCommandSeconds'
export type ToolSettingsPatch = Partial<Omit<ToolSettings, 'execLimits'>> & {
  execLimits?: Partial<ToolSettings['execLimits']>
}

// label / groupLabel：后端扩展工具自带的显示名，界面上没有对应翻译时用
export type ToolEntry = { name: string; group: string; description: string; label?: string; groupLabel?: string }
export type ExecBackend = {
  /** 这个系统上有没有隔离运行（只有 Windows 有 WSL2） */
  supported?: boolean
  state: 'unchecked' | 'probing' | 'available' | 'unavailable'
  reason: string | null
  busy: boolean
}

export type ExecGrantScope = { kind: 'directory' | 'program' | 'site'; values: string[]; packages?: boolean; native?: boolean }
export type ExecGrant = { id: string; kind: ExecGrantScope['kind'] | 'outside'; value: string; packages?: boolean; native?: boolean }

/** 信任模式只对开启时的那个工作区生效 */
export const execTrustedActive = (settings: ToolSettings): boolean =>
  settings.execCommand && Boolean(settings.workspace) && settings.execTrustedWorkspace === settings.workspace

export type ExecEnvironment = {
  workspace: string
  exists: boolean
  sizeBytes: number
  overLimit: boolean
  maxMb: number
  tools: { venv: boolean; pip: boolean; npm: boolean }
  packageProblem: string | null
}

export type ToolsInfo = {
  route: 'direct' | 'remote'
  localTask?: boolean
  settings: ToolSettings
  /** 被环境变量固定、界面上改不了的设置项 */
  locked: (keyof ToolSettings)[]
  lockedExecLimits: ExecLimitKey[]
  execBackend: ExecBackend
  /** 所有工具都用不了的原因（模型不支持、路由没接入等）；没有时为 null */
  blocked: string | null
  available: ToolEntry[]
  unavailable: { name: string; group: string; reason: string; label?: string; groupLabel?: string }[]
}

/** 内置工具的界面说法；不认识的工具直接显示原名 */
export const toolLabels: Record<string, TranslationKey> = {
  list_dir: 'toolLabelListDir',
  read_file: 'toolLabelReadFile',
  write_file: 'toolLabelWriteFile',
  edit_file: 'toolLabelEditFile',
  run_command: 'toolLabelRunCommand',
  search_files: 'toolLabelSearchFiles',
  search_sessions: 'toolLabelSearchSessions',
  fetch_url: 'toolLabelFetchUrl',
  web_search: 'toolLabelWebSearch',
  tool_search: 'toolLabelToolSearch',
  call_tool: 'toolLabelCallTool',
  recall_tool_result: 'toolLabelRecall',
  propose_task: 'toolLabelProposeTask',
  remember: 'toolLabelRemember',
  skill_view: 'toolLabelSkillView',
  skill_manage: 'toolLabelSkillManage',
  search_memory: 'toolLabelSearchMemory',
  look_at_image: 'toolLabelLookAtImage',
}

const read = async <T = ToolsInfo>(response: Response): Promise<T> => {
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

export const fetchTools = async (readOnly = false, execRemote = true): Promise<ToolsInfo> => {
  const query = readOnly ? '?readOnly=true' : execRemote ? '' : '?execRemote=false'
  return read(await fetch(`/api/tools${query}`, { cache: 'no-store' }))
}

export const probeExecBackend = async (): Promise<ExecBackend> =>
  read<ExecBackend>(await fetch('/api/exec/backend/probe', { method: 'POST', cache: 'no-store' }))

export const fetchExecBackend = async (signal: AbortSignal): Promise<ExecBackend> =>
  read<ExecBackend>(await fetch('/api/exec/backend', { cache: 'no-store', signal }))

export const fetchExecEnvironment = async (signal: AbortSignal): Promise<ExecEnvironment> =>
  read<ExecEnvironment>(await fetch('/api/exec/env', { cache: 'no-store', signal }))

export const clearExecEnvironment = async (workspace: string): Promise<ExecEnvironment> =>
  read<ExecEnvironment>(await fetch(`/api/exec/env?workspace=${encodeURIComponent(workspace)}`, { method: 'DELETE' }))

export const fetchExecGrants = async (session: string, signal: AbortSignal): Promise<ExecGrant[]> =>
  (await read<{ grants: ExecGrant[] }>(
    await fetch(`/api/exec/grants?session=${encodeURIComponent(session)}`, { cache: 'no-store', signal })
  )).grants

export const revokeExecGrant = async (id: string): Promise<void> => {
  const response = await fetch(`/api/exec/grants/${encodeURIComponent(id)}`, { method: 'DELETE' })
  if (!response.ok && response.status !== 404) {
    await read(response)
  }
}

/** 只提交要改的项；后端校验通过后立即生效并存盘，返回最新状态。失败时抛出后端给的原因。 */
export const updateToolSettings = async (patch: ToolSettingsPatch): Promise<ToolsInfo> =>
  read(
    await fetch('/api/tools', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    })
  )

/** 后端自己用的元工具，不算进"模型能用几个工具"里 */
const META_TOOLS = new Set(['recall_tool_result', 'tool_search', 'call_tool'])

export const countUsableTools = (info: ToolsInfo): number =>
  info.blocked ? 0 : info.available.filter((tool) => !META_TOOLS.has(tool.name)).length

/** 工具状态的共享副本：输入框旁的标记和设置页共用，任一处更新另一处跟着变 */
export const useToolsInfo = create<{ info: ToolsInfo | null; failed: boolean }>(() => ({
  info: null,
  failed: false,
}))

export const canUseLocalTask = ({ info, failed }: { info: ToolsInfo | null; failed: boolean }) =>
  typeof __API_ORIGIN__ !== 'undefined' && __API_ORIGIN__ === '/llm' && !failed &&
  info?.route === 'direct' && info.localTask === true

/** 本机直连但一时不可用（模型加载中、探测失败、刷新出错）：入口灰掉而不是消失 */
export const localTaskWaiting = (state: { info: ToolsInfo | null; failed: boolean }) =>
  typeof __API_ORIGIN__ !== 'undefined' && __API_ORIGIN__ === '/llm' &&
  state.info?.route === 'direct' && !canUseLocalTask(state)

export const setToolsInfo = (info: ToolsInfo) => useToolsInfo.setState({ info, failed: false })

let refreshing: Promise<void> | null = null

/** 向后端重新取一次；并发调用合并成一次。后端没开时只记下失败，不抛错。 */
export const refreshTools = (): Promise<void> =>
  (refreshing ??= fetchTools()
    .then(setToolsInfo)
    .catch(() => useToolsInfo.setState({ failed: true }))
    .finally(() => {
      refreshing = null
    }))
