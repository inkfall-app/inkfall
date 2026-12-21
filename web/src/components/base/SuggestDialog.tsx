import { useState, type ReactNode } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { Button } from './Button.js'
import { Modal } from './Modal.js'
import styles from './Modal.module.css'

const storageKey = (id: string) => `workbench:hide-tip:${id}`

/** 这条建议用户是否勾过「以后不再提示」 */
export const isTipHidden = (id: string) => {
  try {
    return localStorage.getItem(storageKey(id)) === '1'
  } catch {
    return false
  }
}

/**
 * 建议弹窗：说明 + 两个按钮 + 「以后不再提示」。
 * 勾了以后不管点哪个按钮（或关掉），同一个 id 的建议都不再弹。
 */
export const SuggestDialog = ({
  id,
  title,
  children,
  confirmLabel,
  cancelLabel,
  busy = false,
  onConfirm,
  onCancel,
  onDismiss,
}: {
  id: string
  title: ReactNode
  children: ReactNode
  confirmLabel: string
  cancelLabel: string
  busy?: boolean
  onConfirm: () => void
  onCancel: () => void
  /** Esc、点遮罩关掉时：默认同 onCancel；要「什么都不做」就单独给 */
  onDismiss?: () => void
}) => {
  const t = useTranslate()
  const [hide, setHide] = useState(false)
  const remember = () => {
    if (hide) {
      try {
        localStorage.setItem(storageKey(id), '1')
      } catch {
        // 存不了就下次再问
      }
    }
  }
  return (
    <Modal
      title={title}
      trapFocus
      onClose={() => {
        remember()
        ;(onDismiss ?? onCancel)()
      }}
      footer={
        <>
          <label className={styles.dontAsk}>
            <input type="checkbox" checked={hide} onChange={(event) => setHide(event.target.checked)} />
            {t('tipDontShowAgain')}
          </label>
          <Button
            variant="outlined"
            disabled={busy}
            onClick={() => {
              remember()
              onCancel()
            }}
          >
            {cancelLabel}
          </Button>
          <Button
            data-modal-initial-focus
            disabled={busy}
            onClick={() => {
              remember()
              onConfirm()
            }}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      {children}
    </Modal>
  )
}
