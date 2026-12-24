import { useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  blankTask, getTask, pauseTask, saveTask, subscribeTask, validPlan, type Limit, type TaskPlan,
} from '../../services/chat/localTask.js'
import { useBilingual } from '../../i18n/index.js'
import s from './TaskBar.module.css'

type Props = {
  available?: boolean
  /** 本机直连但暂不可用：保留灰色入口，避免刷新工具状态时整条消失 */
  waiting?: boolean
  sessionId: string | null
  streaming: boolean
  draftText: string
  onStop: () => void
}

function Mark({ done }: { done?: boolean }) {
  return (
    <svg aria-hidden="true" className={s.mark} width="17" height="17" viewBox="0 0 20 20" fill="none"
      stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      {done ? <><circle cx="10" cy="10" r="7.6" /><path d="M6 10l2.7 2.7L14 7.3" /></> :
        <><path d="M4 17V4m0 0c4-4 8 3 13-1v9c-5 4-9-3-13 1" /><path d="M2 17h4" /></>}
    </svg>
  )
}

export function TaskBar({ sessionId, streaming, draftText, onStop, available = true, waiting = false }: Props) {
  const tr = useBilingual()
  const { plan, count, volatile, held } = useSyncExternalStore(subscribeTask,
    () => getTask(sessionId), () => getTask(sessionId))
  const [editing, setEditing] = useState(false)
  const running = plan?.mode === 'active'
  // 模型或路由切换时仍给出暂停入口，避免隐藏任务拦截续写。
  if (!available && !running && !held && !waiting) { return null }
  if ((!available && running) || (held && !running)) {
    return <div className={s.host}>
      <div className={s.bar} role="status">
        <span className={s.warn}>{running
          ? tr('本机工具暂不可用。请先暂停固定任务，再使用当前模型。', 'Local tools are unavailable. Pause the pinned task before using this model.')
          : tr('已暂停固定任务，原回答已保留。确认当前模型后可再次续写。', 'Pinned task paused; the reply was kept. Check the current model, then continue the reply.')}</span>
        <button type="button" className={s.small} onClick={() => {
          if (running) {
            if (streaming) { onStop() }
            pauseTask(sessionId)
          } else { saveTask(sessionId, plan) }
        }}>{running ? (streaming ? tr('停止并暂停', 'Stop and pause') : tr('暂停', 'Pause')) : tr('知道了', 'Got it')}</button>
      </div>
    </div>
  }
  const done = plan?.mode === 'done'
  const title = plan ? plan.goal : tr('固定任务', 'Pinned task')
  const counter = running && count
    ? (streaming ? tr('本次回执 ', 'Tool results now ') : tr('上次回执 ', 'Tool results last time ')) + count.used + (plan.limit === null ? '' : '/' + plan.limit)
    : ''
  const detail = count && running ? [
    counter, count.errors ? count.errors + tr(' 次失败', ' failed') : '', count.repeats ? count.repeats + tr(' 次重复', ' repeated') : '',
  ].filter(Boolean).join(' · ') : ''
  return (
    <div className={s.host}>
      <div className={s.bar} data-mode={plan?.mode ?? 'off'}>
        <button type="button" className={s.open} disabled={(!plan && streaming) || !available}
          aria-haspopup="dialog" aria-label={plan ? tr('查看与编辑任务 ', 'View and edit task ') + title : tr('固定任务', 'Pinned task')}
          onClick={() => setEditing(true)} title={!available ? tr('本机模型暂不可用，就绪后可设置固定任务', 'The local model is not ready. You can pin a task once it is.')
            : plan ? title : tr('把目标固定在本地对话，按步骤控制查询次数', 'Pin a goal to this local chat and limit tool calls step by step')}>
          <Mark done={done} />
          <span className={s.labels}>
            <span className={s.ellipsis} dir="auto">{title}</span>
            {plan && <span className={s.position}>
              {done ? tr('已完成 · 不再发送', 'Done · no longer sent') : running
                ? tr('第 ', 'Step ') + (plan.index + 1) + '/' + plan.steps.length + tr(' 步 · ', ' · ') + plan.steps[plan.index]
                : tr('已暂停 · 不随消息发送', 'Paused · not sent with messages')}
            </span>}
          </span>
        </button>
        {running && <span className={s.meter} role="status" title={detail}>
          {counter || (plan.limit === null ? tr('沿用原上限', 'Default limit') : plan.limit === 0 ? tr('只总结', 'Summary only') : tr('每次最多 ', 'Up to ') + plan.limit + tr(' 次', ' calls each'))}
          {!!count?.errors && <span className={s.warn}> · {count.errors} {tr('失败', 'failed')}</span>}
        </span>}
        {plan && !done && <button type="button" className={s.small} disabled={(streaming && !running) || !available}
          onClick={() => {
            if (running) {
              if (streaming) { onStop() }
              pauseTask(sessionId)
            } else { saveTask(sessionId, { ...plan, mode: 'active' }) }
          }}>{running ? (streaming ? tr('停止并暂停', 'Stop and pause') : tr('暂停', 'Pause')) : tr('继续', 'Resume')}</button>}
      </div>
      {held && <span className={s.warn} role="status">
        {tr('已保留原回答。要续写请先暂停任务，再点续写。要沿用本轮工具上限，请新发一条提问。',
          'The reply was kept. To continue it, pause the task first. To keep this turn’s tool limit, send a new message.')}
      </span>}
      {volatile && <span className={s.warn} role="alert">{tr('本地存储不可用或记录异常。重启后请重新核对任务。', 'Local storage is unavailable or damaged. Check the task again after a restart.')}</span>}
      {editing && <TaskEditor original={plan} draftText={draftText} locked={streaming}
        unsent={sessionId === null} detail={detail} close={() => setEditing(false)}
        apply={value => { if (saveTask(sessionId, value)) { setEditing(false) } }} />}
    </div>
  )
}

