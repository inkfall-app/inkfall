export const PANEL_PROTOCOL = 1

const MAX_TEXT_BYTES = 8 * 1024
const MESSAGES_PER_SECOND = 5
const encoder = new TextEncoder()

export function isCurrentPanelMessage(
  event: Pick<MessageEvent<unknown>, 'source' | 'origin'>,
  frame: Window | null,
  instance: symbol,
  currentInstance: symbol | null
): boolean {
  return frame !== null && event.source === frame && event.origin === 'null' && instance === currentInstance
}

export function readPanelDraft(data: unknown): string | null {
  if (!data || typeof data !== 'object' || Object.getPrototypeOf(data) !== Object.prototype ||
      !Object.hasOwn(data, 'type') || !Object.hasOwn(data, 'protocol') ||
      !Object.hasOwn(data, 'text') || Reflect.ownKeys(data).length !== 3) {
    return null
  }
  const { type, protocol, text } = data as Record<string, unknown>
  if (type !== 'workbench:insertDraft' || protocol !== PANEL_PROTOCOL || typeof text !== 'string' ||
      text.length === 0 || text.length > MAX_TEXT_BYTES || encoder.encode(text).length > MAX_TEXT_BYTES) {
    return null
  }
  return text
}

export function nextPanelMessageTimes(times: readonly number[], now: number): number[] | null {
  const recent = times.filter((time) => now - time < 1000)
  return recent.length < MESSAGES_PER_SECOND ? [...recent, now] : null
}
