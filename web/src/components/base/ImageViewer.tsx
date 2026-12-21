import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useTranslate } from '../../i18n/index.js'
import styles from './ImageViewer.module.css'

/** 全屏看图：点背景、按 Esc 或右上角 × 关闭；图片按窗口大小等比缩放 */
export const ImageViewer = ({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }) => {
  const t = useTranslate()
  const closeRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    closeRef.current?.focus({ preventScroll: true })
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      opener?.focus({ preventScroll: true })
    }
  }, [onClose])
  return createPortal(
    <div className={styles.backdrop} role="dialog" aria-modal="true" aria-label={alt} onClick={onClose}>
      <img className={styles.image} src={src} alt={alt} onClick={(event) => event.stopPropagation()} />
      <button ref={closeRef} type="button" className={styles.close} aria-label={t('close')} onClick={onClose}>
        ×
      </button>
    </div>,
    document.body
  )
}
