import { toSessionSummary, type Session, type SessionSummary } from './types.js'

/**
 * 会话存储：工作台后端（server/sessions/，SQLite 落盘），设计见 docs/design/02-会话存储.md。
 * 对外函数与原 IndexedDB 版本一致，store.ts 无需关心存储位置。
 */

/** 文件原件按附件的本地 id 存储，所有引用同一 id 的消息共用一份；用于缩略图、打开查看，以及没有 serverId 时补传。 */
export type StoredFile = {
  id: string
  blob: Blob
}

export class StorageHttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
  }
}

/**
 * 所有操作串行执行：原 IndexedDB 按发起顺序执行事务，读取总能看到之前发起的写入；
 * HTTP 请求并发时可能乱序到达，旧快照会覆盖新快照，因此排成一个队列。失败不阻塞后续操作。
 */
let queue: Promise<unknown> = Promise.resolve()

const enqueue = <T>(run: () => Promise<T>): Promise<T> => {
  const task = queue.then(run)
  queue = task.catch(() => {})
  return task
}

const call = async (path: string, init?: RequestInit): Promise<Response> => {
  const response = await fetch(path, { cache: 'no-store', ...init })
  if (!response.ok && response.status !== 404) {
    let message = `${response.status}`
    try {
      message = ((await response.json()) as { error?: string }).error ?? message
    } catch {
      // 非 JSON 错误体
    }
    throw new StorageHttpError(response.status, `[${path}] ${message}`)
  }
  return response
}

const requireFound = (response: Response, path: string) => {
  if (response.status === 404) {
    throw new StorageHttpError(404, `[${path}] not found`)
  }
}

// 与串行队列一起使用。读写都在任务真正开始时取最新版本，避免排队中的请求携带旧标签。
const versions = new Map<string, string>()
const rememberVersion = (id: string, response: Response) => {
  const version = response.headers.get('etag')
  if (version) {
    versions.set(id, version)
  } else {
    versions.delete(id)
  }
}

const conditions = (id: string, creating = false): Record<string, string> => {
  const version = versions.get(id)
  if (version) {
    return { 'If-Match': version }
  }
  return creating ? { 'If-None-Match': '*' } : {}
}

export const waitForStorage = () => queue

const sessionPath = (id: string) => `/api/sessions/${encodeURIComponent(id)}`
const filePath = (id: string) => `/api/files/${encodeURIComponent(id)}`

const putJson = (path: string, method: string, value: unknown, headers: Record<string, string> = {}) =>
  call(path, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(value),
  })

const putBlob = async (path: string, blob: Blob) => {
  const response = await call(path, {
    method: 'PUT',
    headers: { 'content-type': blob.type || 'application/octet-stream' },
    body: blob,
  })
  requireFound(response, path)
}

// 列表也带版本，保护从未打开就直接改名或删除的会话。刷新列表不替旧缓存确认新内容。
const readSummaries = async (response: Response, replace = false) => {
  const rows = (await response.json()) as (SessionSummary & { etag?: string })[]
  const summaries = rows.map(toSessionSummary)
  if (replace) {
    versions.clear()
  }
  for (const { id, etag } of rows) {
    if (etag && !versions.has(id)) {
      versions.set(id, etag)
    }
  }
  return summaries
}

export const loadSessionSummaries = (): Promise<SessionSummary[]> =>
  enqueue(async () => {
    const response = await call('/api/sessions?versions=1')
    requireFound(response, '/api/sessions')
    return readSummaries(response)
  })

export const loadSession = (id: string, track = true): Promise<Session | undefined> =>
  enqueue(async () => {
    const response = await call(sessionPath(id))
    const session = response.status === 404 ? undefined : ((await response.json()) as Session)
    // 备份读取和冲突预览不能替正在编辑的窗口确认新版本。
    if (track) {
      rememberVersion(id, response)
    }
    return session
  })

