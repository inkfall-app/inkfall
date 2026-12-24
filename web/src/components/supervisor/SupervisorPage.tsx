import { useEffect, useRef, useState } from 'react'
import { showChat } from '../../services/mainView.js'
import {
  getSupervisor, initialRun, readMaterials, setSupervisorText, startSupervisor, updateRun, usageText,
  type Rule, type Run, type Target,
} from '../../services/supervisor.js'
import { bilingual, useBilingual } from '../../i18n/index.js'
import { openSettings } from '../settings/settingsDialogState.js'
import s from './SupervisorPage.module.css'

/** 流程条的三站：云端规划 → 本地执行 → 云端复核 */
export type Stage = 'plan' | 'work' | 'review'
const stages: { key: Stage; where: [string, string]; what: [string, string] }[] = [
  { key: 'plan', where: ['云端', 'Cloud'], what: ['规划', 'Plan'] },
  { key: 'work', where: ['本地', 'Local'], what: ['执行', 'Work'] },
  { key: 'review', where: ['云端', 'Cloud'], what: ['复核', 'Review'] },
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
  const tr = useBilingual()
  const stage = stageOf(run)
  const at = stage ? stages.findIndex(x => x.key === stage) : -1
  return (
    <ol className={s.flow} aria-label={tr('协作流程', 'Workflow')} data-state={run?.state ?? 'idle'}>
      {stages.map((x, i) => {
        const state = !run ? 'idle'
          : run.state === 'done' ? 'passed'
            : i < at ? 'passed' : i === at ? (run.state === 'running' ? 'active' : 'halted') : 'idle'
        return (
          <li key={x.key} className={s.node} data-state={state} aria-current={state === 'active' ? 'step' : undefined}>
            <span className={s.dot} aria-hidden />
            <small>{tr(...x.where)}</small>
            <b>{tr(...x.what)}</b>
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
  const tr = useBilingual()
  const [copy, setCopy] = useState('')
  const result = run.results.at(-1)
  return (
    <>
      <div className={s.phase} data-state={run.state} role="status" aria-live="polite">
        <span aria-hidden />{run.phase}
      </div>
      {run.usage && <div className={s.meters}>
        <span>{tr('主管', 'Supervisor')}　{usageText(run.usage.cloud)}</span>
        <span>{tr('本地', 'Local')}　{usageText(run.usage.local)}</span>
      </div>}
      <ol className={s.steps}>
        {run.steps.map((step, i) => {
          const r = run.results[i]
          return (
            <li key={i}>
              <div className={s.line}><b>{i + 1}　{step.task}</b>
                <small>{r ? (r.ok ? tr('已返回', 'Returned') : tr('未完成', 'Not finished')) : run.state === 'running' ? tr('待返回', 'Waiting') : tr('未完成', 'Not finished')}</small>
              </div>
              <p>{tr('验收要求', 'Acceptance')} · {step.check}</p>
              {r && <details open={i === run.results.length - 1}>
                <summary>{tr('本地结果', 'Local result')}{r.reads.length ? tr(' · 已读资料 ', ' · read files ') + r.reads.join(tr('、', ', ')) : ''}</summary>
                <pre>{r.text}</pre>
              </details>}
            </li>
          )
        })}
      </ol>
      {run.notes.length > 0 && (
        <section className={s.notes}><b>{tr('复核与返工记录', 'Reviews and rework')}</b>{run.notes.map((note, i) => <p key={i}>{note}</p>)}</section>
      )}
      {result?.ok && run.state !== 'running' &&
        <button type="button" className={s.action} onClick={() => {
          void navigator.clipboard.writeText(result.text).then(() => setCopy(tr('已复制', 'Copied')), () => setCopy(tr('复制失败，请手动选择正文', 'Copy failed. Select the text yourself')))
        }}>{copy || (run.state === 'done' ? tr('复制最终成果', 'Copy final result') : tr('复制最后一步结果', 'Copy last step result'))}</button>}
    </>
  )
}

function Panel({ close }: { close: () => void }) {
  const tr = useBilingual()
  setSupervisorText(tr)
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
      if (!request.signal.aborted) { setError(bilingual('无法读取工作台的主管状态，请检查服务并刷新', 'Can’t read the supervisor status. Check the service and refresh')) }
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
        phase: aborted ? tr('已停止，不再派发。已发出的请求仍可能计费', 'Stopped. Nothing more will be sent; requests already sent may still be billed') : e instanceof Error ? e.message : tr('主管连接中断', 'Supervisor disconnected'),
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
      setFileError(e instanceof TypeError ? tr('文件需要保存为 UTF-8 文本', 'Save the file as UTF-8 text') : e instanceof Error ? e.message : tr('读取文件失败', 'Can’t read the file'))
    } finally {
      setReading(false)
    }
  }
  const why = error || target?.reason || (target?.busy ? tr('已有主管任务在执行', 'A supervisor task is already running') : '')
  return (
    <section className={s.panel} aria-labelledby="supervisor-title">
      <header>
        <div>
          <small>{tr('INKFALL　/　仅本次', 'INKFALL　/　this run only')}</small>
          <h2 id="supervisor-title">{tr('云端主管', 'Cloud supervisor')}</h2>
          <p>{tr('云端模型拆解与复核，本地模型逐步执行。只用于可以公开的任务。', 'A cloud model plans and reviews while a local model does each step. Only use it for tasks you can make public.')}</p>
        </div>
        <button type="button" className={s.close} aria-label={tr('返回对话并清空', 'Back to chat and clear')} title={tr('返回对话', 'Back to chat')} disabled={busy}
          onClick={close}>×</button>
      </header>
      <div className={s.body}>
        <Flow run={run} />
        <div className={s.models}>
          <div><small>{tr('云端 · 规划与复核', 'Cloud · plan and review')}</small><b>{target?.cloud || tr('待配置', 'Not set up')}</b><p>{target?.host}</p></div>
          <span aria-hidden>→</span>
          <div><small>{tr('本地 · 逐步执行', 'Local · step by step')}</small><b>{run?.worker || target?.local || choices.find(m => m.id === worker)?.name || (choices.length ? tr('主管自动选派', 'Chosen by the supervisor') : tr('待配置', 'Not set up'))}</b><p>{target?.running ? tr('保留已运行模型', 'Keeps the running model') : tr('仅本次临时启动', 'Started for this run only')}</p></div>
        </div>
        {run ? <>
          <p className={s.goal}>{goal}</p>
          <small>{tr('主管最多 ', 'Up to ')}{calls}{tr(' 次 · 单次输出上限 ', ' supervisor calls · max output ')}{cap} token · {full ? tr('核对完整公开成果', 'checks the full public result') : share ? tr('检查每步前 480 字', 'checks the first 480 characters of each step') : tr('仅回传状态', 'status only')}</small>
          {run.why && <p>{tr('选派依据', 'Why this model')} · {run.why}</p>}
          <Progress run={run} />
        </> : <>
          {why && <p role="alert" className={s.warn}>{why}</p>}
          <div className={s.links}>
            <button type="button" onClick={() => openSettings('remote')}>{tr('外部接口设置 ↗', 'Remote API settings ↗')}</button>
            <button type="button" onClick={() => openSettings('local')}>{tr('本地模型设置 ↗', 'Local model settings ↗')}</button>
            <button type="button" onClick={() => setRefresh(n => n + 1)}>{tr('刷新状态', 'Refresh')}</button>
          </div>
          {target && <details className={s.policy}>
            <summary>{tr('主管工作守则', 'Supervisor rules')}</summary>
            <ol>{target.rules.map(rule => <li key={rule}>{rule}</li>)}</ol>
          </details>}
          <label className={s.field}>{tr('公开目标', 'Public goal')}
            <textarea rows={3} maxLength={1200} value={goal} spellCheck={false}
              placeholder={tr('例如，比较两种排序算法，给出适用场景和测试用例。请勿填写私密信息。', 'For example: compare two sorting algorithms with use cases and tests. Don’t enter private information.')}
              onChange={e => { setGoal(e.target.value); setConfirmed(false) }} />
          </label>
          <div className={s.line}>
            <label className={s.field}>{tr('本地执行者', 'Local worker')}
              <select value={worker} onChange={e => { setWorker(e.target.value); setConfirmed(false); setLaunch(false) }}>
                <option value="auto">{tr('主管自动选派', 'Chosen by the supervisor')} · {choices.length} {tr('个候选', 'candidates')}</option>
                {choices.map(m => <option key={m.id} value={m.id}>{m.id} · {m.name}</option>)}
              </select>
            </label>
            <label className={s.field}>{tr('验收方式', 'Acceptance check')}
              <select value={rule} onChange={e => {
                setRule(e.target.value as Rule); setExpected(''); setConfirmed(false)
              }}>
                <option value="auto">{tr('自动复核', 'Automatic review')}</option>
                <option value="json">{tr('同时检查 JSON 格式', 'Also check JSON format')}</option>
                <option value="contains">{tr('同时检查指定文字', 'Also check for given text')}</option>
                <option value="exact">{tr('同时比对预期答案', 'Also compare with the expected answer')}</option>
              </select>
            </label>
          </div>
          {needsValue && <label className={s.field}>{tr('仅在本机比对，不提示给模型', 'Compared on this computer only, never shown to the model')}
            <textarea rows={2} maxLength={240} value={expected} spellCheck={false}
              placeholder={rule === 'exact' ? tr('预期答案，忽略首尾空白', 'Expected answer; leading and trailing spaces are ignored') : tr('结果必须包含的文字', 'Text the result must contain')}
              onChange={e => { setExpected(e.target.value); setConfirmed(false) }} />
          </label>}
          {choices.length > 0 && <details className={s.policy}>
            <summary>{tr('执行者记录', 'Worker record')} · {materials.length ? tr('资料任务', 'tasks with files') : tr('普通任务', 'text tasks')} · {tr('仅本次应用运行期间', 'since the app started')}</summary>
            {choices.map(m => {
              const score = materials.length ? m.docs : m.text
              return <div className={s.member} key={m.id}>
                <b>{m.id}　{m.name}</b>
                <p>{m.tools ? tr('支持资料工具', 'Can read files') : tr('文本任务', 'Text only')} · {tr('档案上下文上限', 'context limit')} {m.context}</p>
                <p>{score.runs
                  ? tr(`任务 ${score.runs} · 交付 ${score.delivered} · 通过 ${score.accepted} · 失败 ${score.failed} · 待核 ${score.unknown} · 返工 ${score.reworked}`,
                    `Tasks ${score.runs} · delivered ${score.delivered} · passed ${score.accepted} · failed ${score.failed} · unchecked ${score.unknown} · reworked ${score.reworked}`)
                  : tr('未测，暂无成绩', 'No results yet')}</p>
              </div>
            })}
            <p>{tr('通过表示本流程复核通过，并非真实准确率。本地复核由同一模型在新上下文中完成。', '“Passed” means it passed this review, not a measured accuracy. Local review uses the same model in a fresh context.')}</p>
          </details>}
          {target?.ready && !choices.length && <p role="alert" className={s.warn}>{tr('资料任务需要支持工具的本地模型。', 'Tasks with files need a local model that supports tools.')}</p>}
          {target?.ready && !target.running && choices.length > 0 && <label className={s.check}>
            <input type="checkbox" checked={launch} onChange={e => { setLaunch(e.target.checked); setConfirmed(false) }} />
            {tr('允许本次启动', 'Allow starting ')}{worker === 'auto' ? tr('候选中的一个模型', 'one of the candidates') : tr('指定模型', 'the chosen model')}{tr('，结束时自动释放。可能占用显卡，请避开其他重负载。', ' for this run; it stops at the end. It may use the GPU, so avoid other heavy work.')}
          </label>}
          <div className={s.line}>
            <label className={s.field}>{tr('主管调用上限', 'Supervisor call limit')}
              <select value={calls} onChange={e => { setCalls(Number(e.target.value)); setConfirmed(false) }}>
                <option value="2">{tr('2 次 · 规划和复核', '2 · plan and review')}</option>
                <option value="3">{tr('3 次 · 允许一次返工', '3 · allows one rework')}</option>
              </select>
            </label>
            <label className={s.field}>{tr('主管单次输出上限', 'Max output per call')}
              <select value={cap} onChange={e => { setCap(Number(e.target.value)); setConfirmed(false) }}>
                <option value="1024">1024 token</option><option value="2048">2048 token</option>
              </select>
            </label>
          </div>
          <section className={s.docs}>
            <label className={s.field}>{tr('本地资料（可选）', 'Local files (optional)')}
              <input type="file" ref={file} disabled={reading} multiple accept=".txt,.md,.csv,.json"
                onChange={e => void pick(Array.from(e.target.files ?? []))} />
            </label>
            {(materials.length > 0 || fileError) && <button type="button" onClick={() => {
              if (file.current) { file.current.value = '' }
              void pick([])
            }}>{tr('清除资料', 'Clear files')}</button>}
            {fileError && <p role="alert" className={s.warn}>{fileError}</p>}
            <p>{tr('仅本地模型按编号读取。最多 3 份 UTF-8 文本，合计编码后 18000 字节以内。禁用命令和文件写入。', 'Read by number, by the local model only. Up to 3 UTF-8 text files, 18,000 encoded bytes in total. Commands and file writes are off.')}</p>
          </section>
          <label className={s.field}>{tr('交给主管核对的内容', 'What the supervisor can check')}
            <select value={scope} disabled={!!materials.length || reading || !!fileError}
              onChange={e => { setScope(e.target.value as typeof scope); setConfirmed(false) }}>
              <option value="status">{tr('只发状态 · 正文留在本地', 'Status only · text stays local')}</option>
              <option value="excerpt">{tr('公开摘录 · 每个成功步骤前 480 字', 'Public excerpt · first 480 characters of each successful step')}</option>
              <option value="full">{tr('完整公开成果 · 每轮合计最多 6000 字', 'Full public result · up to 6,000 characters per round')}</option>
            </select>
          </label>
          {share && <p className={s.warn}>{tr('每次复核都会发送', 'Each review sends ')}{full ? tr('全部成功步骤的正文，超过上限将停止外发', 'the full text of every successful step (nothing is sent over the limit)') : tr('各成功步骤的摘录', 'an excerpt of each successful step')}{tr('，包含返工后的结果。请只用于公开内容。', ', including reworked results. Use it for public content only.')}</p>}
          <label className={s.check}>
            <input type="checkbox" checked={confirmed} disabled={incomplete}
              onChange={e => setConfirmed(e.target.checked)} />
            {tr('我确认目标可以公开，同意向 ', 'The goal can be public. I agree to send ')}{target?.host || tr('所选主管', 'the chosen supervisor')}{tr(' 发送目标、匿名能力与成绩、资料数量、计划、执行和复核状态', ' the goal, anonymous abilities and results, number of files, plan, and work and review status')}{full ? tr('和完整公开成果', ', plus the full public result') : share ? tr('和结果摘录', ', plus result excerpts') : ''}{tr('。', '.')}
          </label>
          <p>{tr('聊天、记忆、文件名和资料正文不会发给主管。仅回传状态时，由本地模型另开上下文检查答案。复核仍可能出错。接口可能计费。', 'Chats, memories, file names and file contents are never sent to the supervisor. With status only, the local model checks the answer in a fresh context. Reviews can still be wrong, and the API may charge you.')}</p>
        </>}
      </div>
      <footer>
        <span>{tr('离开本页即清空本次填写', 'Leaving this page clears the form')}</span>
        {run ? busy
          ? <button type="button" className={s.stop} onClick={() => current.current?.abort()}>{tr('停止任务', 'Stop task')}</button>
          : <button type="button" className={s.action} onClick={() => {
            setRun(undefined)
            setMaterials([])
            setScope('status')
            setRefresh(n => n + 1)
          }}>{tr('返回编辑 · 清除资料', 'Back to editing · clear files')}</button>
          : <button type="button" className={s.primary} disabled={!confirmed || incomplete}
            onClick={() => void start()}>{tr('开始协作 →', 'Start →')}</button>}
      </footer>
    </section>
  )
}
