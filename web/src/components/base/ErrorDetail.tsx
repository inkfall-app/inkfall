import { useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { CopyButton } from '../messages/CopyButton.js'
import styles from './ErrorDetail.module.css'

/**
 * 原始报错：默认收起，只露一个小小的〔详情〕。展开后是原话和复制按钮，
 * 方便发给别人排查；一般人看第一层的一句话就够了。
 * 全用 span：会放进 <p> 里的报错行。
 */
export const ErrorDetail = ({ detail, onToggle }: { detail: string; onToggle?: (open: boolean) => void }) => {
  const t = useTranslate()
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type="button"
        className={styles.toggle}
        aria-expanded={open}
        onClick={() => {
          setOpen(!open)
          onToggle?.(!open)
        }}
      >
        {t(open ? 'errorDetailHide' : 'errorDetail')}
      </button>
      {open ? (
        <span className={styles.panel}>
          <span className={styles.pre}>{detail}</span>
          <CopyButton text={detail} />
        </span>
      ) : null}
    </>
  )
}
