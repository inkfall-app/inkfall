import { useEffect, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import styles from './TitleBar.module.css'
import { InkfallLogo } from '../base/InkfallLogo.js'

type Overlay = EventTarget & { visible: boolean }

const overlay = (): Overlay | undefined =>
  (navigator as Navigator & { windowControlsOverlay?: Overlay }).windowControlsOverlay

/**
 * 桌面版的顶栏（不用 Windows 自带的标题栏）：一条透明、可拖动窗口的条，左边是图标和名字。
 * 右上角的最小化 / 最大化 / 关闭由 Electron 叠在上面；浏览器里打开时没有这条。
 * 位置和高度用 CSS 的 titlebar-area-* 环境变量，避开右上角的按钮。
 */
export const TitleBar = () => {
  const t = useTranslate()
  const [visible, setVisible] = useState(() => overlay()?.visible === true)

  useEffect(() => {
    const target = overlay()
    if (!target) { return undefined }
    const update = () => setVisible(target.visible)
    target.addEventListener('geometrychange', update)
    update()
    return () => target.removeEventListener('geometrychange', update)
  }, [])

  if (!visible) { return null }
  return (
    <div className={styles.bar}>
      <InkfallLogo className={styles.icon} size={16} />
      <span className={styles.title}>{t('appTitle')}</span>
    </div>
  )
}
