import { useTranslate } from '../../i18n/index.js'
import { withdrawNote } from '../../services/chat/store.js'
import { usePendingNote } from '../../services/pendingNote.js'
import styles from './ReleaseBar.module.css'

/** 输入框上方：回答进行中发的话。正在送达的已经交给后端，撤不回来；排队的可以撤回，文字退回输入框 */
export const PendingNoteBar = ({ sessionId }: { sessionId: string }) => {
  const t = useTranslate()
  const note = usePendingNote((state) => state.bySession[sessionId])
  if (!note) {
    return null
  }
  return (
    <div className={styles.bar} role="status">
      <span className={styles.on}>
        <span className={styles.dot} />
        {t(note.phase === 'queued' ? 'pendingNoteQueued' : 'pendingNoteSending')}
      </span>
      <span className={styles.noteText} dir="auto" title={note.text}>
        {note.text}
      </span>
      {note.phase === 'queued' ? (
        <span className={styles.actions}>
          <button type="button" className={styles.action} onClick={() => withdrawNote(sessionId)}>
            {t('pendingNoteWithdraw')}
          </button>
        </span>
      ) : null}
    </div>
  )
}