type EditorProps = {
  original?: TaskPlan
  /** 初始草稿（模型提议的任务）；不给就用 original 或空白任务 */
  initial?: TaskPlan
  locked: boolean
  draftText: string
  unsent: boolean
  detail: string
  close: () => void
  apply: (plan?: TaskPlan) => void
}

export function TaskEditor({ original, initial, locked, draftText, unsent, detail, close, apply }: EditorProps) {
  const tr = useBilingual()
  const [draft, setDraft] = useState<TaskPlan>(() => initial ?? original ?? blankTask())
  const [clearing, setClearing] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  useLayoutEffect(() => {
    const el = dialog.current
    if (!el) { return }
    el.showModal()
    return () => el.close()
  }, [])
  const patch = (change: Partial<TaskPlan>) => {
    setClearing(false)
    setDraft(previous => ({ ...previous, ...change }))
  }
  const useQuestion = draftText.trim().replace(/\s+/gu, ' ')
  const normalized = {
    ...draft, goal: draft.goal.trim(), confirmed: draft.confirmed.trim(), stop: draft.stop.trim(),
    steps: draft.steps.map(x => x.trim() || (draft.steps.length === 1 ? tr('完成当前目标', 'Reach the goal') : '')),
  }
  const valid = validPlan(normalized)
  const remove = (i: number) => {
    const steps = draft.steps.filter((_, j) => j !== i)
    patch({ steps, index: Math.min(draft.index - Number(i < draft.index), steps.length - 1) })
  }
  return (
    <dialog aria-labelledby={titleId} ref={dialog} className={s.panel}
      onCancel={e => { e.preventDefault(); close() }}>
      <header>
        <div>
          <h2 id={titleId}><Mark /> {tr('任务状态', 'Task')}</h2>
          <p>{locked ? tr('正在回答。要改方向，请先停止本次回答。', 'Replying. Stop this reply before changing direction.') :
            unsent ? tr('仅用于本机直连。发送第一条消息后随会话保存在本机。', 'For local models only. Saved on this computer with the chat once you send the first message.') :
              tr('只在这段本地对话中生效。每次提问都以你最新的要求为准。', 'Applies to this local chat only. Your latest message always takes priority.')}</p>
        </div>
        <button type="button" className={s.small} aria-label={tr('关闭任务设置', 'Close task settings')} onClick={close}>{tr('关闭', 'Close')}</button>
      </header>
      <div className={s.body}>
        {detail && <p className={s.receipt}>{detail}{tr('。工具回执不会自动完成步骤。', '. Tool results do not complete steps by themselves.')}</p>}
        <fieldset disabled={locked}>
          <label className={s.field}>
            <span>{tr('任务目标', 'Goal')} <small>{draft.goal.length}/96</small></span>
            <input maxLength={96} required value={draft.goal} placeholder={tr('例如，核对两份清单中的库存差异', 'For example: find stock differences between two lists')}
              onChange={e => patch({ goal: e.currentTarget.value })} />
          </label>
          {original && draft.goal.trim() !== original.goal && (draft.confirmed.trim() || draft.stop.trim()) && (
            <p role="status" className={s.warn}>{tr('目标已变更，请核对下面的依据和停止提示是否仍适用。', 'The goal changed. Check that the facts and stop hint below still apply.')}</p>
          )}
          {!draft.goal && !!useQuestion && useQuestion.length <= 96 &&
            <button type="button" className={s.link} onClick={() => patch({ goal: useQuestion })}>{tr('使用输入框里的提问', 'Use the message in the input box')}</button>}
          <section className={s.steps} aria-label={tr('任务步骤', 'Task steps')}>
            <div className={s.sectionTitle}>
              <strong>{tr('当前步骤', 'Steps')}</strong>
              <button type="button" className={s.link} disabled={draft.steps.length >= 6}
                onClick={() => patch({ steps: [...draft.steps, ''] })}>{tr('＋ 添加步骤', '＋ Add step')}</button>
            </div>
            <p>{tr('选中一步即确认前面的步骤已完成。每次发送目标、当前步骤、已确认依据、停止提示和工具余量。后续步骤留在本机。', 'Selecting a step marks the earlier ones as done. Each message carries the goal, current step, confirmed facts, stop hint and remaining tool calls. Later steps stay on this computer.')}</p>
            <ol>{draft.steps.map((step, i) => (
              <li key={i} data-state={i < draft.index ? 'checked' : i === draft.index ? 'now' : 'later'}>
                <button type="button" className={s.step} aria-pressed={draft.index === i}
                  aria-label={tr('设为第 ', 'Go to step ') + (i + 1) + tr(' 步', '')} onClick={() => patch({ index: i })}>
                  {i < draft.index ? '✓' : i + 1}
                </button>
                <input aria-label={tr('第 ', 'Step ') + (i + 1) + tr(' 步内容', ' text')} maxLength={60} value={step}
                  placeholder={draft.steps.length === 1 ? tr('留空时跟随任务目标', 'Leave blank to follow the goal') : tr('填入这一步要做的事', 'What to do in this step')}
                  onChange={e => {
                    const text = e.currentTarget.value
                    patch({ steps: draft.steps.map((v, j) => i === j ? text : v) })
                  }} />
                {draft.steps.length > 1 && <button type="button" className={s.small}
                  aria-label={tr('删除第 ', 'Remove step ') + (i + 1) + tr(' 步', '')} onClick={() => remove(i)}>{tr('移除', 'Remove')}</button>}
              </li>
            ))}</ol>
          </section>
          <label className={s.field}>
            <span>{tr('已确认的依据', 'Confirmed facts')} <small>{draft.confirmed.length}/120</small></span>
            <input maxLength={120} value={draft.confirmed} placeholder={tr('例如，12 月清单第 18 行是最新记录', 'For example: row 18 of the December list is the latest record')}
              onChange={e => patch({ confirmed: e.currentTarget.value })} />
          </label>
          <label className={s.field}>
            <span>{tr('何时停止查找', 'When to stop searching')} <small>{tr('给模型的提示', 'hint for the model')}</small></span>
            <input maxLength={80} value={draft.stop} placeholder={tr('找到两个编号对应的原始行就回答', 'Answer once both original rows are found')}
              onChange={e => patch({ stop: e.currentTarget.value })} />
          </label>
          <label className={s.limit}>{tr('每次提问的工具上限', 'Tool calls per message')}
            <select value={draft.limit ?? 'default'} onChange={e =>
              patch({ limit: e.currentTarget.value === 'default' ? null : Number(e.currentTarget.value) as Limit })}>
              <option value="0">{tr('0 次，只总结', '0, summary only')}</option>
              {[1, 2, 4, 8].map(n => <option key={n} value={n}>{n}{tr(' 次', '')}</option>)}
              <option value="default">{tr('沿用工作台上限', 'Use the default limit')}</option>
            </select>
          </label>
          <p>{tr('错误和重复照计，超额整批不执行。0 次禁止本轮模型调用工具。目录和项目说明仍按各自设置附带。工具沿用现有权限，联网或外部工具可能会发送查询内容。', 'Errors and repeats count. A batch over the limit is not run at all. 0 blocks tool calls for the turn. Folder listings and project notes still follow their own settings. Tools keep their current permissions; web and external tools may send query text.')}</p>
          <label className={s.toggle}>
            <input type="checkbox" checked={draft.hideListing}
              onChange={e => patch({ hideListing: e.currentTarget.checked })} />
            {tr('不自动附带顶层目录，仍允许按需查询', 'Do not attach the top-level folder listing; the model can still look it up')}
          </label>
        </fieldset>
      </div>
      <footer>
        {original && <button type="button" className={s.remove} disabled={locked}
          onClick={() => clearing ? apply(undefined) : setClearing(true)}>
          {clearing ? tr('确认清除', 'Confirm clear') : tr('清除任务', 'Clear task')}
        </button>}
        {clearing ? <button className={s.small} type="button" onClick={() => setClearing(false)}>{tr('取消', 'Cancel')}</button> :
          !locked && <>
            {original && original.mode !== 'done' && <button type="button" className={s.small} disabled={!valid}
              onClick={() => apply({ ...normalized, mode: 'done' })}>{tr('标为完成', 'Mark as done')}</button>}
            <button className={s.primary} type="button" disabled={!valid}
              onClick={() => apply({ ...normalized, mode: 'active' })}>
              {original?.mode === 'active' ? tr('保存更改', 'Save changes') : tr('保存并启用', 'Save and start')}
            </button>
          </>}
      </footer>
    </dialog>
  )
}
