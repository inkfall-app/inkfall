import {
  setCustomWallpaperMedia,
  setWallpaper,
  useSettings,
  type PanelTone,
  type WallpaperKind,
} from './settings.js'

/** 自选壁纸的上传、Wallpaper Engine 导入和版本同步。 */

const MAX_EDGE = 2560
const MAX_IMAGE_BYTES = 16 * 1024 * 1024
const MAX_VIDEO_BYTES = 512 * 1024 * 1024
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/gif']
const VIDEO_TYPES = ['video/mp4', 'video/webm']

export const WALLPAPER_ACCEPT = [...IMAGE_TYPES, ...VIDEO_TYPES].join(',')

type WallpaperInfo = { mime: string; size: number; updatedAt: number }

export type EngineWallpaper = { id: string; title: string; size: number; hasPreview: boolean }

export type EngineWallpapers = {
  found: boolean
  items: EngineWallpaper[]
  unsupported: { scene: number; web: number; other: number }
}

export type WallpaperUploadError = 'type' | 'size' | 'decode' | 'network'

export const customWallpaperUrl = (version: number) => `/api/wallpaper?v=${version}`

/** 画到一张小画布上取平均亮度：偏暗的图配深色面板（白字），偏亮的配浅色面板。 */
export const detectTone = (source: CanvasImageSource): PanelTone => {
  const size = 32
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const context = canvas.getContext('2d')
  if (!context) {
    return 'dark'
  }
  context.drawImage(source, 0, 0, size, size)
  const { data } = context.getImageData(0, 0, size, size)
  let total = 0
  for (let i = 0; i < data.length; i += 4) {
    total += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]
  }
  return total / (data.length / 4) / 255 > 0.6 ? 'light' : 'dark'
}

/** 长边超过 2560 的图缩小后转成 JPEG；GIF（可能是动图）和已经够小的图原样上传。 */
const shrink = async (file: File, bitmap: ImageBitmap): Promise<Blob> => {
  const edge = Math.max(bitmap.width, bitmap.height)
  if (file.type === 'image/gif' || edge <= MAX_EDGE) {
    return file
  }
  const scale = MAX_EDGE / edge
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(bitmap.width * scale)
  canvas.height = Math.round(bitmap.height * scale)
  const context = canvas.getContext('2d')
  if (!context) {
    return file
  }
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, 'image/jpeg', 0.9)
  )
  return blob ?? file
}

const mediaKind = (wallpaper: WallpaperInfo): WallpaperKind =>
  wallpaper.mime.startsWith('video/') ? 'video' : 'image'

const activateWallpaper = async (
  request: Promise<Response>,
  tone?: PanelTone
): Promise<WallpaperUploadError | null> => {
  try {
    const response = await request
    if (!response.ok) {
      return response.status === 413 ? 'size' : response.status === 415 ? 'type' : 'network'
    }
    const { wallpaper } = (await response.json()) as { wallpaper: WallpaperInfo }
    setCustomWallpaperMedia(wallpaper.updatedAt, mediaKind(wallpaper), tone)
    setWallpaper('custom')
    return null
  } catch {
    return 'network'
  }
}

const putWallpaper = (body: Blob, mime: string, tone?: PanelTone) =>
  activateWallpaper(fetch('/api/wallpaper', {
    method: 'PUT',
    headers: { 'content-type': mime },
    body,
  }), tone)

export const uploadCustomWallpaper = async (file: File): Promise<WallpaperUploadError | null> => {
  const extension = file.name.split('.').pop()?.toLowerCase()
  const mime = file.type || (extension === 'mp4' || extension === 'webm' ? `video/${extension}` : '')
  if (VIDEO_TYPES.includes(mime)) {
    if (file.size === 0) {
      return 'decode'
    }
    return file.size > MAX_VIDEO_BYTES ? 'size' : putWallpaper(file, mime)
  }
  if (!IMAGE_TYPES.includes(mime)) {
    return 'type'
  }
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(file)
  } catch {
    return 'decode'
  }
  let body: Blob
  let tone: PanelTone
  try {
    tone = detectTone(bitmap)
    body = await shrink(file, bitmap)
  } finally {
    bitmap.close()
  }
  return body.size > MAX_IMAGE_BYTES ? 'size' : putWallpaper(body, body.type || mime, tone)
}

const engineUrl = '/api/wallpaper/engine'
export const engineWallpaperPreviewUrl = (id: string) => `${engineUrl}/${encodeURIComponent(id)}/preview`

export const listEngineWallpapers = async (): Promise<EngineWallpapers> => {
  const response = await fetch(engineUrl, { cache: 'no-store' })
  if (!response.ok) {
    throw new Error('Could not load Wallpaper Engine items')
  }
  return response.json() as Promise<EngineWallpapers>
}

export const importEngineWallpaper = (id: string) =>
  activateWallpaper(fetch(`${engineUrl}/${encodeURIComponent(id)}/use`, { method: 'POST' }))

export const removeCustomWallpaper = async (): Promise<boolean> => {
  try {
    const response = await fetch('/api/wallpaper', { method: 'DELETE' })
    if (!response.ok) {
      return false
    }
  } catch {
    return false
  }
  setCustomWallpaperMedia(null)
  if (useSettings.getState().wallpaper === 'custom') {
    setWallpaper('none')
  }
  return true
}

/**
 * 启动时向后端核对：本机记的版本号可能过期（换了浏览器、在别处换过图、库被清空）。
 * 后端连不上时保持现状。
 */
export const syncCustomWallpaper = async (): Promise<void> => {
  const before = useSettings.getState()
  try {
    const response = await fetch('/api/wallpaper/info', { cache: 'no-store' })
    if (!response.ok) {
      return
    }
    const { wallpaper } = (await response.json()) as { wallpaper: WallpaperInfo | null }
    const version = wallpaper?.updatedAt ?? null
    const kind = wallpaper ? mediaKind(wallpaper) : 'image'
    const current = useSettings.getState()
    if (
      before.customWallpaperVersion === current.customWallpaperVersion
      && before.customWallpaperKind === current.customWallpaperKind
      && (version !== current.customWallpaperVersion || kind !== current.customWallpaperKind)
    ) {
      setCustomWallpaperMedia(version, kind)
    }
  } catch {
    // 保留本机记住的壁纸，后端恢复后可重新同步。
  }
}
