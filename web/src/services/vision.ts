import type { LlamaState } from './workbench.js'

/**
 * 看图模型（后端 /api/vision/*，见 docs/design/11-看图.md）。默认用本机模型：调用看图工具时按需启动，空闲后自动卸载；
 * 也可以切到远程看图服务（图片会发出去）。
 */

export type VisionProvider = 'local' | 'remote'

export type VisionStatus = {
  vision: {
    state: LlamaState
    ownedByUs: boolean
    lastError: string | null
    /** 正在进行的看图调用数 */
    busy: number
    lastUsedAt: string | null
    idleMinutes: number
    /** 到这个时间还没人用就自动卸载；没在计时时为 null */
    stopsAt: string | null
    fallbackToRemote: boolean
    provider: VisionProvider
    localConfigured: boolean
    /** 远程看图服务：只有地址和模型，没有密钥；没配密钥时 configured 为 false */
    /** keySource：env / config（只能在后端改）、ui（界面上填的）、''（没有） */
    remote: {
      configured: boolean
      host: string
      model: string
      keySource: '' | 'env' | 'config' | 'ui'
    }
    /** 剩余显存和加载本机看图模型要的量；查不到显存时为 null */
    vram: { freeMiB: number; needMiB: number } | null
  }
}

const read = async <T>(response: Response): Promise<T> => {
  if (!response.ok) {
    let message = `${response.status}`
    try {
      message = ((await response.json()) as { error?: string }).error ?? message
    } catch {
      // 非 JSON 错误体
    }
    throw new Error(message)
  }
  return (await response.json()) as T
}

export const fetchVisionStatus = async (): Promise<VisionStatus> =>
  read<VisionStatus>(await fetch('/api/vision/status', { cache: 'no-store' }))

/** 切换本机 / 远程；远程没配密钥时后端拒绝，抛出它给的原因 */
export const setVisionSettings = async (
  settings: Partial<Pick<VisionStatus['vision'], 'provider' | 'fallbackToRemote'>>,
): Promise<VisionStatus> =>
  read<VisionStatus>(
    await fetch('/api/vision/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(settings),
    })
  )

/** 填 / 清除（传空字符串）远程看图服务的密钥。后端只存不回传。 */
export const setVisionKey = async (apiKey: string): Promise<VisionStatus> =>
  read<VisionStatus>(
    await fetch('/api/vision/key', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey }),
    })
  )

export const stopVision = async (): Promise<void> => {
  await read(await fetch('/api/vision/stop', { method: 'POST' }))
}