/** 先上传新附件原件，再写会话；写入中断时保留原件，避免影响另一窗口正在保存的附件。 */
export const saveSession = (session: Session, files: StoredFile[] = []): Promise<void> =>
  enqueue(async () => {
    for (const file of files) {
      await putBlob(filePath(file.id), file.blob)
    }
    const response = await putJson(sessionPath(session.id), 'PUT', session, conditions(session.id, true))
    requireFound(response, sessionPath(session.id))
    rememberVersion(session.id, response)
  })

/** 未打开的会话也可重命名；只有后端确认后才更新列表。 */
export const renameSession = (id: string, title: string): Promise<void> =>
  enqueue(async () => {
    const response = await putJson(sessionPath(id), 'PATCH', { title }, conditions(id))
    requireFound(response, sessionPath(id))
    rememberVersion(id, response)
  })

/** 删除会话，后端只清理已无会话引用的原件；远端文件不删。 */
export const deleteSession = (sessionId: string): Promise<void> =>
  enqueue(async () => {
    const response = await call(sessionPath(sessionId), {
      method: 'DELETE',
      headers: conditions(sessionId),
    })
    requireFound(response, sessionPath(sessionId))
    versions.delete(sessionId)
  })

export const saveFiles = (files: StoredFile[]): Promise<void> =>
  enqueue(async () => {
    for (const file of files) {
      await putBlob(filePath(file.id), file.blob)
    }
  })

export const loadFile = (id: string): Promise<Blob | undefined> =>
  enqueue(async () => {
    const response = await call(filePath(id))
    return response.status === 404 ? undefined : response.blob()
  })

export type SessionSearchResult = SessionSummary & {
  /** 正文里第一个命中词附近的片段；只命中标题时为空字符串 */
  snippet: string
}

/** 按空格分词，每个词都要在标题或正文（提问 + 回答，不含思考）里出现；最多 50 条，按更新时间倒序。 */
export const searchSessions = (query: string, signal?: AbortSignal): Promise<SessionSearchResult[]> =>
  enqueue(async () => {
    signal?.throwIfAborted()
    const path = `/api/search?q=${encodeURIComponent(query)}`
    const response = await call(path, { signal })
    requireFound(response, path)
    return (await response.json()) as SessionSearchResult[]
  })

/** 清空导入暂存：开始导入前清除上次中断遗留的数据，导入失败后清除本次写入。 */
export const clearStaging = (): Promise<void> =>
  enqueue(async () => {
    await call('/api/staging', { method: 'DELETE' })
  })

export const addStagingSession = (session: Session): Promise<void> =>
  enqueue(async () => {
    const response = await putJson('/api/staging/sessions', 'POST', session)
    requireFound(response, '/api/staging/sessions')
  })

export const saveStagingFiles = (files: StoredFile[]): Promise<void> =>
  enqueue(async () => {
    for (const file of files) {
      await putBlob(`/api/staging/files/${encodeURIComponent(file.id)}`, file.blob)
    }
  })

/** 图片位于会话 JSON 之后；全部读完后由后端回填具体 MIME，保留归档给出的 isImage 标识。 */
export const updateStagingFileTypes = (types: ReadonlyMap<string, string>): Promise<void> =>
  enqueue(async () => {
    const response = await putJson('/api/staging/file-types', 'POST', Object.fromEntries(types))
    requireFound(response, '/api/staging/file-types')
  })

/** 导入完成后由后端在一个事务中用暂存替换全部会话与原件；失败整体回滚，正式数据不变。 */
export const commitStaging = (): Promise<SessionSummary[]> =>
  enqueue(async () => {
    const response = await call('/api/staging/commit?versions=1', { method: 'POST' })
    requireFound(response, '/api/staging/commit')
    return readSummaries(response, true)
  })

/** 存储失败不打断对话，只在控制台留痕 */
export const reportStorageError = (action: string) => (error: unknown) => {
  // eslint-disable-next-line no-console
  console.error(`[storage] ${action} failed`, error)
}
