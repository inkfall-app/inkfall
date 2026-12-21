import { useTranslate } from '../../i18n/index.js'
import styles from './ReplyArea.module.css'

/** 回答进行中用户补充的话：一个小气泡。时间线里用，模型拒答、回答区不显示时也单独列出来 */
export const UserNoteBubble = ({ text }: { text: string }) => {
  const t = useTranslate()
  return (
    <div className={styles.userNote} dir="auto">
      <span className={styles.userNoteLabel}>{t('userNoteLabel')}</span>
      {text}
    </div>
  )
}
