// The local task belongs to one conversation. Never put it in chat history,
// approval records, exports or reusable memories. No tool text becomes an instruction.
export type Limit = 0 | 1 | 2 | 4 | 8 | null
export type TaskPlan = {
  goal: string
  steps: string[]
  index: number
  confirmed: string
  stop: string
  hideListing: boolean
  limit: Limit
  mode: 'active' | 'paused' | 'done'
}
export type TaskPayload = Pick<TaskPlan, 'goal' | 'confirmed' | 'stop' | 'hideListing' | 'limit'> & {
  v: 1
  step: string
  position: number
  total: number
}
type Counter = { reply: string; used: number; errors: number; repeats: number }
type Snapshot = {
  plan?: TaskPlan
  count?: Counter
  volatile?: boolean
  held?: boolean
}
type Key = string | null
const prefix = 'inkfall.localTask.v1:'
const cache = new Map<Key, Snapshot>()
const listeners = new Set<() => void>()
const empty: Snapshot = {}

const validLine = (value: unknown, max: number, required = false): value is string =>
  typeof value === 'string' && value.length <= max && (!required || !!value.trim()) &&
  !/[\p{Cc}\p{Cs}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(value)

export const validPlan = (value: unknown): value is TaskPlan => {
  if (!value || typeof value !== 'object') { return false }
  const t = value as TaskPlan
  return validLine(t.goal, 96, true) && validLine(t.confirmed, 120) && validLine(t.stop, 80) &&
    Array.isArray(t.steps) && t.steps.length >= 1 && t.steps.length <= 6 &&
    t.steps.every(step => validLine(step, 60, true)) &&
    Number.isInteger(t.index) && t.index >= 0 && t.index < t.steps.length &&
    typeof t.hideListing === 'boolean' && [0, 1, 2, 4, 8, null].includes(t.limit) &&
    ['active', 'paused', 'done'].includes(t.mode)
}

export const blankTask = (): TaskPlan => ({
  goal: '', steps: [''], index: 0, confirmed: '', stop: '', limit: 4, hideListing: true, mode: 'active',
})

export function subscribeTask(fn: () => void) {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

function update(key: Key, next: Snapshot) {
  cache.set(key, next)
  for (const fn of listeners) { fn() }
}

export function getTask(key: Key): Snapshot {
  const found = cache.get(key)
  if (found) { return found }
  let item = empty
  if (key !== null) {
    try {
      const raw = localStorage.getItem(prefix + key)
      if (raw) {
        const plan: unknown = JSON.parse(raw)
        item = validPlan(plan) ? { plan } : { volatile: true }
      }
    } catch {
      item = { volatile: true }
    }
  }
  cache.set(key, item)
  return item
}

export function saveTask(key: Key, plan?: TaskPlan) {
  if (plan && !validPlan(plan)) { return false }
  let volatile = false
  if (key !== null) {
    try {
      if (plan) { localStorage.setItem(prefix + key, JSON.stringify(plan)) }
      else { localStorage.removeItem(prefix + key) }
    } catch {
      volatile = true
      // Don't let the previous active value silently come back after a quota failure.
      try { localStorage.removeItem(prefix + key) } catch { /* browser storage is disabled */ }
    }
  }
  update(key, { plan, volatile })
  return true
}

// A new chat has no durable ID until sendMessage creates it.
export function claimDraftTask(id: string) {
  const draft = getTask(null).plan
  if (!draft) { return }
  saveTask(id, draft)
  update(null, empty)
}

// Keep this UI hint transient. It must not replace the stored reply or spend a turn.
export function holdTaskContinuation(id: string, available = true) {
  const item = getTask(id)
  if (item.plan?.mode !== 'active') {
    if (item.held) { update(id, { ...item, held: false }) }
    return false
  }
  if (!available) { pauseTask(id) }
  update(id, { ...getTask(id), held: true })
  return true
}

export function pauseTask(id: Key) {
  const plan = getTask(id).plan
  if (plan?.mode === 'active') { saveTask(id, { ...plan, mode: 'paused' }) }
}

export function resetTasks() {
  cache.clear()
  decisions.clear()
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i)
      if (key?.startsWith(prefix) || key?.startsWith(proposalPrefix)) { localStorage.removeItem(key) }
    }
  } catch { /* the browser may disallow persistence */ }
  for (const fn of listeners) { fn() }
}

