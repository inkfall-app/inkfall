type Pick = (zh: string, en: string) => string
/** 界面语言由页面传进来，这个文件不依赖别的模块（测试直接用 Node 加载它） */
let bilingual: Pick = (zh) => zh
export const setSupervisorText = (pick: Pick) => { bilingual = pick }

export type Score = { runs: number; delivered: number; accepted: number; reworked: number; failed: number; unknown: number }
export type Rule = 'auto' | 'exact' | 'contains' | 'json'
export type Target = {
  rules: string[]
  running: boolean
  members: { id: string; name: string; tools: boolean; context: number; text: Score; docs: Score }[]
  target: string
  cloud: string
  host: string
  local: string
  ready: boolean
  busy: boolean
  reason: string
}
type Meter = { calls: number; input: number; output: number; reported: number }
type Step = { task: string; check: string }
type Result = { ok: boolean; text: string; reads: number[] }
type Event =
  | { type: 'phase' | 'done' | 'error'; text: string }
  | { type: 'usage'; usage: { cloud: Meter; local: Meter } }
  | { type: 'plan'; steps: Step[]; worker: string; why: string }
  | { type: 'read'; step: number; id: number }
  | { type: 'result'; step: number } & Result
  | { type: 'verification'; step: number; verdict: 'fail' | 'pass' | 'unknown'; reason: string; quote?: string }
  | { type: 'review'; message: string; evidence?: string; decision: 'accept' | 'stop' | 'revise' }
  | { type: 'revise'; step: number; instruction: string }

export type Run = {
  phase: string
  state: 'running' | 'done' | 'error' | 'stopped'
  steps: Step[]
  results: Result[]
  worker?: string
  why?: string
  notes: string[]
  usage?: { cloud: Meter; local: Meter }
}
export type Job = {
  target: string
  goal: string
  calls: number
  cap: number
  share: boolean
  full: boolean
  materials: string[]
  worker: string
  launch: boolean
  rule: Rule
  expected: string
  confirmed: boolean
}
const path = '/api/supervisor'
export const initialRun = (): Run => ({
  phase: bilingual('正在连接主管', 'Connecting to the supervisor'), state: 'running', steps: [], results: [], notes: [],
})

export function updateRun(run: Run, event: Event): Run {
  if (run.state !== 'running') { return run }
  switch (event.type) {
    case 'phase': return { ...run, phase: event.text }
    case 'usage': return { ...run, usage: event.usage }
    case 'plan': return { ...run, steps: event.steps, worker: event.worker, why: event.why }
    case 'read': return { ...run, phase: bilingual(`第 ${event.step} 步 · 本地读取资料 ${event.id}`, `Step ${event.step} · reading file ${event.id} locally`) }
    case 'result': {
      const results = run.results.slice()
      results[event.step - 1] = { text: event.text, reads: event.reads, ok: event.ok }
      return { ...run, results }
    }
    case 'verification': {
      const result = { pass: bilingual('通过', 'passed'), fail: bilingual('失败', 'failed'), unknown: bilingual('待人工核验', 'needs a human check') }[event.verdict]
      const quote = event.quote ? bilingual('　引文「', '　quote “') + event.quote + bilingual('」', '”') : ''
      return { ...run, notes: [...run.notes, bilingual(`本地复核 · ${result} · 第 ${event.step} 步　`, `Local review · ${result} · step ${event.step}　`) + event.reason + quote] }
    }
    case 'review': return { ...run, notes: [
      ...run.notes, bilingual('主管 · ', 'Supervisor · ') + event.message + (event.evidence ? bilingual('　引文「', '　quote “') + event.evidence + bilingual('」', '”') : ''),
    ] }
    case 'revise': return {
      ...run, results: run.results.slice(0, event.step - 1),
      notes: [...run.notes, bilingual(`从第 ${event.step} 步重新执行 · `, `Redo from step ${event.step} · `) + event.instruction],
    }
    case 'done':
    case 'error': return { ...run, phase: event.text, state: event.type }
  }
}

export function usageText(meter: Meter) {
  const { reported, calls, input, output } = meter
  if (!calls) { return bilingual('尚未调用', 'Not called yet') }
  const count = bilingual(`${calls} 次`, `${calls} ${calls === 1 ? 'call' : 'calls'}`)
  if (!reported) { return count + bilingual(' · 用量未返回', ' · usage not reported') }
  return bilingual(`${count} · 输入 ${input} / 输出 ${output} token${reported < calls ? '（部分）' : ''}`,
    `${count} · ${input} in / ${output} out tokens${reported < calls ? ' (partial)' : ''}`)
}

export async function getSupervisor(signal: AbortSignal): Promise<Target> {
  const response = await fetch(path, { cache: 'no-store', signal, redirect: 'error' })
  if (!response.ok) { throw new Error(bilingual('读取模型状态失败', 'Can’t read the model status')) }
  return response.json()
}

// Names, paths and file handles never enter the request; even file text goes only to loopback.
export async function readMaterials(files: File[]) {
  if (files.length > 3 || files.some(f => !/\.(?:txt|md|csv|json)$/i.test(f.name) || f.size > 18000)) {
    throw new Error(bilingual('请选择最多 3 份较小的 TXT、MD、CSV 或 JSON 文件', 'Choose up to 3 small TXT, MD, CSV or JSON files'))
  }
  const materials = await Promise.all(files.map(async file =>
    new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
  ))
  if (materials.some(text => !text.trim() || text.includes('\0'))
      || new TextEncoder().encode(JSON.stringify(materials)).byteLength > 18000) {
    throw new Error(bilingual('需要非空 UTF-8 文本，合计编码后最多 18000 字节', 'Files must be non-empty UTF-8 text, 18,000 encoded bytes in total at most'))
  }
  return materials
}

export async function startSupervisor(job: Job, signal: AbortSignal, onEvent: (e: Event) => void) {
  const { goal, calls, cap, share, full, target, materials, worker, launch, rule, expected, confirmed } = job
  if (!confirmed || (full && !share) || (materials.length > 0 && share)) { throw new Error(bilingual('请重新确认外发范围', 'Confirm again what may be sent')) }
  const response = await fetch(path, {
    method: 'POST', signal, cache: 'no-store', redirect: 'error',
    headers: { 'content-type': 'application/json', 'x-inkfall-supervisor': '1' },
    body: JSON.stringify({ goal, calls, cap, share, full, target, materials, worker, launch, rule, expected, confirmed }),
  })
  if (!response.ok) {
    const data = await response.json().catch(() => null)
    throw new Error(data?.error ?? bilingual(`主管接口返回 HTTP ${response.status}`, `Supervisor returned HTTP ${response.status}`))
  }
  if (!response.body) { throw new Error(bilingual('主管未返回进度流', 'The supervisor sent no progress')) }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  let terminal = false
  try {
    while (!terminal) {
      const { value, done } = await reader.read()
      if (done) { break }
      const lines = (buffer + value).split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.trim()) { continue }
        const event: Event = JSON.parse(line)
        onEvent(event)
        terminal = event.type === 'done' || event.type === 'error'
        if (terminal) { break }
      }
    }
    if (!terminal) { throw new Error(bilingual('连接已中断，未收到最终验收结果', 'Disconnected before the final result arrived')) }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
