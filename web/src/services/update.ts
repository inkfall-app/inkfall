import { create } from 'zustand'
import { requestJson } from './workbench.js'

/** 新版本提醒：什么时候去问 GitHub 由后端决定（一天一次），这里只读结果。 */
export type UpdateInfo = {
  current: string
  enabled: boolean
  checkedAt: number | null
  available: boolean
  latest?: string
  notes?: string
  url?: string
}

const SEEN_KEY = 'inkfall:update-seen'
const RECHECK_MS = 60 * 60 * 1000

const readSeen = () => {
  try {
    return localStorage.getItem(SEEN_KEY)
  } catch {
    return null
  }
}

/** seen：在设置里看过提示的版本，看过就不再亮小点 */
export const useUpdate = create<{ info: UpdateInfo | null; seen: string | null }>(() => ({
  info: null,
  seen: readSeen(),
}))

const load = async (path: string, init?: RequestInit) => {
  const info = await requestJson<UpdateInfo>(path, init)
  useUpdate.setState({ info })
}

/** 应用打开后一直查着，页面开几天也能收到；失败就当没有新版。 */
export const watchUpdate = () => {
  const refresh = () => void load('/api/update').catch(() => {})
  refresh()
  const timer = setInterval(refresh, RECHECK_MS)
  return () => clearInterval(timer)
}

export const checkUpdateNow = () => load('/api/update/check', { method: 'POST' })

export const setUpdateEnabled = (enabled: boolean) =>
  load('/api/update', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled }),
  })

export const markUpdateSeen = (version: string) => {
  try {
    localStorage.setItem(SEEN_KEY, version)
  } catch {
    // 存不下就只在这次打开期间记着
  }
  useUpdate.setState({ seen: version })
}
