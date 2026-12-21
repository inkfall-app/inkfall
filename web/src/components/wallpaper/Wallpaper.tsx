import { useLayoutEffect, useRef } from 'react'
import {
  effectiveWallpaper,
  setCustomWallpaperTone,
  useSettings,
} from '../../services/settings.js'
import { customWallpaperUrl, detectTone } from '../../services/wallpaper.js'
import { showToast } from '../base/toastState.js'
import styles from './Wallpaper.module.css'

const WallpaperVideo = ({ version }: { version: number }) => {
  const ref = useRef<HTMLVideoElement>(null)
  const powerSaver = useSettings((state) => state.powerSaver)

  useLayoutEffect(() => {
    const video = ref.current
    if (!video) {
      return
    }
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
    const syncPlayback = () => {
      const paused = powerSaver || reducedMotion.matches || document.hidden
      video.autoplay = !paused
      if (paused) {
        video.pause()
      } else if (video.paused) {
        void video.play().catch(() => {})
      }
    }
    syncPlayback()
    document.addEventListener('visibilitychange', syncPlayback)
    reducedMotion.addEventListener('change', syncPlayback)
    video.addEventListener('play', syncPlayback)
    return () => {
      document.removeEventListener('visibilitychange', syncPlayback)
      reducedMotion.removeEventListener('change', syncPlayback)
      video.removeEventListener('play', syncPlayback)
      video.pause()
    }
  }, [powerSaver])

  return (
    <video
      ref={ref}
      className={styles.video}
      src={customWallpaperUrl(version)}
      autoPlay={!powerSaver}
      muted
      loop
      playsInline
      preload="auto"
      onLoadedData={(event) => {
        const current = useSettings.getState()
        if (current.customWallpaperVersion === version && current.customWallpaperTonePending) {
          try {
            setCustomWallpaperTone(detectTone(event.currentTarget))
          } catch {
            setCustomWallpaperTone('dark')
          }
        }
      }}
      onError={() => showToast({ key: 'wallpaperUploadDecode', type: 'error' })}
    />
  )
}

/**
 * 壁纸层：铺在整个界面最底下，面板以毛玻璃盖在上面。
 * 只有自选图片或视频；视频在省电模式和「减少动态效果」下静止。纯色界面不渲染这一层。
 */
export const Wallpaper = () => {
  const wallpaper = useSettings(effectiveWallpaper)
  const version = useSettings((state) => state.customWallpaperVersion)
  const kind = useSettings((state) => state.customWallpaperKind)
  if (wallpaper === 'none') {
    return null
  }
  return (
    <div className={styles.wallpaper} data-wallpaper-kind="custom" aria-hidden="true">
      {version === null ? null : kind === 'video' ? (
        <WallpaperVideo key={version} version={version} />
      ) : (
        <div
          className={styles.image}
          style={{ backgroundImage: `url("${customWallpaperUrl(version)}")` }}
        />
      )}
      <div className={styles.dim} />
    </div>
  )
}
