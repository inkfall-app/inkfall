import { requestJson } from './workbench.js'

export type LocalPaths = { llamaExe: string; modelsDir: string }

export type LocalReadiness = {
  localEngineReady: boolean
  modelsDirReady: boolean
  modelCount: number
}

export type LocalSettings = LocalPaths & LocalReadiness
export type SetupStatus = LocalReadiness & { remoteConfigured: boolean; done: boolean; workspace: string }

export const fetchLocalSettings = () => requestJson<LocalSettings>('/api/local-settings')

export const updateLocalSettings = (paths: LocalPaths) =>
  requestJson<LocalSettings>('/api/local-settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(paths),
  })

export const fetchSetupStatus = () => requestJson<SetupStatus>('/api/setup/status')

export const saveSetupWorkspace = (workspace: string) =>
  requestJson<{ workspace: string; execTrustedWorkspace: string }>('/api/setup/workspace', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workspace }),
  })

export const finishSetup = (skipped: boolean) =>
  requestJson<{ done: boolean }>('/api/setup/done', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ skipped }),
  })

/* —— 本地模型能不能跑、跑得怎么样 —— */

export type FitVerdict = 'full' | 'moe' | 'partial' | 'no' | 'unsupported' | 'external'

export type LocalFit = {
  verdict: FitVerdict
  ctx: number
  ctxShrunk?: boolean
  gpuLayers?: number | null
  layers?: number | null
  cpuBlocks?: number
  experts?: number
  /** 估算时已有模型占着显卡，结果偏保守 */
  busy: boolean
  at: number
}

export type LocalSpeed = { genTps: number | null; promptTps: number | null; at: number }

export type LocalModelInfo = {
  path: string
  name: string
  sizeBytes: number
  fit: LocalFit | null
  /** 现在加载时用的 cpuMoe，以及按估算推荐的（只对 MoE 模型） */
  cpuMoe: number
  cpuMoeRecommended: number | null
  perf: { live?: LocalSpeed & { tokens: number }; bench?: LocalSpeed } | null
}

export type LocalOverview = {
  engine: string
  /** 当前引擎的 build 号；同级目录里更新的引擎 */
  engineVersion: { build: number | null; newer: { path: string; build: number } | null }
  tools: { fit: boolean; bench: boolean }
  gpu: { name: string; usedMiB: number; totalMiB: number } | null
  ramMiB: number
  ctx: number
  running: string | null
  models: LocalModelInfo[]
}

type ToolResult<T> = { ok: true; result: T } | { ok: false; error: string }

export const fetchLocalOverview = () => requestJson<LocalOverview>('/api/local/overview')

const postLocal = <T>(path: string, model: string) =>
  requestJson<ToolResult<T>>(`/api/local/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: model }),
  })

export const fitLocalModel = (model: string) => postLocal<LocalFit>('fit', model)

export const benchLocalModel = (model: string) => postLocal<NonNullable<LocalModelInfo['perf']>>('bench', model)

export const saveLocalParams = (model: string, cpuMoe: number) =>
  requestJson<{ ok: true }>('/api/local/params', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: model, cpuMoe }),
  })