export function startTaskTurn(id: string, reply: string, enabled: boolean): TaskPayload | undefined {
  if (!enabled) { return }
  const previous = getTask(id)
  const t = previous.plan
  if (t?.mode !== 'active' || !validPlan(t)) { return }
  update(id, { ...previous, held: false, count: { reply, used: 0, errors: 0, repeats: 0 } })
  // Do not forward later steps, private UI flags or counters from another request.
  return {
    v: 1, goal: t.goal, step: t.steps[t.index], position: t.index + 1, total: t.steps.length,
    confirmed: t.confirmed, stop: t.stop, limit: t.limit, hideListing: t.hideListing,
  }
}

export function noteTaskResult(id: string, reply: string, error: boolean, repeated: boolean) {
  const item = cache.get(id)
  const old = item?.count
  if (!old || old.reply !== reply || item?.plan?.mode !== 'active') { return }
  update(id, { ...item, count: {
    reply, used: old.used + 1, errors: old.errors + Number(error), repeats: old.repeats + Number(repeated),
  } })
}

// 模型提议的任务（设计 out/inkfall-frontend/2026-12-19-模型提议固定任务-design.md 乙）。
// 草案只来自 propose_task 的参数；采用与否只记在本机，和任务本身一样不进聊天记录。
export type ProposalInput = { goal?: unknown; steps?: unknown; stop?: unknown; confirmed?: unknown; limit?: unknown }
export type ProposalDecision = 'adopted' | 'ignored'
const proposalPrefix = 'inkfall.taskProposal.v1:'
const decisions = new Map<string, Record<string, ProposalDecision>>()

export function proposalPlan(input: unknown): TaskPlan | null {
  if (!input || typeof input !== 'object') { return null }
  const { goal, steps, stop = '', confirmed = '', limit = null } = input as ProposalInput
  const plan = {
    ...blankTask(), goal, steps: Array.isArray(steps) ? [...steps] : steps, stop, confirmed, limit, index: 0, mode: 'active',
  }
  return validPlan(plan) ? plan : null
}

function readDecisions(key: string): Record<string, ProposalDecision> {
  const found = decisions.get(key)
  if (found) { return found }
  let value: Record<string, ProposalDecision> = {}
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(proposalPrefix + key) ?? '{}')
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      value = Object.fromEntries(Object.entries(raw).filter(([, v]) => v === 'adopted' || v === 'ignored')) as
        Record<string, ProposalDecision>
    }
  } catch { /* 读不到就当没处理过 */ }
  decisions.set(key, value)
  return value
}

export function getProposalDecision(key: Key, id: string): ProposalDecision | undefined {
  return key === null ? undefined : readDecisions(key)[id]
}

export function decideProposal(key: Key, id: string, decision: ProposalDecision) {
  if (key === null) { return }
  const next = { ...readDecisions(key), [id]: decision }
  decisions.set(key, next)
  try { localStorage.setItem(proposalPrefix + key, JSON.stringify(next)) } catch { /* 只在本次打开时记住 */ }
  for (const fn of listeners) { fn() }
}

/** 采用：存成进行中的任务（第 1 步），成功后把卡片记为已采用 */
export function adoptProposal(key: Key, id: string, input: unknown): boolean {
  const plan = proposalPlan(input)
  if (key === null || !plan || !saveTask(key, plan)) { return false }
  decideProposal(key, id, 'adopted')
  return true
}
