// Keep this list and color syntax in sync with web/src/app/pluginThemeVars.ts.
export const THEME_VARS = new Set([
  '--plugin-accent',
  '--plugin-accent-hover',
  '--plugin-background',
  '--plugin-surface',
  '--plugin-text',
  '--plugin-text-muted',
  '--plugin-border',
  '--plugin-sidebar',
  '--plugin-input',
  '--plugin-bubble',
  '--plugin-glass',
  '--plugin-glass-strong',
]);

const number = String.raw`(?:\d+(?:\.\d+)?|\.\d+)`;
const channel = `${number}%?`;
const rgbComma = new RegExp(`^(${channel}) *, *(${channel}) *, *(${channel})(?: *, *(${channel}))?$`);
const rgbSpace = new RegExp(`^(${channel}) +(${channel}) +(${channel})(?: */ *(${channel}))?$`);
const hslComma = new RegExp(`^(${number})(?:deg)? *, *(${number})% *, *(${number})%(?: *, *(${channel}))?$`, 'i');
const hslSpace = new RegExp(`^(${number})(?:deg)? +(${number})% +(${number})%(?: */ *(${channel}))?$`, 'i');
export function isThemeColor(value) {
  if (typeof value !== 'string' || value.length > 128 || value !== value.trim()) return false;
  if (/^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(value)) return true;
  const color = /^(rgb|rgba|hsl|hsla)\(([0-9adeg.,%/ ]+)\)$/i.exec(value);
  if (!color) return false;
  const name = color[1].toLowerCase();
  const rgb = name.startsWith('rgb');
  const comma = color[2].includes(',');
  const pattern = rgb ? (comma ? rgbComma : rgbSpace) : (comma ? hslComma : hslSpace);
  const parts = pattern.exec(color[2].trim());
  if (!parts || (comma && Boolean(parts[4]) !== name.endsWith('a'))) return false;
  const channels = parts.slice(1, 4);
  if (rgb && comma && channels.some((part) => part.endsWith('%') !== channels[0].endsWith('%'))) return false;
  const inRange = (part, max) =>
    part.endsWith('%') ? Number(part.slice(0, -1)) <= 100 : Number(part) <= max;
  const limits = rgb ? [255, 255, 255] : [360, 100, 100];
  return channels.every((part, index) => inRange(part, limits[index]))
    && (!parts[4] || inRange(parts[4], 1));
}
