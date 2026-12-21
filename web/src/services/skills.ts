/** 技能库（后端 /api/skills，见 docs/design/16-经验与技能.md）。模型能新建和修改；每次改动都有版本，可以撤销。 */

export type Skill = {
  name: string
  description: string
  owner: 'model' | 'user'
  pinned: boolean
  chars: number
  updatedAt: number
  files: string[]
  usage: { views: number; lastViewedAt: number } | null
  /** 最后一次被读或被改 */
  lastUsedAt: number
  /** cold：模型的技能 30 天没用（索引里只列名字，90 天没用会被整理员归档） */
  state: 'active' | 'cold'
}

export type SkillOverlap = { a: string; b: string; score: number }

export type CuratorStatus = { lastRunAt: number; archived: { name: string; at: number; lastUsedAt: number }[] }

export type SkillLibrary = { skills: Skill[]; overlaps: SkillOverlap[]; curator: CuratorStatus }

export type ArchivedSkill = { id: string; name: string; archivedAt: number; description: string }

export type SkillVersion = {
  id: string
  at: number
  skill: string
  file: string
  before: string | null
  after: string | null
  by: 'model' | 'user'
  sessionId: string | null
  revertOf?: string
}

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

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})

const path = (name: string) => `/api/skills/${encodeURIComponent(name)}`

export const fetchSkills = async (): Promise<SkillLibrary> =>
  read<SkillLibrary>(await fetch('/api/skills', { cache: 'no-store' }))

/** 整理员（设计 16 第 3 步）：归档列表、恢复、现在整理、合并 */
export const fetchArchivedSkills = async (): Promise<ArchivedSkill[]> =>
  (await read<{ archived: ArchivedSkill[] }>(await fetch('/api/skills/archive', { cache: 'no-store' }))).archived

export const restoreSkill = async (id: string): Promise<void> => {
  await read(await fetch(`/api/skills/archive/${encodeURIComponent(id)}/restore`, json('POST', {})))
}

export const curateSkills = async (): Promise<{ archived: { name: string }[]; cold: string[] }> =>
  read(await fetch('/api/skills/curate', json('POST', {})))

export const mergeSkills = async (from: string, into: string): Promise<void> => {
  await read(await fetch('/api/skills/merge', json('POST', { from, into })))
}

export const fetchSkillText = async (name: string, file = 'SKILL.md'): Promise<string> =>
  (await read<{ text: string }>(await fetch(`${path(name)}?file=${encodeURIComponent(file)}`, { cache: 'no-store' }))).text

export const saveSkill = async (name: string, text: string): Promise<void> => {
  await read(await fetch(path(name), json('PUT', { text })))
}

export const createSkill = async (name: string, text: string): Promise<void> => {
  await read(await fetch('/api/skills', json('POST', { name, text })))
}

export const setSkillMeta = async (name: string, patch: { pinned?: boolean; owner?: 'model' | 'user' }): Promise<void> => {
  await read(await fetch(path(name), json('PATCH', patch)))
}

export const archiveSkill = async (name: string): Promise<void> => {
  await read(await fetch(path(name), { method: 'DELETE' }))
}

export const fetchSkillVersions = async (skill?: string): Promise<SkillVersion[]> =>
  (
    await read<{ versions: SkillVersion[] }>(
      await fetch(`/api/skills/versions${skill ? `?skill=${encodeURIComponent(skill)}` : ''}`, { cache: 'no-store' })
    )
  ).versions

/** 撤销某次改动；文件之后又改过时后端拒绝（400，带原因） */
export const revertSkillVersion = async (id: string): Promise<void> => {
  await read(await fetch(`/api/skills/versions/${encodeURIComponent(id)}/revert`, json('POST', {})))
}

export type ReviewAction =
  | { type: 'skill'; name: string; action: string; versionId: string }
  | { type: 'memory'; id: string; text: string }
  | { type: 'memoryRevision'; id: string; text: string }

/** 复盘状态（设计 16 第 2 步）：回复结束后引擎空闲时在后台跑 */
export type ReviewStatus = {
  state: 'none' | 'pending' | 'running' | 'done' | 'skipped' | 'failed'
  at?: number
  reasons?: string[]
  summary?: string
  note?: string
  actions?: ReviewAction[]
}

export const fetchReview = async (sessionId: string): Promise<ReviewStatus> =>
  read<ReviewStatus>(await fetch(`/api/skills/review?session=${encodeURIComponent(sessionId)}`, { cache: 'no-store' }))

/** 「总结成技能」：用这个对话最近一轮的完整记录排一次复盘 */
export const requestReview = async (sessionId: string): Promise<ReviewStatus> =>
  read<ReviewStatus>(await fetch('/api/skills/review', json('POST', { session: sessionId })))
