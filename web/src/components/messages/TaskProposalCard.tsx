import { useState, useSyncExternalStore } from 'react'
import {
  adoptProposal, decideProposal, getProposalDecision, getTask, proposalPlan, saveTask, subscribeTask,
} from '../../services/chat/localTask.js'
import { canUseLocalTask, useToolsInfo } from '../../services/tools.js'
import { bilingual, useBilingual } from '../../i18n/index.js'
import { TaskEditor } from '../chatInput/TaskBar.js'
import s from './TaskProposalCard.module.css'

export type TaskProposal = { id: string; input: unknown; error: string | null }

const limitText = (limit: number | null) =>
  limit === null ? bilingual('沿用工作台上限', 'Default tool limit') : limit === 0 ? bilingual('只总结，不调用工具', 'Summary only, no tools')
    : bilingual('每次最多 ' + limit + ' 次', 'Up to ' + limit + ' tool calls each')

/** 模型用 propose_task 提的固定任务草案：采用 / 改一改 / 忽略，由用户决定 */
export function TaskProposalCard({ sessionId, proposal, streaming, readOnly = false }: {
  sessionId: string | null
  proposal: TaskProposal
  streaming: boolean
  readOnly?: boolean
}) {
  const tr = useBilingual()
  const decision = useSyncExternalStore(subscribeTask,
    () => getProposalDecision(sessionId, proposal.id), () => getProposalDecision(sessionId, proposal.id))
  const current = useSyncExternalStore(subscribeTask, () => getTask(sessionId), () => getTask(sessionId)).plan
  const available = useToolsInfo(canUseLocalTask)
  const [confirming, setConfirming] = useState(false)
  const [editing, setEditing] = useState(false)
  const [failed, setFailed] = useState(false)
  const plan = proposalPlan(proposal.input)
  if (proposal.error !== null || !plan) {
    return <div className={s.card} role="note">
      <div className={s.title}>{tr('模型提议的固定任务', 'Task suggested by the model')}</div>
      <p className={s.muted}>{tr('提议无效：', 'Invalid suggestion: ')}{proposal.error || tr('内容不符合固定任务的格式', 'not in the pinned task format')}</p>
    </div>
  }
  if (decision) {
    return <div className={s.card} role="note">
      <div className={s.title}>{tr('模型提议的固定任务', 'Task suggested by the model')} · {decision === 'adopted' ? tr('已采用', 'Accepted') : tr('已忽略', 'Ignored')}</div>
      <p className={s.muted} dir="auto">{plan.goal}</p>
    </div>
  }
  const replacing = Boolean(current && current.mode !== 'done')
  const reason = sessionId === null || readOnly ? tr('这段对话不能设置固定任务', 'This chat can’t have a pinned task')
    : !available ? tr('固定任务仅本机直连可用', 'Pinned tasks only work with Inkfall’s built-in local model') : streaming ? tr('回答结束后可以处理', 'Available when the reply ends') : ''
  const locked = reason !== ''
  const adopt = () => {
    if (replacing && !confirming) {
      setConfirming(true)
      return
    }
    setFailed(!adoptProposal(sessionId, proposal.id, proposal.input))
    setConfirming(false)
  }
  return (
    <div className={s.card} role="group" aria-label={tr('模型提议的固定任务', 'Task suggested by the model')}>
      <div className={s.title}>{tr('模型提议的固定任务', 'Task suggested by the model')}</div>
      <p className={s.goal} dir="auto">{plan.goal}</p>
      <ol className={s.steps}>{plan.steps.map((step, i) => <li key={i} dir="auto">{step}</li>)}</ol>
      <p className={s.muted}>
        {plan.stop ? tr('停止：', 'Stop: ') + plan.stop + ' · ' : ''}{limitText(plan.limit)}
        {plan.confirmed ? tr(' · 依据：', ' · Facts: ') + plan.confirmed : ''}
      </p>
      <div className={s.actions}>
        <button type="button" className={s.primary} disabled={locked} onClick={adopt}>
          {confirming ? tr('确认替换', 'Confirm replace') : replacing ? tr('替换当前任务', 'Replace current task') : tr('采用', 'Accept')}
        </button>
        {confirming
          ? <button type="button" disabled={locked} onClick={() => setConfirming(false)}>{tr('取消', 'Cancel')}</button>
          : <>
            <button type="button" disabled={locked} onClick={() => setEditing(true)}>{tr('改一改', 'Edit')}</button>
            <button type="button" disabled={locked} onClick={() => decideProposal(sessionId, proposal.id, 'ignored')}>{tr('忽略', 'Ignore')}</button>
          </>}
        {reason ? <span className={s.muted}>{reason}</span> : null}
        {failed ? <span className={s.warn} role="alert">{tr('没有存下，请用「改一改」检查内容', 'Not saved. Use Edit to check the content')}</span> : null}
      </div>
      {editing && <TaskEditor original={current} initial={plan} draftText="" locked={false}
        unsent={false} detail="" close={() => setEditing(false)}
        apply={(value) => {
          if (value && saveTask(sessionId, value)) {
            decideProposal(sessionId, proposal.id, 'adopted')
            setEditing(false)
          } else if (!value) {
            // 编辑框里点了「清除任务」：清掉现有任务，这份草案仍然待处理
            saveTask(sessionId, undefined)
            setEditing(false)
          }
        }} />}
    </div>
  )
}
