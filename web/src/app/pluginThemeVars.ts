// Keep these public names and color syntax in sync with server/plugins/theme-vars.mjs.
export const THEME_VARS = {
  '--plugin-accent': ['--dsw-alias-brand-primary', '--dsw-alias-brand-text', '--dsw-alias-button-primary-fill'],
  '--plugin-accent-hover': ['--dsw-alias-button-primary-hover'],
  '--plugin-background': ['--dsw-alias-bg-base'],
  '--plugin-surface': ['--dsw-alias-bg-layer-2', '--dsw-alias-bg-layer-3', '--dsw-specific-menu'],
  '--plugin-text': ['--dsw-alias-label-primary'],
  '--plugin-text-muted': ['--dsw-alias-label-secondary', '--dsw-alias-label-tertiary'],
  '--plugin-border': ['--dsw-alias-border-l1', '--dsw-alias-border-l2', '--dsw-alias-border-l3'],
  '--plugin-sidebar': ['--dsw-specific-sidebar-fill'],
  '--plugin-input': ['--dsw-specific-input-major'],
  '--plugin-bubble': ['--dsw-specific-bubble'],
  '--plugin-glass': ['--glass-bg'],
  '--plugin-glass-strong': ['--glass-bg-strong'],
} as const

export type ThemeVar = keyof typeof THEME_VARS

const number = String.raw`(?:\d+(?:\.\d+)?|\.\d+)`
const channel = `${number}%?`
const rgbComma = new RegExp(`^(${channel}) *, *(${channel}) *, *(${channel})(?: *, *(${channel}))?$`)
const rgbSpace = new RegExp(`^(${channel}) +(${channel}) +(${channel})(?: */ *(${channel}))?$`)
const hslComma = new RegExp(`^(${number})(?:deg)? *, *(${number})% *, *(${number})%(?: *, *(${channel}))?$`, 'i')
const hslSpace = new RegExp(`^(${number})(?:deg)? +(${number})% +(${number})%(?: */ *(${channel}))?$`, 'i')

export function isThemeColor(value: unknown): boolean {
  if (typeof value !== 'string' || value.length > 128 || value !== value.trim()) {
    return false
  }
  if (/^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(value)) {
    return true
  }
  const color = /^(rgb|rgba|hsl|hsla)\(([0-9adeg.,%/ ]+)\)$/i.exec(value)
  if (!color) {
    return false
  }
  const name = color[1].toLowerCase()
  const rgb = name.startsWith('rgb')
  const comma = color[2].includes(',')
  const pattern = rgb ? (comma ? rgbComma : rgbSpace) : (comma ? hslComma : hslSpace)
  const parts = pattern.exec(color[2].trim())
  if (!parts || (comma && Boolean(parts[4]) !== name.endsWith('a'))) {
    return false
  }
  const channels = parts.slice(1, 4)
  if (rgb && comma && channels.some((part) => part.endsWith('%') !== channels[0].endsWith('%'))) {
    return false
  }
  const inRange = (part: string, max: number) =>
    part.endsWith('%') ? Number(part.slice(0, -1)) <= 100 : Number(part) <= max
  const limits = rgb ? [255, 255, 255] : [360, 100, 100]
  return channels.every((part, index) => inRange(part, limits[index]))
    && (!parts[4] || inRange(parts[4], 1))
}

export function themeColorEntries(colors: unknown): [ThemeVar, string][] {
  if (!colors || typeof colors !== 'object' || Array.isArray(colors)) {
    return []
  }
  return Object.entries(colors).filter((entry): entry is [ThemeVar, string] =>
    Object.hasOwn(THEME_VARS, entry[0]) && isThemeColor(entry[1]))
}
