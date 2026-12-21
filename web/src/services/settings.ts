import { create } from 'zustand'

export type Locale = 'zh-CN' | 'en-US'

/** 主题偏好；默认跟随系统 */
export type ThemePreference = 'light' | 'dark' | 'system'

export type UiFont = 'system' | 'wenkai'
export type CodeFont = 'system' | 'jetbrains-mono'

/** 壁纸：none = 纯色界面（深浅色按主题偏好）；custom = 自选图片或视频（深浅色按它配的色调） */
export type Wallpaper = 'none' | 'custom'

export type PanelTone = 'light' | 'dark'
export type WallpaperKind = 'image' | 'video'

/** 外观滑块的范围与默认值 */
export const APPEARANCE_RANGE = {
  glassBlur: { min: 0, max: 40, step: 2, default: 26 },
  glassAlpha: { min: 0.2, max: 0.9, step: 0.02, default: 0.42 },
  wallpaperDim: { min: 0, max: 0.6, step: 0.02, default: 0 },
} as const

/** 本机设置，存 localStorage：API Key、语言、主题、位置、朗读音色、深度思考与智能搜索开关、侧边栏收起状态 */
type Settings = {
  apiKey: string | null
  locale: Locale
  themePreference: ThemePreference
  pluginThemeId: string | null
  thinking: boolean
  readOnlySessions: ReadonlySet<string | null>
  execRemoteDisabledSessions: ReadonlySet<string | null>
  search: boolean
  siderCollapsed: boolean
  wallpaper: Wallpaper
  uiFont: UiFont
  codeFont: CodeFont
  /** 自选壁纸的版本号（后端的更新时间）；null 表示还没上传。同时用作图片地址的缓存标记 */
  customWallpaperVersion: number | null
  customWallpaperKind: WallpaperKind
  customWallpaperTonePending: boolean
  /** 自选壁纸配的面板色调 */
  customWallpaperTone: PanelTone
  /** 毛玻璃模糊半径（px） */
  glassBlur: number
  /** 面板不透明度 */
  glassAlpha: number
  /** 壁纸压暗程度 */
  wallpaperDim: number
  /** 省电：关掉模糊和动画，面板改成接近不透明 */
  powerSaver: boolean
  /** 上下文快满时自动压缩早期对话 */
  autoCompact: boolean
  /** 问候语里的称呼；空字符串表示不带 */
  userName: string
  /** 用户点过「不用了」，不再问称呼 */
  namePromptDismissed: boolean
}

const KEYS = {
  apiKey: 'chat-demo:api-key',
  locale: 'chat-demo:locale',
  themePreference: 'chat-demo:theme-preference',
  pluginThemeId: 'workbench:plugin-theme',
  thinking: 'chat-demo:thinking',
  readOnlySessions: 'workbench:read-only-sessions',
  execRemoteDisabledSessions: 'workbench:exec-remote-disabled-sessions',
  search: 'chat-demo:search',
  siderCollapsed: 'chat-demo:sider-collapsed',
  wallpaper: 'workbench:wallpaper',
  uiFont: 'workbench:ui-font',
  codeFont: 'workbench:code-font',
  customWallpaperVersion: 'workbench:custom-wallpaper-version',
  customWallpaperKind: 'workbench:custom-wallpaper-kind',
  customWallpaperTone: 'workbench:custom-wallpaper-tone',
  glassBlur: 'workbench:glass-blur',
  glassAlpha: 'workbench:glass-alpha',
  wallpaperDim: 'workbench:wallpaper-dim',
  powerSaver: 'workbench:power-saver',
  autoCompact: 'workbench:auto-compact',
  userName: 'workbench:user-name',
  namePromptDismissed: 'workbench:name-prompt-dismissed',
} as const

