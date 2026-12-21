import { useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { renderSummary } from '../../services/chat/reply.js'
import { undoCompaction } from '../../services/chat/store.js'
import type { ContextSummary } from '../../services/chat/types.js'
import { Button } from '../base/Button.js'
import { Markdown } from '../markdown/Markdown.js'
import { Modal } from '../base/Modal.js'
import styles from './CompactionDivider.module.css'

/** 压缩位置的分隔线：点开看总结，可以撤销（设计 2026-12-18-上下文压缩） */
export const CompactionDivider = ({
  sessionId,
  messageId,
  summary,
  busy,
}: {
  sessionId: string
  messageId: string
  summary: ContextSummary
  busy: boolean
}) => {
  const t = useTranslate()
  const [open, setOpen] = useState(false)
  return (
    <>
      <div className={styles.divider} role="separator">
        <span className={styles.line} />
        <button type="button" className={styles.label} onClick={() => setOpen(true)}>
          {t('compactDivider', { n: summary.coveredRounds })}
        </button>
        <span className={styles.line} />
      </div>
      {open ? (
        <Modal
          title={t('compactSummaryTitle')}
          closable
          onClose={() => setOpen(false)}
          footer={
            <Button
              variant="outlined"
              size="s"
              disabled={busy}
              onClick={() => {
                undoCompaction(sessionId, messageId)
                setOpen(false)
              }}
            >
              {t('compactUndo')}
            </Button>
          }
        >
          {/* 总结是模型写的，常带 **加粗**、列表，按 Markdown 显示；不开链接 */}
          <div className={styles.summary}>
            <Markdown content={renderSummary(summary)} loading={false} cacheKey={`${messageId}-summary`} disableLink />
          </div>
          <div className={styles.meta}>
            {t(summary.auto ? 'compactMetaAuto' : 'compactMetaManual', {
              time: new Date(summary.createdAt).toLocaleString([], { hour12: false }),
              model: summary.model ?? '—',
            })}
          </div>
        </Modal>
      ) : null}
    </>
  )
}
