import { useEffect, useRef, useState } from 'react'
import { showChat } from '../../services/mainView.js'
import {
  getSupervisor, initialRun, readMaterials, startSupervisor, updateRun, usageText,
  type Rule, type Run, type Target,
} from '../../services/supervisor.js'
import { openSettings } from '../settings/settingsDialogState.js'
import s from './SupervisorPage.module.css'

/** 流程条的三站：云端规划 → 本地执行 → 云端复核 */
export type Stage = 'plan' | 'work' | 'review'
const stages: { key: Stage; where: string; what: string }[] = [
  { key: 'plan', where: '云端', what: '规划' },
  { key: 'work', where: '本地', what: '执行' },
  { key: 'review', where: '云端', what: '复核' },
]

/** 按已收到的事件推断走到哪一站；没开始时为 null */
export function stageOf(run: Run | undefined): Stage | null {
  if (!run) {
    return null
  }
  if (!run.steps.length) {
    return 'plan'
  }
  return run.results.length < run.steps.length ? 'work' : 'review'
}

function Flow({ run }: { run: Run | undefined }) {
  const stage = stageOf(run)
  const at = stage ? stages.findIndex(x => x.key === stage) : -1
  return (
    <ol className={s.flow} aria-label="协作流程" data-state={run?.state ?? 'idle'}>
      {stages.map((x, i) => {
        const state = !run ? 'idle'
          : run.state === 'done' ? 'passed'
            : i < at ? 'passed' : i === at ? (run.state === 'running' ? 'active' : 'halted') : 'idle'
        return (
          <li key={x.key} className={s.node} data-state={state} aria-current={state === 'active' ? 'step' : undefined}>
            <span className={s.dot} aria-hidden />
            <small>{x.where}</small>
            <b>{x.what}</b>
          </li>
        )
      })}
    </ol>
  )
}

/** 主管页：侧栏「主管」打开，占满右侧主区域；离开页面即清空本次填写 */
export function SupervisorPage() {
  return <Panel close={showChat} />
}

function Progress({ run }: { run: Run }) {
  const [copy, setCopy] = useState('')
  const result = run.results.at(-1)
  return (
    <>
      <div className={s.phase} data-state={run.state} role="status" aria-live="polite">
        <span aria-hidden />{run.phase}
      </div>
      {run.usage && <div className={s.meters}>
        <span>主管　{usageText(run.usage.cloud)}</span>
        <span>本地　{usageText(run.usage.local)}</span>
      </div>}
      <ol className={s.steps}>
        {run.steps.map((step, i) => {
          const r = run.results[i]
          return (
            <li key={i}>
              <div className={s.line}><b>{i + 1}　{step.task}</b>
                <small>{r ? (r.ok ? '已返回' : '未完成') : run.state === 'running' ? '待返回' : '未完成'}</small>
              </div>
              <p>验收要求 · {step.check}</p>
              {r && <details open={i === run.results.length - 1}>
                <summary>本地结果{r.reads.length ? ` · 已读资料 ${r.reads.join('、')}` : ''}</summary>
                <pre>{r.text}</pre>
              </details>}
            </li>
          )
        })}
      </ol>
      {run.notes.length > 0 && (
        <section className={s.notes}><b>复核与返工记录</b>{run.notes.map((note, i) => <p key={i}>{note}</p>)}</section>
      )}
      {result?.ok && run.state !== 'running' &&
        <button type="button" className={s.action} onClick={() => {
          void navigator.clipboard.writeText(result.text).then(() => setCopy('已复制'), () => setCopy('复制失败，请手动选择正文'))
        }}>{copy || (run.state === 'done' ? '复制最终成果' : '复制最后一步结果')}</button>}
    </>
  )
}

