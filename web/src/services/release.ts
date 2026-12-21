import { create } from 'zustand'

/** 放手模式（设计 out/inkfall-frontend/2026-12-18-放手模式-design.md）：状态只在后端内存里，这里只是镜像。 */
export type ReleaseState = {
  active: boolean
  /** 到期时间；null = 不限时（直到收回） */
  until: number | null
  /** 用户选了「本对话信任」：对话里有外部资料也不暂停 */
  trustOutside: boolean
  /** 因对话里有外部资料而暂停时的来源 */
  paused: string[] | null
}

export const RELEASE_OFF: ReleaseState = { active: false, until: null, trustOutside: false, paused: null }
export const RELEASE_MIN_MINUTES = 5
export const RELEASE_MAX_MINUTES = 1440

export const useRelease = create<{ bySession: Record<string, ReleaseState> }>(() => ({ bySession: {} }))

const save = (session: string, state: ReleaseState) =>
  useRelease.setState((current) => ({ bySession: { ...current.bySession, [session]: state } }))

const read = async (response: Response): Promise<ReleaseState | null> => {
  if (response.status === 204) {
    return null
  }
  const json = await response.json().catch(() => null)
  if (!response.ok) {
    throw new Error(typeof json?.error === 'string' ? json.error : `HTTP ${response.status}`)
  }
  return json as ReleaseState
}

const query = (session: string) => `/api/exec/release?session=${encodeURIComponent(session)}`

export const refreshRelease = async (session: string) => {
  const state = await read(await fetch(query(session), { cache: 'no-store' }))
  save(session, state ?? RELEASE_OFF)
}

/** minutes 为 null 表示不限时 */
export const startRelease = async (session: string, minutes: number | null) => {
  const state = await read(await fetch('/api/exec/release', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session, minutes }),
  }))
  save(session, state ?? RELEASE_OFF)
}

export const trustRelease = async (session: string) => {
  const state = await read(await fetch('/api/exec/release/trust', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session }),
  }))
  save(session, state ?? RELEASE_OFF)
}

export const stopRelease = async (session: string) => {
  await read(await fetch(query(session), { method: 'DELETE' }))
  save(session, RELEASE_OFF)
}
