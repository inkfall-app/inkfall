import { useSyncExternalStore } from 'react'
import { enabledPluginThemes, fetchPlugins, pluginThemeColors, usePlugins } from '../services/plugins.js'
import {
  effectiveWallpaper,
  setPluginTheme,
  useSettings,
  wallpaperTone,
  type PanelTone,
  type ThemePreference,
} from '../services/settings.js'
import { THEME_VARS, themeColorEntries } from './pluginThemeVars.js'

export type Theme = 'light' | 'dark'

declare global {
  interface Window {
    /** 桌面版 preload 提供（desktop/preload.cjs）；浏览器里没有 */
    workbenchDesktop?: {
      setTitleBarTheme: (theme: Theme) => void
      onCloseCheck?: (callback: (finish: boolean) => Promise<string>) => () => void
    }
  }
}

const query = window.matchMedia('(prefers-color-scheme: dark)')

const subscribeOsTheme = (listener: () => void) => {
  query.addEventListener('change', listener)
  return () => query.removeEventListener('change', listener)
}

const getOsTheme = (): Theme => (query.matches ? 'dark' : 'light')

/** 用了壁纸时深浅色跟着壁纸走（深色壁纸配深色玻璃），否则按主题偏好 */
const resolveTheme = (preference: ThemePreference, osTheme: Theme, tone: PanelTone | null): Theme =>
  tone ?? (preference === 'system' ? osTheme : preference)

/** 当前实际生效的深浅色：手动选择优先，「跟随系统」时取系统设置 */
export const useTheme = (): Theme => {
  const preference = useSettings((state) => state.themePreference)
  const tone = useSettings(wallpaperTone)
  const osTheme = useSyncExternalStore(subscribeOsTheme, getOsTheme)
  return resolveTheme(preference, osTheme, tone)
}

export const getPluginPanelColors = () => {
  const style = getComputedStyle(document.body)
  const colors = Object.fromEntries(Object.entries(THEME_VARS).map(([name, [property]]) =>
    [name, style.getPropertyValue(property).trim()]
  ))
  return Object.fromEntries(themeColorEntries(colors))
}

const syncPageBackground = () => {
  const backgroundColor = getComputedStyle(document.body).backgroundColor
  document.documentElement.style.backgroundColor = backgroundColor
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', backgroundColor)
}

/** 同步页面主题、根画布背景和支持 theme-color 的浏览器栏。 */
const applyTheme = (theme: Theme) => {
  const body = document.body
  // 主题切换帧禁用过渡，使页面颜色同步更新
  body.classList.add('change-theme')
  body.classList.toggle('dark', theme === 'dark')
  body.classList.toggle('light', theme === 'light')
  if (theme === 'dark') {
    body.setAttribute('data-ds-dark-theme', 'dark')
  } else {
    body.removeAttribute('data-ds-dark-theme')
  }
  document.documentElement.style.colorScheme = theme
  // 桌面版：右上角最小化 / 最大化 / 关闭按钮跟着换色
  window.workbenchDesktop?.setTitleBarTheme(theme)
  // 首次背景色同步在样式表加载完成后执行，适配 WebKit 的 defer 脚本执行顺序。
  if (document.readyState === 'complete') {
    syncPageBackground()
  }
  setTimeout(() => {
    body.classList.remove('change-theme')
  }, 0)
}

/** 同步 theme.css 的字体选择和 glass.css 的壁纸外观。 */
const applyAppearance = () => {
  const state = useSettings.getState()
  const { glassBlur, glassAlpha, wallpaperDim, powerSaver, uiFont, codeFont } = state
  const root = document.documentElement
  root.dataset.uiFont = uiFont
  root.dataset.codeFont = codeFont
  const wallpaper = effectiveWallpaper(state)
  const body = document.body
  body.toggleAttribute('data-glass', wallpaper !== 'none')
  body.toggleAttribute('data-power-saver', wallpaper !== 'none' && powerSaver)
  if (wallpaper === 'none') {
    body.removeAttribute('data-wallpaper')
  } else {
    body.setAttribute('data-wallpaper', wallpaper)
  }
  body.style.setProperty('--glass-blur', `${glassBlur}px`)
  body.style.setProperty('--glass-alpha', String(glassAlpha))
  body.style.setProperty('--wallpaper-dim', String(wallpaperDim))
}

let appliedTheme: Theme | null = null
let appliedColors: Record<string, string> | undefined
const appliedProperties = new Set<string>()

const syncTheme = () => {
  const state = useSettings.getState()
  applyAppearance()
  const theme = resolveTheme(state.themePreference, getOsTheme(), wallpaperTone(state))
  const { plugins, loaded } = usePlugins.getState()
  const selected = state.pluginThemeId && enabledPluginThemes(plugins).find(({ key }) => key === state.pluginThemeId)
  if (state.pluginThemeId && loaded && !selected) {
    setPluginTheme(null)
    return
  }
  const colors = selected ? pluginThemeColors(selected.theme, theme) : undefined
  const colorsChanged = colors !== appliedColors
  if (colorsChanged) {
    const style = document.body.style
    for (const name of appliedProperties) {
      style.removeProperty(name)
    }
    appliedProperties.clear()
    for (const [variable, value] of themeColorEntries(colors)) {
      for (const name of THEME_VARS[variable]) {
        style.setProperty(name, value)
        appliedProperties.add(name)
      }
    }
    appliedColors = colors
  }
  if (theme !== appliedTheme || colorsChanged) {
    appliedTheme = theme
    applyTheme(theme)
  }
}

/** 首屏渲染前同步应用一次，之后随主题设置与系统深浅色变化更新 */
export const setupTheme = () => {
  syncTheme()
  if (document.readyState !== 'complete') {
    window.addEventListener('load', syncPageBackground, { once: true })
  }
  query.addEventListener('change', syncTheme)
  useSettings.subscribe(syncTheme)
  usePlugins.subscribe(syncTheme)
  void fetchPlugins().catch(() => {})
}
