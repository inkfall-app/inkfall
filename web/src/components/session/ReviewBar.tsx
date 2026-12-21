import { useEffect, useId, useMemo, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { getVisibleMessages } from '../../services/chat/branches.js'
import type { Session } from '../../services/chat/types.js'
import { fetchReview, requestReview, type ReviewStatus } from '../../services/skills.js'
import { MemoryRevisionUndo, MemoryUndo, SkillUndo } from '../messages/ReplyArea.js'
import styles from './ReviewBar.module.css'

const POLL_MS = 3000

/**
 * 状态栏下面一行：复盘的进度和结果（设计 16 第 2 步），以及「总结成技能」按钮。
 * 回复结束后查一次；排队中、复盘中时每 3 秒查一次。
 */
export const ReviewBar = ({ session, streaming }: { session: Session; streaming: boolean }) => {
  const t = useTranslate()
  const [status, setStatus] = useState<ReviewStatus>({ state: 'none' })
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [poke, setPoke] = useState(0)
  const [expanded, setExpanded] = useState(false)
  const detailsId = useId()
  const hasReply = useMemo(
    () => getVisibleMessages(session).some((message) => message.role === 'assistant' && message.status !== 'pending'),
    [session]
  )

  useEffect(() => {
    if (streaming) { return undefined }
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = () => {
      fetchReview(session.id)
        .then((next) => {
          if (stopped) { return }
          setStatus(next)
          if (next.state === 'pending' || next.state === 'running') { timer = setTimeout(tick, POLL_MS) }
        })
        .catch(() => {
          if (!stopped) { timer = setTimeout(tick, POLL_MS * 3) }
        })
    }
    tick()
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [session.id, streaming, poke])

  useEffect(() => {
    setError(null)
    setExpanded(false)
  }, [session.id])

  if (!hasReply || streaming) { return null }

  const waiting = status.state === 'pending' || status.state === 'running'
  const why = status.reasons?.length ? t('reviewWhy', { reasons: status.reasons.join('；') }) : undefined
  const actions = status.actions ?? []

  let line: React.ReactNode = null
  let details: React.ReactNode = null
  if (status.state === 'pending') {
    line = <span title={why}>{status.note ?? t('reviewPending')}</span>
  } else if (status.state === 'running') {
    line = <span title={why}>{t('reviewRunning')}</span>
  } else if (status.state === 'done' && actions.length === 0) {
    line = <span title={[why, status.summary].filter(Boolean).join('\n')}>{t('reviewNothing')}</span>
  } else if (status.state === 'done') {
    // 结果收成一行摘要（「复盘 · 记下 2 条记忆 · 看看」），明细点开再看，每条可以撤销
    const memories = actions.filter((action) => action.type !== 'skill').length
    const skills = actions.length - memories
    const parts = [
      memories ? t('reviewMemoryCount', { count: memories }) : null,
      skills ? t('reviewSkillCount', { count: skills }) : null,
    ].filter(Boolean)
    line = (
      <span className={styles.summary} title={[why, status.summary].filter(Boolean).join(' ') || undefined}>
        <span className={styles.label}>{t('reviewDone')}</span>
        <span>{parts.join(' · ')}</span>
        <button
          type="button"
          className={styles.toggle}
          aria-expanded={expanded}
          aria-controls={detailsId}
          onClick={() => setExpanded((value) => !value)}
        >
          {t(expanded ? 'reviewHide' : 'reviewShow')}
        </button>
      </span>
    )
    details = expanded ? (
      <ul id={detailsId} className={styles.details}>
        {actions.map((action) =>
          action.type === 'skill' ? (
            <li key={action.versionId} className={styles.item}>
              <span className={styles.itemText}>{t('reviewSkill', { action: action.action, name: action.name })}</span>
              <SkillUndo versionId={action.versionId} />
            </li>
          ) : (
            <li key={action.id} className={styles.item}>
              <span className={styles.itemText} title={action.text}>{action.text}</span>
              {action.type === 'memoryRevision'
                ? <MemoryRevisionUndo revisionId={action.id} />
                : <MemoryUndo memoryId={action.id} />}
            </li>
          )
        )}
      </ul>
    ) : null
  } else if (status.state === 'skipped' || status.state === 'failed') {
    line = <span title={why}>{`${t('reviewPrefix')}${status.summary ?? ''}`}</span>
  }

  return (
    <div className={styles.wrap}>
      <div className={styles.bar}>
        {line}
        {error !== null ? <span className={styles.error}>{error}</span> : null}
        {waiting ? null : (
          <button
            type="button"
            className={styles.learn}
            title={t('reviewLearnTitle')}
            disabled={busy}
            onClick={() => {
              setBusy(true)
              setError(null)
              requestReview(session.id)
                .then((next) => {
                  setStatus(next)
                  setPoke((value) => value + 1)
                })
                .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
                .finally(() => setBusy(false))
            }}
          >
            {t('reviewLearn')}
          </button>
        )}
      </div>
      {details}
    </div>
  )
}
