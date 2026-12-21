import { create } from 'zustand'
import { isTranslationKey, translate } from '../i18n/index.js'
import { fetchMcpServers } from './mcp.js'

export type PluginCommand = {
  id: string
  title: string
  arguments: { name: string; label: string; required: boolean }[]
}

export type PluginProfile = {
  id: string
  match: string[]
  capabilities: Partial<{
    tools: boolean
    thinking: boolean
    vision: boolean
    search: boolean
    contextLength: number
  }>
  settings: ('thinking' | 'request' | 'sampling')[]
}

export type PluginTheme = {
  id: string
  name: string
  variables: Record<string, string>
  dark?: Record<string, string>
}

export type PluginMcpServer = { id: string; name: string; alias: string } & (
  | { transport: 'stdio'; command: string; args: string[]; cwd: string; envKeys: string[]; file?: string; launchArgs?: string[]; warnings?: string[] }
  | { transport: 'http'; url: string; headerKeys: string[] }
)

export type PluginPermission = 'commands:contribute' | 'profiles:contribute' | 'themes:contribute' | 'mcp:configure'
  | 'hooks:execute' | 'hooks:read-user-text' | 'hooks:read-assistant-text' | 'panels:contribute'

export type PluginHook = { id: string; event: 'beforeMessage' | 'afterMessage'; entry: string }
export type PluginPanel = { id: string; title: string; entry: string }

export type InstalledPlugin = {
  id: string
  name: string
  version: string
  description: string
  fingerprint: string
  enabled: boolean
  installedAt: number
  source: string
  commands: PluginCommand[]
  profiles: PluginProfile[]
  themes: PluginTheme[]
  mcpServers: PluginMcpServer[]
  hooks: PluginHook[]
  panels: PluginPanel[]
  hooksTrusted: boolean
}

export type PluginPreview = Pick<InstalledPlugin, 'id' | 'name' | 'version' | 'fingerprint' | 'commands' | 'profiles' | 'themes' | 'mcpServers' | 'hooks' | 'panels'> & {
  stageId: string
  description: string
  permissions: PluginPermission[]
  isUpdate: boolean
  oldVersion: string | null
}

type Issue = { key: string; params?: Record<string, string | number>; message: string }

export class PluginApiError extends Error {
  constructor(public status: number, public issues: Issue[]) {
    super(String(status))
  }
}

export const pluginErrorMessages = (error: unknown) => {
  if (error instanceof PluginApiError) {
    if (error.status === 413) {
      return [translate('pluginRequestTooLarge')]
    }
    return error.issues.length
      ? error.issues.map(({ key, params, message }) => isTranslationKey(key) ? translate(key, params) : message)
      : [translate('pluginHttpError', { status: error.status })]
  }
  return [error instanceof Error ? error.message : String(error)]
}

