import clsx from 'clsx'
import { useEffect, useId, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useTranslate } from '../../i18n/index.js'
import { IconCloseOutline16 } from './icons.js'
import { IconButton } from './IconButton.js'
import styles from './Modal.module.css'

/** 当前打开的弹窗，后打开的在末尾；叠放时 Esc 只关闭最上层 */
const openModals: object[] = []

/** 遮罩 + 居中卡片，Esc / 点遮罩关闭 */
export const Modal = ({
  title,
  children,
  footer,
  closable = false,
  trapFocus = false,
  className,
  mainClassName,
  onClose,
}: {
  title: ReactNode
  children?: ReactNode
  footer?: ReactNode
  /** 标题栏右侧显示关闭按钮 */
  closable?: boolean
  trapFocus?: boolean
  className?: string
  /** 内容区的 class */
  mainClassName?: string
  onClose: () => void
}) => {
  const t = useTranslate()
  const titleId = useId()
  const contentRef = useRef<HTMLDivElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  useEffect(() => {
    const token = {}
    openModals.push(token)
    const content = contentRef.current
    const previousFocus = document.activeElement
    const focusable = () =>
      Array.from(content?.querySelectorAll<HTMLElement>(
        'button, input, select, textarea, a[href], [tabindex]'
      ) ?? []).filter((element) =>
        !element.matches(':disabled') && element.tabIndex >= 0 && element.getClientRects().length > 0
      )
    const focusFirst = () => {
      const first = content?.querySelector<HTMLElement>('[data-modal-initial-focus]') ??
        focusable()[0] ?? content
      first?.focus({ preventScroll: true })
    }
    const onFocusIn = (event: FocusEvent) => {
      if (openModals.at(-1) === token && !content?.contains(event.target as Node)) {
        focusFirst()
      }
    }
    if (trapFocus) {
      focusFirst()
      document.addEventListener('focusin', onFocusIn)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (openModals.at(-1) !== token) {
        return
      }
      if (event.key === 'Escape' && (!trapFocus || !event.isComposing)) {
        onCloseRef.current()
      } else if (trapFocus && event.key === 'Tab') {
        const elements = focusable()
        const first = elements[0]
        const last = elements.at(-1)
        const active = document.activeElement
        if (
          !first || !elements.some((element) => element === active) ||
          active === (event.shiftKey ? first : last)
        ) {
          event.preventDefault()
          const next = (event.shiftKey ? last : first) ?? content
          next?.focus({ preventScroll: true })
        }
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      openModals.splice(openModals.indexOf(token), 1)
      document.removeEventListener('keydown', onKeyDown)
      if (trapFocus) {
        document.removeEventListener('focusin', onFocusIn)
        if (
          previousFocus instanceof HTMLElement && previousFocus.isConnected &&
          (document.activeElement === document.body || content?.contains(document.activeElement))
        ) {
          previousFocus.focus({ preventScroll: true })
        }
      }
    }
  }, [trapFocus])

  return createPortal(
    <div
      className={styles.overlay}
      onMouseDown={(event) => event.target === event.currentTarget && onClose()}
    >
      <div
        className={clsx(styles.content, className)}
        ref={contentRef}
        tabIndex={trapFocus ? -1 : undefined}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <div className={styles.header}>
          <div id={titleId} className={styles.title}>
            {title}
          </div>
          {closable ? (
            <IconButton
              className={styles.close}
              tone="primary"
              icon={<IconCloseOutline16 />}
              aria-label={t('close')}
              onClick={onClose}
            />
          ) : null}
        </div>
        {children ? <div className={clsx(styles.main, mainClassName)}>{children}</div> : null}
        {footer ? <div className={styles.footer}>{footer}</div> : null}
      </div>
    </div>,
    document.body
  )
}
