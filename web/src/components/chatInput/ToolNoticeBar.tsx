import { useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { pauseTools, useToolNotice } from '../../services/toolNotice.js'
import styles from './ReleaseBar.module.css'

/** 输入框上方：工具调用到点提示，不打断模型；点「暂停」后模型收尾 */
export const ToolNoticeBar = ({ sessionId }: { sessionId: string }) => {
  const t = useTranslate()
  const notice = useToolNotice((state) => state.bySession[sessionId])
  const [error, setError] = useState<string | null>(null)
  if (!notice) {
    return null
  }
  return (
    <div className={styles.bar} role="status">
      <span className={styles.on}>
        <span className={styles.dot} />
        {t('toolNoticeRunning', { count: notice.count })}
      </span>
      <span className={styles.actions}>
        <button
          type="button"
          className={styles.action}
          disabled={notice.pausing}
          onClick={() => {
            setError(null)
            void pauseTools(sessionId).catch((failure) =>
              setError(failure instanceof Error ? failure.message : String(failure)))
          }}
        >
          {t(notice.pausing ? 'toolNoticePausing' : 'toolNoticePause')}
        </button>
      </span>
      {error ? <span className={styles.error}>{error}</span> : null}
    </div>
  )
}
