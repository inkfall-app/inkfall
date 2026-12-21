import { useState, useSyncExternalStore } from 'react'
import {
  adoptProposal, decideProposal, getProposalDecision, getTask, proposalPlan, saveTask, subscribeTask,
} from '../../services/chat/localTask.js'
import { canUseLocalTask, useToolsInfo } from '../../services/tools.js'
import { TaskEditor } from '../chatInput/TaskBar.js'
import s from './TaskProposalCard.module.css'

export type TaskProposal = { id: string; input: unknown; error: string | null }

const limitText = (limit: number | null) =>
  limit === null ? '沿用工作台上限' : limit === 0 ? '只总结，不调用工具' : '每次最多 ' + limit + ' 次'

/** 模型用 propose_task 提的固定任务草案：采用 / 改一改 / 忽略，由用户决定 */
export function TaskProposalCard({ sessionId, proposal, streaming, readOnly = false }: {
  sessionId: string | null
  proposal: TaskProposal
  streaming: boolean
  readOnly?: boolean
}) {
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
      <div className={s.title}>模型提议的固定任务</div>
      <p className={s.muted}>提议无效：{proposal.error || '内容不符合固定任务的格式'}</p>
    </div>
  }
  if (decision) {
    return <div className={s.card} role="note">
      <div className={s.title}>模型提议的固定任务 · {decision === 'adopted' ? '已采用' : '已忽略'}</div>
      <p className={s.muted} dir="auto">{plan.goal}</p>
    </div>
  }
  const replacing = Boolean(current && current.mode !== 'done')
  const reason = sessionId === null || readOnly ? '这段对话不能设置固定任务'
    : !available ? '固定任务仅本机直连可用' : streaming ? '回答结束后可以处理' : ''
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
    <div className={s.card} role="group" aria-label="模型提议的固定任务">
      <div className={s.title}>模型提议的固定任务</div>
      <p className={s.goal} dir="auto">{plan.goal}</p>
      <ol className={s.steps}>{plan.steps.map((step, i) => <li key={i} dir="auto">{step}</li>)}</ol>
      <p className={s.muted}>
        {plan.stop ? '停止：' + plan.stop + ' · ' : ''}{limitText(plan.limit)}
        {plan.confirmed ? ' · 依据：' + plan.confirmed : ''}
      </p>
      <div className={s.actions}>
        <button type="button" className={s.primary} disabled={locked} onClick={adopt}>
          {confirming ? '确认替换' : replacing ? '替换当前任务' : '采用'}
        </button>
        {confirming
          ? <button type="button" disabled={locked} onClick={() => setConfirming(false)}>取消</button>
          : <>
            <button type="button" disabled={locked} onClick={() => setEditing(true)}>改一改</button>
            <button type="button" disabled={locked} onClick={() => decideProposal(sessionId, proposal.id, 'ignored')}>忽略</button>
          </>}
        {reason ? <span className={s.muted}>{reason}</span> : null}
        {failed ? <span className={s.warn} role="alert">没有存下，请用「改一改」检查内容</span> : null}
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
