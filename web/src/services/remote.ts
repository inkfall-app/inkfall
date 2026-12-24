import { requestJson } from './workbench.js'

export type RemoteSource = '' | 'env' | 'config' | 'ui'

export type RemoteSettings = {
  baseUrl: string
  model: string
  host: string
  keySet: boolean
  keySource: RemoteSource
  sources: { baseUrl: RemoteSource; model: RemoteSource }
  configured: boolean
}

export type RemoteSettingsPatch = Partial<Pick<RemoteSettings, 'baseUrl' | 'model'>> & { apiKey?: string }
type ConnectionResult = { ok: true; models: string[] } | { ok: false; error: string }

const post = <T>(path: string, body: object) =>
  requestJson<T>(`/api/remote/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

export const fetchRemoteSettings = () => requestJson<RemoteSettings>('/api/remote/settings')

export const updateRemoteSettings = (patch: RemoteSettingsPatch) =>
  post<RemoteSettings>('settings', patch)

export const testRemoteDraft = (draft: { baseUrl: string; model: string; apiKey: string }) =>
  post<{ ok: boolean; message: string }>('test', draft)

export type RemoteModels = { models: string[]; error?: string; cachedAt?: number }

/** 云端可选模型（后端缓存 10 分钟）；出错时 models 为空、error 有说明 */
export const fetchRemoteModels = (refresh = false) =>
  requestJson<RemoteModels>(`/api/remote/models${refresh ? '?refresh=1' : ''}`)

/* —— 多家外部接口 —— */

export type RemoteProvider = {
  id: string
  name: string
  preset: string
  baseUrl: string
  model: string
  host: string
  /** 用户在设置里填的充值页；空串＝没填，报余额不足时走内置表或自动识别 */
  topUpUrl: string
  keySet: boolean
  /** 本机服务（Ollama、LM Studio 等）不用填密钥 */
  keyOptional: boolean
  active: boolean
  configured: boolean
}

export type RemoteProviders = {
  active: string | null
  route: string
  /** 环境变量或 config.local.json 锁定的字段：baseUrl / model / apiKey */
  locked: string[]
  providers: RemoteProvider[]
}

export type ProviderDraft = { name?: string; preset?: string; baseUrl?: string; model?: string; apiKey?: string; topUpUrl?: string }

/** 这一家的充值页：user 用户填的、known 官方内置、detected 中转站自动识别；认不出时 url 为 null */
export type TopUpPage = { url: string | null; source: 'user' | 'known' | 'detected' | null; name: string }

export const fetchTopUp = (id: string) => requestJson<TopUpPage>(`/api/remote/providers/${id}/top-up`)

export const fetchProviders = () => requestJson<RemoteProviders>('/api/remote/providers')

export const addProvider = (draft: ProviderDraft) => post<RemoteProviders & { id: string }>('providers', draft)

export const updateProvider = (id: string, draft: ProviderDraft) => post<RemoteProviders>(`providers/${id}`, draft)

export const activateProvider = (id: string) => post<RemoteProviders>(`providers/${id}/activate`, {})

export const removeProvider = (id: string) =>
  requestJson<RemoteProviders>(`/api/remote/providers/${id}`, { method: 'DELETE' })

/** 用草稿地址和密钥拉模型列表；编辑已有的一家且没填新密钥时传 id，用它已存的密钥 */
export const fetchDraftModels = (draft: { baseUrl: string; apiKey?: string; id?: string }) =>
  post<ConnectionResult>('providers/models', draft)

/** 本机地址：不用密钥，选中就能直接拉模型列表 */
export const isLocalService = (baseUrl: string) => {
  try {
    return ['127.0.0.1', 'localhost'].includes(new URL(baseUrl.trim()).hostname)
  } catch {
    return false
  }
}

/** 默认选哪个模型：跳过只能算向量的（Ollama 会把它们一起列出来） */
export const firstChatModel = (models: string[]) => models.find((id) => !/embed/i.test(id)) ?? models[0] ?? ''

/** 预设：选了自动填地址。只放 OpenAI 兼容接口。 */
export const PROVIDER_PRESETS = [
  { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', hint: 'api.deepseek.com' },
  { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', hint: 'api.openai.com' },
  { id: 'openrouter', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', hint: 'openrouter.ai' },
  { id: 'siliconflow', name: '硅基流动', baseUrl: 'https://api.siliconflow.cn/v1', hint: 'siliconflow.cn' },
  { id: 'dashscope', name: '通义千问', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', hint: 'DashScope' },
  { id: 'moonshot', name: 'Kimi', baseUrl: 'https://api.moonshot.cn/v1', hint: 'moonshot.cn' },
  { id: 'zhipu', name: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', hint: 'bigmodel.cn' },
  { id: 'ollama', name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', hint: '本机 11434' },
  { id: 'lmstudio', name: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1', hint: '本机 1234' },
  { id: 'custom', name: '', baseUrl: '', hint: '' },
] as const