const read = (key: string) => {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

const write = (key: string, value: string | null) => {
  try {
    if (value === null) {
      localStorage.removeItem(key)
    } else {
      localStorage.setItem(key, value)
    }
  } catch {
    // 存储不可用时只在内存中生效
  }
}

/** 浏览器是否为中文环境（用于默认界面语言）。 */
export const isChineseBrowser = (): boolean =>
  (typeof navigator === 'undefined' ? 'zh' : navigator.language).toLowerCase().startsWith('zh')

const initialLocale = (): Locale => {
  const saved = read(KEYS.locale)
  if (saved === 'zh-CN' || saved === 'en-US') {
    return saved
  }
  return isChineseBrowser() ? 'zh-CN' : 'en-US'
}

/** 未保存过时跟随系统 */
const initialThemePreference = (): ThemePreference => {
  const saved = read(KEYS.themePreference)
  return saved === 'light' || saved === 'dark' ? saved : 'system'
}

const initialWallpaper = (): Wallpaper => {
  const saved = read(KEYS.wallpaper)
  // 旧版内置壁纸（暮山、流光、晨雾）已去掉，存过的一律回到纯色
  return saved === 'custom' ? 'custom' : 'none'
}

/** 先用上次记下的版本号立刻显示，启动后再向后端核对（见 wallpaper.ts） */
const initialCustomVersion = (): number | null => {
  const saved = Number(read(KEYS.customWallpaperVersion) ?? Number.NaN)
  return Number.isFinite(saved) && saved > 0 ? saved : null
}

const readNumber = (key: string, range: { min: number; max: number; default: number }) => {
  const saved = read(key)
  const value = saved === null ? Number.NaN : Number(saved)
  return Number.isFinite(value) ? Math.min(range.max, Math.max(range.min, value)) : range.default
}

const initialModeSessions = (key: string): ReadonlySet<string | null> => {
  try {
    const saved: unknown = JSON.parse(read(key) ?? '[]')
    return new Set(Array.isArray(saved)
      ? saved.filter((id): id is string | null => id === null || typeof id === 'string')
      : [])
  } catch {
    return new Set()
  }
}

const initialCustomKind: WallpaperKind = read(KEYS.customWallpaperKind) === 'video' ? 'video' : 'image'
const initialCustomTone = read(KEYS.customWallpaperTone)

// 位置信息、朗读功能已移除，清掉旧版存下的值
write('chat-demo:location', null)
write('chat-demo:tts-voice', null)

export const useSettings = create<Settings>(() => ({
  apiKey: read(KEYS.apiKey),
  locale: initialLocale(),
  userName: (read(KEYS.userName) ?? '').slice(0, 40),
  namePromptDismissed: read(KEYS.namePromptDismissed) === 'true',
  themePreference: initialThemePreference(),
  pluginThemeId: read(KEYS.pluginThemeId),
  thinking: read(KEYS.thinking) === 'true',
  readOnlySessions: initialModeSessions(KEYS.readOnlySessions),
  execRemoteDisabledSessions: initialModeSessions(KEYS.execRemoteDisabledSessions),
  search: read(KEYS.search) === 'true',
  siderCollapsed: read(KEYS.siderCollapsed) === 'true',
  wallpaper: initialWallpaper(),
  uiFont: read(KEYS.uiFont) === 'system' ? 'system' : 'wenkai',
  codeFont: read(KEYS.codeFont) === 'system' ? 'system' : 'jetbrains-mono',
  customWallpaperVersion: initialCustomVersion(),
  customWallpaperKind: initialCustomKind,
  customWallpaperTone: initialCustomTone === 'light' ? 'light' : 'dark',
  customWallpaperTonePending: initialCustomKind === 'video' && initialCustomTone === null,
  glassBlur: readNumber(KEYS.glassBlur, APPEARANCE_RANGE.glassBlur),
  glassAlpha: readNumber(KEYS.glassAlpha, APPEARANCE_RANGE.glassAlpha),
  wallpaperDim: readNumber(KEYS.wallpaperDim, APPEARANCE_RANGE.wallpaperDim),
  powerSaver: read(KEYS.powerSaver) === 'true',
  autoCompact: read(KEYS.autoCompact) !== 'false',
}))

export const setUiFont = (uiFont: UiFont) => {
  write(KEYS.uiFont, uiFont)
  useSettings.setState({ uiFont })
}

export const setCodeFont = (codeFont: CodeFont) => {
  write(KEYS.codeFont, codeFont)
  useSettings.setState({ codeFont })
}

export const setWallpaper = (wallpaper: Wallpaper) => {
  write(KEYS.wallpaper, wallpaper)
  useSettings.setState({ wallpaper })
}

export const setCustomWallpaperMedia = (
  customWallpaperVersion: number | null,
  customWallpaperKind: WallpaperKind = 'image',
  tone?: PanelTone
) => {
  const customWallpaperTonePending = customWallpaperKind === 'video' && tone === undefined
  const customWallpaperTone = customWallpaperTonePending
    ? 'dark'
    : tone ?? useSettings.getState().customWallpaperTone
  write(KEYS.customWallpaperVersion, customWallpaperVersion === null ? null : String(customWallpaperVersion))
  write(KEYS.customWallpaperKind, customWallpaperVersion === null ? null : customWallpaperKind)
  write(KEYS.customWallpaperTone, customWallpaperTonePending ? null : customWallpaperTone)
  useSettings.setState({
    customWallpaperVersion, customWallpaperKind, customWallpaperTone, customWallpaperTonePending,
  })
}

export const setCustomWallpaperTone = (customWallpaperTone: PanelTone) => {
  write(KEYS.customWallpaperTone, customWallpaperTone)
  useSettings.setState({ customWallpaperTone, customWallpaperTonePending: false })
}

/**
 * 实际显示的壁纸：选了「自选图片」但图片还没上传（或已被删除）时退回纯色，
 * 不让界面落到一个没有底图的毛玻璃状态。
 */
export const effectiveWallpaper = (state: {
  wallpaper: Wallpaper
  customWallpaperVersion: number | null
}): Wallpaper =>
  state.wallpaper === 'custom' && state.customWallpaperVersion === null ? 'none' : state.wallpaper

/** 当前壁纸配的面板色调；不用壁纸时为 null（由主题偏好决定） */
export const wallpaperTone = (state: {
  wallpaper: Wallpaper
  customWallpaperVersion: number | null
  customWallpaperTone: PanelTone
}): PanelTone | null => {
  return effectiveWallpaper(state) === 'custom' ? state.customWallpaperTone : null
}

export const setAppearanceValue = (
  key: keyof typeof APPEARANCE_RANGE,
  value: number
) => {
  const range = APPEARANCE_RANGE[key]
  const clamped = Math.min(range.max, Math.max(range.min, value))
  write(KEYS[key], String(clamped))
  useSettings.setState({ [key]: clamped })
}

export const setPowerSaver = (powerSaver: boolean) => {
  write(KEYS.powerSaver, String(powerSaver))
  useSettings.setState({ powerSaver })
}

export const setAutoCompact = (autoCompact: boolean) => {
  write(KEYS.autoCompact, String(autoCompact))
  useSettings.setState({ autoCompact })
}

export const setUserName = (value: string) => {
  const userName = value.trim().slice(0, 40)
  write(KEYS.userName, userName || null)
  useSettings.setState({ userName })
}

export const dismissNamePrompt = () => {
  write(KEYS.namePromptDismissed, 'true')
  useSettings.setState({ namePromptDismissed: true })
}

export const setLocale = (locale: Locale) => {
  write(KEYS.locale, locale)
  useSettings.setState({ locale })
}

export const setThemePreference = (themePreference: ThemePreference) => {
  write(KEYS.themePreference, themePreference)
  useSettings.setState({ themePreference })
}

export const setPluginTheme = (pluginThemeId: string | null) => {
  write(KEYS.pluginThemeId, pluginThemeId)
  useSettings.setState({ pluginThemeId })
}

export const setApiKey = (apiKey: string | null) => {
  write(KEYS.apiKey, apiKey)
  useSettings.setState({ apiKey })
}

export const setThinking = (thinking: boolean) => {
  write(KEYS.thinking, String(thinking))
  useSettings.setState({ thinking })
}

const setModeSession = (mode: 'readOnlySessions' | 'execRemoteDisabledSessions', sessionId: string | null, enabled: boolean) => {
  const sessions = new Set(useSettings.getState()[mode])
  if (enabled) {
    sessions.add(sessionId)
  } else {
    sessions.delete(sessionId)
  }
  write(KEYS[mode], JSON.stringify([...sessions]))
  useSettings.setState({ [mode]: sessions })
}

export const setSessionReadOnly = (sessionId: string | null, enabled: boolean) =>
  setModeSession('readOnlySessions', sessionId, enabled)

export const setSessionExecRemote = (sessionId: string | null, enabled: boolean) =>
  setModeSession('execRemoteDisabledSessions', sessionId, !enabled)

/** 先让后端撤销在途请求的权限，成功后再保存这次切换。 */
const updateSessionMode = async (sessionId: string | null, mode: 'readOnly' | 'execRemote', enabled: boolean) => {
  if (sessionId !== null) {
    const response = await fetch('/api/chat-mode', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session: sessionId, [mode]: enabled }),
    })
    if (!response.ok) {
      throw new Error(String(response.status))
    }
  }
  if (mode === 'readOnly') {
    setSessionReadOnly(sessionId, enabled)
  } else {
    setSessionExecRemote(sessionId, enabled)
  }
}

export const updateSessionReadOnly = (sessionId: string | null, enabled: boolean) =>
  updateSessionMode(sessionId, 'readOnly', enabled)

export const updateSessionExecRemote = (sessionId: string | null, enabled: boolean) =>
  updateSessionMode(sessionId, 'execRemote', enabled)

export const setSearch = (search: boolean) => {
  write(KEYS.search, String(search))
  useSettings.setState({ search })
}

export const setSiderCollapsed = (siderCollapsed: boolean) => {
  write(KEYS.siderCollapsed, String(siderCollapsed))
  useSettings.setState({ siderCollapsed })
}