const api = async <T>(path = '', method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> => {
  const res = await fetch('/api/plugins' + path, {
    method,
    signal,
    cache: 'no-store',
    ...(body === undefined ? {} : {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  })
  if (!res.ok) {
    const data = await res.json().catch(() => null) as { issues?: Issue[] } | null
    throw new PluginApiError(res.status, data?.issues ?? [])
  }
  return (await res.json()) as T
}

export const usePlugins = create<{
  plugins: InstalledPlugin[]
  loaded: boolean
  hooksEnabled: boolean
  changingPanels: ReadonlySet<string>
}>(() => ({
  plugins: [], loaded: false, hooksEnabled: false, changingPanels: new Set(),
}))

export const hasPluginPanels = (plugin: InstalledPlugin, changing: ReadonlySet<string>) =>
  plugin.enabled && Boolean(plugin.panels?.length) && !changing.has(plugin.id)

export const enabledPluginThemes = (plugins: InstalledPlugin[]) => plugins.flatMap((plugin) => plugin.enabled
  ? (plugin.themes ?? []).map((theme) => ({
    theme, pluginName: plugin.name, key: plugin.id + ':' + theme.id,
  }))
  : [])

export const pluginThemeColors = (theme: PluginTheme, mode: 'light' | 'dark') =>
  mode === 'dark' ? theme.dark ?? theme.variables : theme.variables

let requested = 0
let published = 0

export const fetchPlugins = async (signal?: AbortSignal) => {
  const version = ++requested
  const { plugins, hooksEnabled } = await api<{ plugins: InstalledPlugin[]; hooksEnabled: boolean }>('', 'GET', undefined, signal)
  if (!signal?.aborted && version > published) {
    published = version
    usePlugins.setState({ plugins, hooksEnabled: hooksEnabled === true, loaded: true })
  }
}

const publish = (id: string, plugin?: InstalledPlugin) => {
  const previous = usePlugins.getState().plugins.find((item) => item.id === id)
  if (previous?.mcpServers?.length || plugin?.mcpServers?.length) {
    void fetchMcpServers().catch(() => {})
  }
  published = ++requested
  usePlugins.setState(({ plugins }) => ({
    plugins: plugins.some((item) => item.id === id)
      ? plugins.flatMap((item) => item.id === id ? (plugin ? [plugin] : []) : [item])
      : plugin ? [...plugins, plugin] : plugins,
  }))
}

const pathFor = (id: string) => '/' + encodeURIComponent(id)

const readBase64 = (file: File) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader()
  reader.onload = () => resolve(String(reader.result).split(',', 2)[1])
  reader.onerror = reader.onabort = () => reject(new Error(translate('pluginReadFailed', { name: file.name })))
  reader.readAsDataURL(file)
})

export const stagePluginFolder = async (files: File[], signal: AbortSignal) => {
  if (!files.length || files.length > 200) {
    throw new Error(translate('pluginFileCount'))
  }
  const perFile = files.filter((file) => file.size > 1024 * 1024)
  if (perFile.length) {
    throw new PluginApiError(400, perFile.map((file) => ({
      key: 'pluginFileSize', params: { field: file.webkitRelativePath }, message: '',
    })))
  }
  if (files.reduce((total, file) => total + file.size, 0) > 5 * 1024 * 1024) {
    throw new Error(translate('pluginTotalSize'))
  }
  const entries: { path: string; base64: string }[] = []
  for (const file of files) {
    signal.throwIfAborted()
    entries.push({ path: file.webkitRelativePath, base64: await readBase64(file) })
  }
  signal.throwIfAborted()
  return api<PluginPreview>('/stage', 'POST', { files: entries })
}

export const stagePluginZip = async (file: File, signal: AbortSignal) => {
  if (!file.name.toLowerCase().endsWith('.zip')) {
    throw new Error(translate('pluginZipType'))
  }
  if (file.size > 5 * 1024 * 1024) {
    throw new Error(translate('pluginZipSize'))
  }
  signal.throwIfAborted()
  const base64 = await readBase64(file)
  signal.throwIfAborted()
  return api<PluginPreview>('/stage-zip', 'POST', { base64 })
}

export const cancelPluginStage = (stageId: string) => api('/stage' + pathFor(stageId), 'DELETE')

const whileChangingPanels = async (id: string | undefined, change: () => Promise<void>) => {
  const { plugins, changingPanels } = usePlugins.getState()
  if (!id || !plugins.some((plugin) => plugin.id === id && hasPluginPanels(plugin, changingPanels))) {
    return change()
  }
  usePlugins.setState({ changingPanels: new Set([...changingPanels, id]) })
  try {
    await change()
  } finally {
    usePlugins.setState(({ changingPanels }) => {
      const remaining = new Set(changingPanels)
      remaining.delete(id)
      return { changingPanels: remaining }
    })
  }
}

export const installPlugin = (stageId: string, updatingId?: string) => whileChangingPanels(updatingId, async () => {
  const { plugin } = await api<{ plugin: InstalledPlugin }>('/install', 'POST', { stageId })
  publish(plugin.id, plugin)
})

export const setPluginEnabled = (id: string, enabled: boolean) => whileChangingPanels(enabled ? undefined : id, async () => {
  const { plugin } = await api<{ plugin: InstalledPlugin }>(pathFor(id), 'PATCH', { enabled })
  publish(id, plugin)
})

export const uninstallPlugin = (id: string) => whileChangingPanels(id, async () => {
  await api(pathFor(id), 'DELETE')
  publish(id)
})

export const setPluginHooksEnabled = async (enabled: boolean) => {
  const response = await api<{ hooksEnabled: boolean }>('/hooks/settings', 'PATCH', { enabled })
  published = ++requested
  usePlugins.setState(response)
}

export const setPluginHookTrust = async (id: string, fingerprint: string, trusted: boolean) => {
  const { plugin } = await api<{ plugin: InstalledPlugin }>(pathFor(id) + '/hooks', 'PATCH', { trusted, fingerprint })
  publish(id, plugin)
}

export const renderPluginCommand = (id: string, commandId: string, args: Record<string, string>, signal: AbortSignal) =>
  api<{ text: string }>(`${pathFor(id)}/commands${pathFor(commandId)}/render`, 'POST', { arguments: args }, signal)