function Panel({ close }: { close: () => void }) {
  const current = useRef<AbortController | null>(null)
  const file = useRef<HTMLInputElement>(null)
  const [target, setTarget] = useState<Target>()
  const [refresh, setRefresh] = useState(0)
  const [goal, setGoal] = useState('')
  const [calls, setCalls] = useState(2)
  const [cap, setCap] = useState(1024)
  const [materials, setMaterials] = useState<string[]>([])
  const [reading, setReading] = useState(false)
  const [fileError, setFileError] = useState('')
  const [error, setError] = useState('')
  const [scope, setScope] = useState<'status' | 'excerpt' | 'full'>('status')
  const share = scope !== 'status'
  const full = scope === 'full'
  const [launch, setLaunch] = useState(false)
  const [worker, setWorker] = useState('auto')
  const [rule, setRule] = useState<Rule>('auto')
  const [expected, setExpected] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const [run, setRun] = useState<Run>()
  const busy = run?.state === 'running'
  const needsValue = rule === 'exact' || rule === 'contains'
  const choices = target?.members.filter(m => !materials.length || m.tools) ?? []
  const incomplete = !target?.ready || target.busy || !choices.length || (!target.running && !launch)
    || !goal.trim() || reading || !!fileError || (needsValue && !expected.trim())

  // 离开页面时停止仍在派发的任务
  useEffect(() => () => current.current?.abort(), [])
  useEffect(() => {
    const request = new AbortController()
    setConfirmed(false)
    setTarget(undefined)
    setLaunch(false)
    setWorker('auto')
    setError('')
    void getSupervisor(request.signal).then(value => {
      if (!request.signal.aborted) { setTarget(value) }
    }, () => {
      if (!request.signal.aborted) { setError('无法读取工作台的主管状态，请检查服务并刷新') }
    })
    return () => request.abort()
  }, [refresh])

  const start = async () => {
    if (!target || incomplete || current.current || busy || !confirmed) { return }
    const request = new AbortController()
    current.current = request
    setConfirmed(false)
    setRun(initialRun())
    try {
      await startSupervisor({
        target: target.target, goal: goal.trim(), calls, cap, materials, share, full, confirmed,
        worker, launch, rule, expected: needsValue ? expected : '',
      }, request.signal, event => {
        if (!request.signal.aborted) { setRun(prev => prev && updateRun(prev, event)) }
      })
    } catch (e) {
      const aborted = request.signal.aborted
      setRun(prev => prev && prev.state === 'running' ? {
        ...prev, state: aborted ? 'stopped' : 'error',
        phase: aborted ? '已停止，不再派发。已发出的请求仍可能计费' : e instanceof Error ? e.message : '主管连接中断',
      } : prev)
    } finally {
      if (current.current === request) { current.current = null }
    }
  }

  const pick = async (files: File[]) => {
    setReading(true)
    setWorker('auto')
    setLaunch(false)
    setMaterials([])
    setFileError('')
    setScope('status')
    setConfirmed(false)
    try {
      setMaterials(await readMaterials(files))
    } catch (e) {
      setFileError(e instanceof TypeError ? '文件需要保存为 UTF-8 文本' : e instanceof Error ? e.message : '读取文件失败')
    } finally {
      setReading(false)
    }
  }
  const why = error || target?.reason || (target?.busy ? '已有主管任务在执行' : '')
  return (
    <section className={s.panel} aria-labelledby="supervisor-title">
      <header>
        <div>
          <small>INKFALL　/　仅本次</small>
          <h2 id="supervisor-title">云端主管</h2>
          <p>云端模型拆解与复核，本地模型逐步执行。只用于可以公开的任务。</p>
        </div>
        <button type="button" className={s.close} aria-label="返回对话并清空" title="返回对话" disabled={busy}
          onClick={close}>×</button>
      </header>
      <div className={s.body}>
        <Flow run={run} />
        <div className={s.models}>
          <div><small>云端 · 规划与复核</small><b>{target?.cloud || '待配置'}</b><p>{target?.host}</p></div>
          <span aria-hidden>→</span>
          <div><small>本地 · 逐步执行</small><b>{run?.worker || target?.local || choices.find(m => m.id === worker)?.name || (choices.length ? '主管自动选派' : '待配置')}</b><p>{target?.running ? '保留已运行模型' : '仅本次临时启动'}</p></div>
        </div>
        {run ? <>
          <p className={s.goal}>{goal}</p>
          <small>主管最多 {calls} 次 · 单次输出上限 {cap} token · {full ? '核对完整公开成果' : share ? '检查每步前 480 字' : '仅回传状态'}</small>
          {run.why && <p>选派依据 · {run.why}</p>}
          <Progress run={run} />
        </> : <>
          {why && <p role="alert" className={s.warn}>{why}</p>}
          <div className={s.links}>
            <button type="button" onClick={() => openSettings('remote')}>外部接口设置 ↗</button>
            <button type="button" onClick={() => openSettings('local')}>本地模型设置 ↗</button>
            <button type="button" onClick={() => setRefresh(n => n + 1)}>刷新状态</button>
          </div>
          {target && <details className={s.policy}>
            <summary>主管工作守则</summary>
            <ol>{target.rules.map(rule => <li key={rule}>{rule}</li>)}</ol>
          </details>}
          <label className={s.field}>公开目标
            <textarea rows={3} maxLength={1200} value={goal} spellCheck={false}
              placeholder="例如，比较两种排序算法，给出适用场景和测试用例。请勿填写私密信息。"
              onChange={e => { setGoal(e.target.value); setConfirmed(false) }} />
          </label>
          <div className={s.line}>
            <label className={s.field}>本地执行者
              <select value={worker} onChange={e => { setWorker(e.target.value); setConfirmed(false); setLaunch(false) }}>
                <option value="auto">主管自动选派 · {choices.length} 个候选</option>
                {choices.map(m => <option key={m.id} value={m.id}>{m.id} · {m.name}</option>)}
              </select>
            </label>
            <label className={s.field}>验收方式
              <select value={rule} onChange={e => {
                setRule(e.target.value as Rule); setExpected(''); setConfirmed(false)
              }}>
                <option value="auto">自动复核</option>
                <option value="json">同时检查 JSON 格式</option>
                <option value="contains">同时检查指定文字</option>
                <option value="exact">同时比对预期答案</option>
              </select>
            </label>
          </div>
          {needsValue && <label className={s.field}>仅在本机比对，不提示给模型
            <textarea rows={2} maxLength={240} value={expected} spellCheck={false}
              placeholder={rule === 'exact' ? '预期答案，忽略首尾空白' : '结果必须包含的文字'}
              onChange={e => { setExpected(e.target.value); setConfirmed(false) }} />
          </label>}
          {choices.length > 0 && <details className={s.policy}>
            <summary>执行者记录 · {materials.length ? '资料任务' : '普通任务'} · 仅本次应用运行期间</summary>
            {choices.map(m => {
              const score = materials.length ? m.docs : m.text
              return <div className={s.member} key={m.id}>
                <b>{m.id}　{m.name}</b>
                <p>{m.tools ? '支持资料工具' : '文本任务'} · 档案上下文上限 {m.context}</p>
                <p>{score.runs
                  ? `任务 ${score.runs} · 交付 ${score.delivered} · 通过 ${score.accepted} · 失败 ${score.failed} · 待核 ${score.unknown} · 返工 ${score.reworked}`
                  : '未测，暂无成绩'}</p>
              </div>
            })}
            <p>通过表示本流程复核通过，并非真实准确率。本地复核由同一模型在新上下文中完成。</p>
          </details>}
          {target?.ready && !choices.length && <p role="alert" className={s.warn}>资料任务需要支持工具的本地模型。</p>}
          {target?.ready && !target.running && choices.length > 0 && <label className={s.check}>
            <input type="checkbox" checked={launch} onChange={e => { setLaunch(e.target.checked); setConfirmed(false) }} />
            允许本次启动{worker === 'auto' ? '候选中的一个模型' : '指定模型'}，结束时自动释放。可能占用显卡，请避开其他重负载。
          </label>}
          <div className={s.line}>
            <label className={s.field}>主管调用上限
              <select value={calls} onChange={e => { setCalls(Number(e.target.value)); setConfirmed(false) }}>
                <option value="2">2 次 · 规划和复核</option>
                <option value="3">3 次 · 允许一次返工</option>
              </select>
            </label>
            <label className={s.field}>主管单次输出上限
              <select value={cap} onChange={e => { setCap(Number(e.target.value)); setConfirmed(false) }}>
                <option value="1024">1024 token</option><option value="2048">2048 token</option>
              </select>
            </label>
          </div>
          <section className={s.docs}>
            <label className={s.field}>本地资料（可选）
              <input type="file" ref={file} disabled={reading} multiple accept=".txt,.md,.csv,.json"
                onChange={e => void pick(Array.from(e.target.files ?? []))} />
            </label>
            {(materials.length > 0 || fileError) && <button type="button" onClick={() => {
              if (file.current) { file.current.value = '' }
              void pick([])
            }}>清除资料</button>}
            {fileError && <p role="alert" className={s.warn}>{fileError}</p>}
            <p>仅本地模型按编号读取。最多 3 份 UTF-8 文本，合计编码后 18000 字节以内。禁用命令和文件写入。</p>
          </section>
          <label className={s.field}>交给主管核对的内容
            <select value={scope} disabled={!!materials.length || reading || !!fileError}
              onChange={e => { setScope(e.target.value as typeof scope); setConfirmed(false) }}>
              <option value="status">只发状态 · 正文留在本地</option>
              <option value="excerpt">公开摘录 · 每个成功步骤前 480 字</option>
              <option value="full">完整公开成果 · 每轮合计最多 6000 字</option>
            </select>
          </label>
          {share && <p className={s.warn}>每次复核都会发送{full ? '全部成功步骤的正文，超过上限将停止外发' : '各成功步骤的摘录'}，包含返工后的结果。请只用于公开内容。</p>}
          <label className={s.check}>
            <input type="checkbox" checked={confirmed} disabled={incomplete}
              onChange={e => setConfirmed(e.target.checked)} />
            我确认目标可以公开，同意向 {target?.host || '所选主管'} 发送目标、匿名能力与成绩、资料数量、计划、执行和复核状态{full ? '和完整公开成果' : share ? '和结果摘录' : ''}。
          </label>
          <p>聊天、记忆、文件名和资料正文不会发给主管。仅回传状态时，由本地模型另开上下文检查答案。复核仍可能出错。接口可能计费。</p>
        </>}
      </div>
      <footer>
        <span>离开本页即清空本次填写</span>
        {run ? busy
          ? <button type="button" className={s.stop} onClick={() => current.current?.abort()}>停止任务</button>
          : <button type="button" className={s.action} onClick={() => {
            setRun(undefined)
            setMaterials([])
            setScope('status')
            setRefresh(n => n + 1)
          }}>返回编辑 · 清除资料</button>
          : <button type="button" className={s.primary} disabled={!confirmed || incomplete}
            onClick={() => void start()}>开始协作 →</button>}
      </footer>
    </section>
  )
}
