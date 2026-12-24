import { create } from 'zustand'
import { showChat } from '../mainView.js'
import { createId } from '../../utils/id.js'
import { ApiError, streamMessage } from '../api/client.js'
import type { PluginHookText } from '../api/types.js'
import { extractFileIds, getFileErrorCode, isRetryableApiError } from '../api/errors.js'
import { cancelUpload, describeUploadError, uploadAttachment, useUploads } from '../attachments.js'
import { setSessionExecRemote, setSessionReadOnly, useSettings } from '../settings.js'
import { appendBranch, getVisibleMessages, normalizeSession, selectVersion } from './branches.js'
import * as db from './db.js'
import { revealMessage } from './find.js'
import {
  clearAllDrafts,
  clearDraft,
  clearSentDraft,
  getDraft,
  setDraftText,
  moveDraft,
  prepareDraftMessage,
  useDrafts,
} from './drafts.js'
import { createLatestReminder } from './latestReminder.js'
import { addNote, hasPendingNote, postNote, queueNote, settleAction, takeNote, takeQueuedText, usePendingNote } from '../pendingNote.js'
import { bilingual } from '../../i18n/index.js'
import {
  buildContextSummary,
  chunkChars,
  estimateTokens,
  measuredContext,
  planCompaction,
  roundsToTranscript,
  splitTranscript,
  summaryRequest,
  type CompactionPlan,
} from './compaction.js'
import { prepareProfile, useWorkbench } from '../workbench.js'
import { canUseLocalTask, useToolsInfo } from '../tools.js'
import { claimDraftTask, getTask, holdTaskContinuation, noteTaskResult, pauseTask, resetTasks, saveTask, startTaskTurn } from './localTask.js'
import {
  applyEvent,
  canContinueReply,
  getContextRounds,
  settleReply,
  toRequestMessages,
} from './reply.js'
import {
  toSessionSummary,
  type AssistantMessage,
  type FileAttachment,
  type Message,
  type Session,
  type SessionSummary,
  type UserMessage,
} from './types.js'

/** 生成有新内容时合并落盘，避免每个增量都重建历史索引。 */
const CHECKPOINT_MS = 5000
/** 保留最近打开的详情；当前会话、生成中及尚未成功保存的会话不淘汰。 */
const SESSION_CACHE_LIMIT = 5
/** 服务端判定 file_id 失效后，重新补传并重发的最多次数（不含首次请求） */
const FILE_RETRY_LIMIT = 2
/** 退避基数，第 n 次重试等待 2^n 倍；连续失败达到上限就放弃，把原始报错展示出来 */
const FILE_RETRY_BASE_DELAY = 1000

/** 允许自动补标题的请求；手动重命名后取消本轮标题写入，包含主动清空标题的情况。 */
const titleRequests = new Set<AbortController>()

type ChatState = {
  ready: boolean
  initError: boolean
  /** 历史导入或全部删除期间锁定交互，提交成功前仍展示原有记录。 */
  importingHistory: boolean
  /** 仅列表元数据，按 updatedAt 降序；流式消息更新不会改变此数组。 */
  sessions: SessionSummary[]
  sessionCache: Record<string, Session>
  sessionLoadErrors: Record<string, boolean>
  sessionSaveErrors: Record<string, boolean>
  sessionConflicts: Record<string, boolean>
  lastCheckpoint: Record<string, number>
  searchRevision: number
  searchTarget: { sessionId: string; query: string; messageId?: string } | null
  /** null 表示新对话（欢迎页） */
  activeId: string | null
  /** 正在生成回复的会话 */
  streaming: Record<string, AbortController>
  /** 正在压缩上下文的会话 */
  compacting: Record<string, boolean>
  pluginContexts: Record<string, { replyId: string; items: PluginHookText[] }>
}

export const useChatStore = create<ChatState>(() => ({
  ready: false,
  initError: false,
  importingHistory: false,
  sessions: [],
  sessionCache: {},
  sessionLoadErrors: {},
  sessionSaveErrors: {},
  sessionConflicts: {},
  lastCheckpoint: {},
  searchRevision: 0,
  searchTarget: null,
  activeId: null,
  streaming: {},
  compacting: {},
  pluginContexts: {},
}))

const { getState: get, setState: set } = useChatStore

const sortSessions = (sessions: SessionSummary[]) =>
  [...sessions].sort((a, b) => b.updatedAt - a.updatedAt)

const getSession = (id: string) => {
  const cache = get().sessionCache
  return Object.hasOwn(cache, id) ? cache[id] : undefined
}

const getStreamController = (id: string) => {
  const streams = get().streaming
  return Object.hasOwn(streams, id) ? streams[id] : undefined
}

const sameSummary = (a: SessionSummary, b: SessionSummary) =>
  a.title === b.title && a.createdAt === b.createdAt && a.updatedAt === b.updatedAt

const sessionAccess = new Map<string, number>()
const unsavedSessions = new Set<string>()
const savingSessions = new Map<string, Session>()
const copyingSessions = new Set<string>()
const without = <T>(items: Record<string, T>, id: string) =>
  Object.fromEntries(Object.entries(items).filter(([key]) => key !== id))
/** 保存失败时保留原件，重试成功后才释放。 */
const pendingFiles = new Map<string, db.StoredFile[]>()
const deletingSessions = new Set<string>()
const deletionTasks = new Set<Promise<boolean>>()
const streamFlushes = new Map<string, () => void>()
let accessSequence = 0
let historyEpoch = 0
let initTask: Promise<void> | undefined
const sessionLoads = new Map<string, { promise: Promise<void> }>()

const touchSession = (id: string) => sessionAccess.set(id, ++accessSequence)

const trimSessionCache = () => {
  const state = get()
  const ids = Object.keys(state.sessionCache)
  if (ids.length <= SESSION_CACHE_LIMIT) {
    return
  }
  const removable = ids
    .filter(
      (id) =>
        id !== state.activeId &&
        !Object.hasOwn(state.streaming, id) &&
        !unsavedSessions.has(id) &&
        !deletingSessions.has(id)
    )
    .sort((a, b) => (sessionAccess.get(a) ?? 0) - (sessionAccess.get(b) ?? 0))
  const evicted = new Set(removable.slice(0, ids.length - SESSION_CACHE_LIMIT))
  for (const id of evicted) {
    sessionAccess.delete(id)
  }
  if (evicted.size > 0) {
    set({
      sessionCache: Object.fromEntries(
        Object.entries(state.sessionCache).filter(([id]) => !evicted.has(id))
      ),
      pluginContexts: Object.fromEntries(
        Object.entries(state.pluginContexts).filter(([id]) => !evicted.has(id))
      ),
    })
  }
}

const updateSession = (id: string, update: (session: Session) => Session) =>
  set((state) => {
    const previous = Object.hasOwn(state.sessionCache, id) ? state.sessionCache[id] : undefined
    if (!previous) {
      return state
    }
    const session = update(previous)
    if (session === previous) {
      return state
    }
    return {
      sessionCache: { ...state.sessionCache, [id]: session },
      sessions: sameSummary(previous, session)
        ? state.sessions
        : sortSessions(
            state.sessions.map((summary) =>
              summary.id === id ? toSessionSummary(session) : summary
            )
          ),
    }
  })

const FALLBACK_TITLE_LENGTH = 30

/** 第一条提问压成一行后的前 30 个字；没有文字（只发了附件）时返回空。 */
const fallbackTitle = (session: Session | undefined): string => {
  const first = session?.messages.find((message) => message.role === 'user')
  const text = first?.role === 'user' ? first.content.replace(/\s+/g, ' ').trim() : ''
  const chars = Array.from(text)
  return chars.length > FALLBACK_TITLE_LENGTH
    ? `${chars.slice(0, FALLBACK_TITLE_LENGTH).join('')}…`
    : text
}

const updateReply = (sessionId: string, reply: AssistantMessage) =>
  updateSession(sessionId, (session) => ({
    ...session,
    messages: session.messages.map((message) =>
      message.id === reply.id
        ? { ...reply, parentId: message.parentId, selectedChildId: message.selectedChildId }
        : message
    ),
  }))

const persist = (sessionId: string) => {
  const session = getSession(sessionId)
  if (!session) {
    return
  }
  unsavedSessions.add(sessionId)
  if (
    deletingSessions.has(sessionId) || copyingSessions.has(sessionId) ||
    get().sessionConflicts[sessionId] === true || savingSessions.get(sessionId) === session
  ) {
    return
  }
  const epoch = historyEpoch
  const files = pendingFiles.get(sessionId)
  savingSessions.set(sessionId, session)
  void db.saveSession(session, files).then(() => {
    if (epoch !== historyEpoch || !getSession(sessionId)) {
      return
    }
    if (pendingFiles.get(sessionId) === files) {
      pendingFiles.delete(sessionId)
    }
    const latest = getSession(sessionId) === session
    if (latest) {
      unsavedSessions.delete(sessionId)
    }
    // 续写旧分支时，正在生成的回复可能不在消息数组的最后。
    const live = getStreamController(sessionId)
      ? session.messages.findLast((message) => message.role === 'assistant' && message.status === 'streaming')
      : undefined
    const checkpoint = live?.role === 'assistant' && live.checkpointAt
    set((state) => ({
      sessionSaveErrors: without(state.sessionSaveErrors, sessionId),
      lastCheckpoint: checkpoint
        ? { ...state.lastCheckpoint, [sessionId]: checkpoint }
        : without(state.lastCheckpoint, sessionId),
      searchRevision: state.searchRevision + (latest && !getStreamController(sessionId) ? 1 : 0),
    }))
    if (latest) {
      trimSessionCache()
    }
  }).catch((error: unknown) => {
    if (epoch !== historyEpoch || !getSession(sessionId)) {
      return
    }
    if (error instanceof db.StorageHttpError && error.status === 412) {
      set((state) => ({ sessionConflicts: { ...state.sessionConflicts, [sessionId]: true } }))
      return
    }
    db.reportStorageError('save session')(error)
    set((state) => ({ sessionSaveErrors: { ...state.sessionSaveErrors, [sessionId]: true } }))
  }).finally(() => {
    if (savingSessions.get(sessionId) === session) {
      savingSessions.delete(sessionId)
    }
  })
}

export const retrySaveSessions = () => {
  if (!get().importingHistory) {
    unsavedSessions.forEach(persist)
  }
}

/** 离开前先合并尚未绘制的增量；隐藏期间浏览器可能暂停动画帧。 */
export const bindChatPersistence = () => {
  const save = () => {
    if (get().importingHistory) {
      return
    }
    for (const flush of streamFlushes.values()) {
      flush()
    }
    retrySaveSessions()
  }
  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden') {
      save()
    }
  }
  const release = window.workbenchDesktop?.onCloseCheck?.(checkBeforeClose)
  const warnOnClose = (event: BeforeUnloadEvent) => {
    if (get().importingHistory || liveWork() || unsavedSessions.size || copyingSessions.size) {
      event.preventDefault()
      event.returnValue = true
    }
  }
  // 旧版桌面壳没有关闭握手。尽早请求保存，不拦截 Electron 的退出流程。
  const onUnload = window.workbenchDesktop ? save : warnOnClose
  if (!release) {
    window.addEventListener('beforeunload', onUnload)
  }
  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('pagehide', save)
  window.addEventListener('online', retrySaveSessions)
  return () => {
    document.removeEventListener('visibilitychange', onVisibilityChange)
    window.removeEventListener('pagehide', save)
    window.removeEventListener('online', retrySaveSessions)
    window.removeEventListener('beforeunload', onUnload)
    release?.()
  }
}

/** 按当前开关创建回复：深度思考对应 thinking，智能搜索控制 deepseek_web_search。 */
const createReply = (): AssistantMessage => {
  const { thinking, search } = useSettings.getState()
  return {
    id: createId(),
    role: 'assistant',
    createdAt: Date.now(),
    model: null,
    thinking,
    search,
    prefix: true,
    status: 'pending',
    blocks: [],
  }
}

/** 仍在生成中的回复（页面关闭或导出时未结束）按「已停止」处理 */
const settleInterrupted = (session: Session): Session => {
  if (
    !session.messages.some(
      (m) => m.role === 'assistant' && (m.status === 'pending' || m.status === 'streaming')
    )
  ) {
    return session
  }
  return {
    ...session,
    messages: session.messages.map((m) =>
      m.role === 'assistant' && (m.status === 'pending' || m.status === 'streaming')
        ? { ...settleReply(m, 'stopped', m.checkpointAt ?? session.updatedAt), recovered: true }
        : m
    ),
  }
}

export const initChat = (): Promise<void> => {
  if (get().ready) {
    return Promise.resolve()
  }
  if (initTask) {
    return initTask
  }
  const epoch = historyEpoch
  set({ initError: false })
  initTask = (async () => {
    try {
      const summaries = await db.loadSessionSummaries()
      if (epoch === historyEpoch) {
        set({ ready: true, sessions: sortSessions(summaries) })
      }
    } catch (error) {
      if (epoch === historyEpoch) {
        set({ initError: true })
        db.reportStorageError('read local sessions')(error)
      }
    } finally {
      if (epoch === historyEpoch) {
        initTask = undefined
      }
    }
  })()
  return initTask
}

/** 同一会话合并并发读取；切换只改变 activeId，旧请求不会把界面切回去。 */
const ensureSessionLoaded = (id: string): Promise<void> => {
  if (getSession(id)) {
    return Promise.resolve()
  }
  const pending = sessionLoads.get(id)
  if (pending) {
    return pending.promise
  }
  const epoch = historyEpoch
  set((state) => ({ sessionLoadErrors: { ...state.sessionLoadErrors, [id]: false } }))
  const load = { promise: Promise.resolve() }
  sessionLoads.set(id, load)
  load.promise = (async () => {
    try {
      const stored = await db.loadSession(id)
      if (epoch !== historyEpoch || sessionLoads.get(id) !== load) {
        return
      }
      const summary = get().sessions.find((session) => session.id === id)
      if (!summary) {
        return
      }
      if (!stored) {
        throw new Error(`Session ${id} is missing from local storage`)
      }
      // 只读打开另一窗口正在生成的对话时，不能把“已停止”写回去覆盖它。
      const session = settleInterrupted(normalizeSession(stored))
      touchSession(id)
      set((state) => ({
        sessionCache: { ...state.sessionCache, [id]: session },
        sessions: sameSummary(session, summary) ? state.sessions : sortSessions(
          state.sessions.map((item) => item.id === id ? toSessionSummary(session) : item)
        ),
      }))
      trimSessionCache()
    } catch (error) {
      if (epoch === historyEpoch && sessionLoads.get(id) === load) {
        set((state) => ({ sessionLoadErrors: { ...state.sessionLoadErrors, [id]: true } }))
        db.reportStorageError('read session')(error)
      }
    } finally {
      if (sessionLoads.get(id) === load) {
        sessionLoads.delete(id)
      }
    }
  })()
  return load.promise
}

/** 等所有回复的收尾（落盘）完成 */
const waitForIdle = (sessionId?: string) =>
  new Promise<void>((resolve) => {
    const isIdle = (state: ChatState) =>
      sessionId === undefined
        ? Object.keys(state.streaming).length === 0
        : !Object.hasOwn(state.streaming, sessionId)
    if (isIdle(get())) {
      resolve()
      return
    }
    const unsubscribe = useChatStore.subscribe((state) => {
      if (isIdle(state)) {
        unsubscribe()
        resolve()
      }
    })
  })

const liveWork = () => {
  const drafting = useDrafts.getState().drafts.size > 0
  const streaming = Object.keys(get().streaming).length > 0
  return drafting && streaming ? 'both' : drafting ? 'draft' : streaming ? 'stream' : null
}

/** 关闭前只上报状态。收到明确的退出确认之后才会停止生成，草稿不会写盘。 */
export const checkBeforeClose = async (finish: boolean): Promise<string> => {
  const busy = () => get().importingHistory || copyingSessions.size > 0 || deletingSessions.size > 0
  if (busy()) {
    return 'busy'
  }
  const work = liveWork()
  if (!finish && work) {
    return work
  }
  if (finish) {
    for (const controller of Object.values(get().streaming)) {
      controller.abort()
    }
    await waitForIdle()
  }
  retrySaveSessions()
  await db.waitForStorage()
  if (busy()) {
    return 'busy'
  }
  if (!finish && liveWork()) {
    return liveWork() ?? 'busy'
  }
  if (Object.keys(get().streaming).length > 0) {
    return 'busy'
  }
  return unsavedSessions.size || Object.keys(get().sessionConflicts).length ? 'unsaved' : 'ready'
}

/**
 * 替换历史对话：先写入暂存，成功后原子替换旧记录；写入为空即删除全部会话与附件。
 * 期间停止生成并禁止修改会话；失败时清除暂存，保留原有记录。
 */
export const replaceHistory = async (write: () => Promise<void>): Promise<number> => {
  if (get().importingHistory || copyingSessions.size) {
    throw new Error('History replacement is already in progress')
  }
  set({ importingHistory: true })
  try {
    for (const controller of Object.values(get().streaming)) {
      controller.abort()
    }
    // 已开始的单条删除先同步到内存，避免本次替换失败后列表残留已被删除的记录。
    await Promise.all(deletionTasks)
    historyEpoch += 1
    initTask = undefined
    sessionLoads.clear()
    await waitForIdle()
    await db.clearStaging()
    let summaries: SessionSummary[]
    try {
      await write()
      summaries = await db.commitStaging()
    } catch (error) {
      await db.clearStaging().catch(db.reportStorageError('clear unfinished history replacement'))
      throw error
    }
    sessionAccess.clear()
    unsavedSessions.clear()
    savingSessions.clear()
    pendingFiles.clear()
    clearAllDrafts()
    resetTasks()
    set({
      ready: true,
      initError: false,
      sessions: sortSessions(summaries),
      sessionCache: {},
      pluginContexts: {},
      sessionLoadErrors: {},
      sessionSaveErrors: {},
      sessionConflicts: {},
      lastCheckpoint: {},
      searchTarget: null,
      activeId: null,
    })
    return summaries.length
  } finally {
    set({ importingHistory: false })
    retrySaveSessions()
    const { activeId, ready } = get()
    // 替换失败时恢复被取消的详情读取，原有记录继续可用。
    if (activeId !== null) {
      void ensureSessionLoaded(activeId)
    } else if (!ready) {
      void initChat()
    }
  }
}

export const newChat = () => {
  if (!get().importingHistory) {
    showChat()
    set({ activeId: null, searchTarget: null })
    trimSessionCache()
  }
}

export const selectSession = (id: string, query?: string) => {
  if (!get().importingHistory && get().sessions.some((session) => session.id === id)) {
    showChat()
    touchSession(id)
    set({ activeId: id, searchTarget: query ? { sessionId: id, query } : null })
    void ensureSessionLoaded(id)
    trimSessionCache()
  }
}

export const renameSession = async (id: string, title: string): Promise<boolean> => {
  if (get().importingHistory || deletingSessions.has(id) || copyingSessions.has(id)) {
    return false
  }
  const controller = getStreamController(id)
  if (controller) {
    titleRequests.delete(controller)
  }
  if (getSession(id)) {
    updateSession(id, (session) => ({ ...session, title }))
    persist(id)
    return true
  }
  const epoch = historyEpoch
  try {
    await db.renameSession(id, title)
    if (epoch !== historyEpoch) {
      return true
    }
    if (getSession(id)) {
      updateSession(id, (session) => ({ ...session, title }))
    } else {
      set((state) => ({
        sessions: state.sessions.map((session) => session.id === id ? { ...session, title } : session),
      }))
    }
    return true
  } catch (error) {
    db.reportStorageError('rename session')(error)
    return false
  }
}

/** 先写入新的 id。写入失败时原缓存、待保存附件和对方版本都不动。 */
export const keepConflictCopy = async (id: string, title: string): Promise<boolean> => {
  const current = getSession(id)
  if (!current || !get().sessionConflicts[id] || get().importingHistory ||
      getStreamController(id) || deletingSessions.has(id) || copyingSessions.has(id)) {
    return false
  }
  copyingSessions.add(id)
  try {
    const copy = { ...current, id: createId(), title, updatedAt: Date.now() }
    const original = await db.loadSession(id, false)
    await db.saveSession(copy, pendingFiles.get(id))
    // 旧窗口不能替新会话放开只读或远端执行限制。
    const settings = useSettings.getState()
    if (settings.readOnlySessions.has(id)) {
      setSessionReadOnly(copy.id, true)
    }
    if (settings.execRemoteDisabledSessions.has(id)) {
      setSessionExecRemote(copy.id, false)
    }
    touchSession(copy.id)
    const unchanged = current === getSession(id)
    if (unchanged) {
      moveDraft(id, copy.id)
      unsavedSessions.delete(id)
      pendingFiles.delete(id)
      sessionAccess.delete(id)
    }
    set((state) => ({
      activeId: unchanged && state.activeId === id ? copy.id : state.activeId,
      sessions: sortSessions([
        toSessionSummary(copy),
        ...(unchanged && original ? [toSessionSummary(original)] : []),
        ...state.sessions.filter((item) => !unchanged || item.id !== id),
      ]),
      sessionCache: { ...(unchanged ? without(state.sessionCache, id) : state.sessionCache), [copy.id]: copy },
      pluginContexts: unchanged ? without(state.pluginContexts, id) : state.pluginContexts,
      sessionConflicts: unchanged ? without(state.sessionConflicts, id) : state.sessionConflicts,
      sessionSaveErrors: unchanged ? without(state.sessionSaveErrors, id) : state.sessionSaveErrors,
      lastCheckpoint: unchanged ? without(state.lastCheckpoint, id) : state.lastCheckpoint,
    }))
    trimSessionCache()
    return true
  } catch (error) {
    db.reportStorageError('save conflict copy')(error)
    return false
  } finally {
    copyingSessions.delete(id)
  }
}

/**
 * 删除会话；本地原件仅在没有其他会话引用时清理。远端文件不删：导入、编辑、重新生成都会复用同一个附件，
 * 同一服务端文件可能被多个会话引用，不维护引用计数。
 */
export const removeSession = (id: string): Promise<boolean> => {
  const task = removeSessionData(id).finally(() => deletionTasks.delete(task))
  deletionTasks.add(task)
  return task
}

const removeSessionData = async (id: string): Promise<boolean> => {
  if (get().importingHistory || deletingSessions.has(id) || copyingSessions.has(id)) {
    return false
  }
  const epoch = historyEpoch
  deletingSessions.add(id)
  try {
    getStreamController(id)?.abort()
    // 等本会话的流收尾，避免删除之后又被收尾保存写回来。
    await waitForIdle(id)
    if (epoch !== historyEpoch) {
      return false
    }
    await db.deleteSession(id)
    saveTask(id, undefined)
    if (useSettings.getState().readOnlySessions.has(id)) {
      setSessionReadOnly(id, false)
    }
    if (useSettings.getState().execRemoteDisabledSessions.has(id)) {
      setSessionExecRemote(id, true)
    }
    if (epoch !== historyEpoch) {
      return true
    }
    sessionLoads.delete(id)
    sessionAccess.delete(id)
    unsavedSessions.delete(id)
    pendingFiles.delete(id)
    clearDraft(id)
    set((state) => ({
      sessions: state.sessions.filter((session) => session.id !== id),
      pluginContexts: Object.fromEntries(Object.entries(state.pluginContexts).filter(([key]) => key !== id)),
      sessionCache: Object.fromEntries(
        Object.entries(state.sessionCache).filter(([key]) => key !== id)
      ),
      sessionLoadErrors: Object.fromEntries(
        Object.entries(state.sessionLoadErrors).filter(([key]) => key !== id)
      ),
      sessionSaveErrors: without(state.sessionSaveErrors, id),
      sessionConflicts: without(state.sessionConflicts, id),
      lastCheckpoint: without(state.lastCheckpoint, id),
      activeId: state.activeId === id ? null : state.activeId,
      searchTarget: state.searchTarget?.sessionId === id ? null : state.searchTarget,
    }))
    return true
  } catch (error) {
    db.reportStorageError('delete session')(error)
    return false
  } finally {
    deletingSessions.delete(id)
    // 删除失败时保留会话，并保存停止生成后的最新状态。
    if (getSession(id)) {
      if (get().importingHistory) {
        unsavedSessions.add(id)
      } else {
        persist(id)
      }
    }
  }
}

export const stopReply = (sessionId: string) => getStreamController(sessionId)?.abort()

/**
 * 提交指定会话的最新草稿；null 表示新建会话。
 * 同步接收成功才清空草稿，附件原件由会话接管；保存失败仍通过保存入口重试。
 */
export const sendMessage = (targetSessionId: string | null, override?: { text: string }) => {
  if (get().importingHistory || !get().ready) {
    return false
  }
  // override：回答进行中排队的那句，这一轮结束后自动发出；只有文字，不动输入框里的草稿
  const prepared = override
    ? { text: override.text, files: [] }
    : prepareDraftMessage(getDraft(targetSessionId), useUploads.getState().tasks)
  if (!prepared) {
    return false
  }
  const { text, files } = prepared
  const now = Date.now()
  let sessionId = targetSessionId
  if (
    sessionId !== null &&
    (deletingSessions.has(sessionId) || copyingSessions.has(sessionId) ||
      getStreamController(sessionId) || !getSession(sessionId))
  ) {
    return false
  }
  if (sessionId === null) {
    const session: Session = {
      id: createId(),
      title: '',
      createdAt: now,
      updatedAt: now,
      messages: [],
      rootMessageId: null,
    }
    sessionId = session.id
    claimDraftTask(sessionId)
    if (useSettings.getState().readOnlySessions.has(null)) {
      setSessionReadOnly(sessionId, true)
      setSessionReadOnly(null, false)
    }
    if (useSettings.getState().execRemoteDisabledSessions.has(null)) {
      setSessionExecRemote(sessionId, false)
      setSessionExecRemote(null, true)
    }
    touchSession(session.id)
    set((state) => ({
      sessions: [toSessionSummary(session), ...state.sessions],
      sessionCache: { ...state.sessionCache, [session.id]: session },
      activeId: session.id,
    }))
  }
  const current = getSession(sessionId)
  if (!current) {
    return false
  }
  if (get().searchTarget) {
    set({ searchTarget: null })
  }
  const history = getVisibleMessages(current)
  const question: UserMessage = {
    id: createId(),
    role: 'user',
    content: text,
    files: files.map(({ id, serverId, name, size, isImage, mimeType }) => ({
      id,
      serverId,
      name,
      size,
      isImage,
      mimeType,
    })),
    createdAt: now,
  }
  const reply = createReply()
  updateSession(sessionId, (session) => ({
    ...appendBranch(session, history.at(-1)?.id ?? null, [question, reply]),
    updatedAt: now,
  }))
  if (files.length > 0) {
    pendingFiles.set(sessionId, [
      ...(pendingFiles.get(sessionId) ?? []),
      ...files.map(({ id, blob }) => ({ id, blob })),
    ])
  }
  persist(sessionId)
  if (!override) {
    clearSentDraft(targetSessionId)
  }
  void streamReply(sessionId, reply, { history, question })
  return true
}

/** 把文字接回输入框末尾（撤回、停止后退回） */
const restoreToDraft = (sessionId: string, text: string) => {
  const current = getDraft(sessionId).text
  setDraftText(sessionId, current.trim() ? `${current}\n${text}` : text)
}

/** 回答进行中点发送：带附件不发；只有文字时交给「待送达」（能插就插，否则排队到这一轮结束） */
export const sendDuringReply = async (sessionId: string): Promise<'sending' | 'queued' | 'refused'> => {
  const draft = getDraft(sessionId)
  const text = draft.text.trim()
  // 手动压缩也占着 streaming，但它不是模型回答，插不进也不会结算（复审 5）
  if (!text || draft.attachments.length > 0 || !getStreamController(sessionId) || get().compacting[sessionId]) {
    return 'refused'
  }
  setDraftText(sessionId, '')
  const id = createId()
  const turn = usePendingNote.getState().turns[sessionId]
  // 还不知道回合编号（第一段输出前），或者前面已有待送达（保持先后顺序），就排队
  if (!turn || hasPendingNote(sessionId)) {
    addNote(sessionId, text, 'queued', id)
    return 'queued'
  }
  const note = addNote(sessionId, text, 'sending', id)
  if (await postNote(sessionId, turn, id, text)) {
    return note.phase
  }
  queueNote(sessionId, id)
  return 'queued'
}

/** 撤回排队的那句，文字退回输入框 */
export const withdrawNote = (sessionId: string) => {
  const text = takeQueuedText(sessionId)
  if (text) {
    restoreToDraft(sessionId, text)
  }
}

/** 这一轮结束：正常结束就把待送达作为新提问发出；停止或出错退回输入框 */
const settlePendingNote = (sessionId: string, status: AssistantMessage['status']) => {
  const note = takeNote(sessionId)
  const action = settleAction(status === 'done' || status === 'stopped' ? status : 'error', note)
  if (!note || action === 'none') {
    return
  }
  if (action === 'send' && sendMessage(sessionId, { text: note.text })) {
    return
  }
  restoreToDraft(sessionId, note.text)
}

/** 重新生成当前路径上的回答：在原问题下新增版本，不覆盖旧回答和后续对话。 */
export const regenerateReply = (sessionId: string, messageId?: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId) || copyingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const index =
    messageId === undefined ? path.length - 1 : path.findIndex((m) => m.id === messageId)
  const question = path[index - 1]
  if (question?.role !== 'user' || path[index]?.role !== 'assistant') {
    return
  }
  if (index !== path.length - 1) { pauseTask(sessionId) }
  const history = path.slice(0, index - 1)
  const reply = createReply()
  updateSession(sessionId, (s) => ({
    ...appendBranch(s, question.id, [reply]),
    updatedAt: Date.now(),
  }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history, question })
}

/** 编辑提问后新增同父版本，保留原文件；旧问题的所有回答与后续对话仍可切回。 */
export const editMessage = (sessionId: string, messageId: string, content: string): boolean => {
  if (get().importingHistory || deletingSessions.has(sessionId) || copyingSessions.has(sessionId)) {
    return false
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return false
  }
  const path = getVisibleMessages(session)
  const index = path.findIndex((message) => message.id === messageId)
  const previous = path[index]
  const text = content.trim()
  if (previous?.role !== 'user' || (!text && previous.files.length === 0)) {
    return false
  }
  if (index !== path.length - 2) { pauseTask(sessionId) }
  const question: UserMessage = {
    id: createId(),
    role: 'user',
    content: text,
    files: previous.files,
    createdAt: Date.now(),
  }
  const reply = createReply()
  updateSession(sessionId, (s) => ({
    ...appendBranch(s, path[index - 1]?.id ?? null, [question, reply]),
    updatedAt: Date.now(),
  }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history: path.slice(0, index), question })
  return true
}

export const selectMessageVersion = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId) || copyingSessions.has(sessionId)) {
    return
  }
  if (getStreamController(sessionId)) {
    return
  }
  pauseTask(sessionId)
  updateSession(sessionId, (session) => selectVersion(session, messageId))
  persist(sessionId)
}

/** 查找不会自动切走当前分支；只在点击“查看该版本”后改变选择。 */
export const revealSearchVersion = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId) || copyingSessions.has(sessionId) ||
      getStreamController(sessionId)) {
    return
  }
  const current = getSession(sessionId)
  if (!current) {
    return
  }
  const session = revealMessage(current, messageId)
  if (session === current) {
    return
  }
  pauseTask(sessionId)
  updateSession(sessionId, () => session)
  set((state) => ({ searchTarget: state.searchTarget && { ...state.searchTarget, messageId } }))
  persist(sessionId)
}

/** 继续最后一条未完成的回答：保留原消息与开关，仅将新流的内容追加到原块之后。 */
export const continueReply = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId) || copyingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const question = path.at(-2)
  const previous = path.at(-1)
  if (
    question?.role !== 'user' ||
    previous?.role !== 'assistant' ||
    previous.id !== messageId ||
    !canContinueReply(previous)
  ) {
    return
  }
  // Preserve the stopped text and stopReason. A continuation is not a new question.
  if (holdTaskContinuation(sessionId, canUseLocalTask(useToolsInfo.getState()))) { return }
  const { thinking, search } = useSettings.getState()
  const reply: AssistantMessage = {
    ...previous,
    // 收到本次 message_start 才能确认实际响应的模型。
    recovered: undefined,
    checkpointAt: undefined,
    thinking: previous.thinking ?? thinking,
    search: previous.search ?? search,
    status: 'pending',
    stopReason: undefined,
    stopDetails: undefined,
    error: undefined,
  }
  updateReply(sessionId, reply)
  updateSession(sessionId, (s) => ({ ...s, updatedAt: Date.now() }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history: path.slice(0, -2), question, prefix: previous })
}

/** 附件补传失败后重试：保留原回答位置，重新补传并请求 */
export const retryUpload = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId) || copyingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const index = path.findIndex((message) => message.id === messageId)
  const question = path[index - 1]
  const previous = path[index]
  if (
    question?.role !== 'user' ||
    previous?.role !== 'assistant' ||
    previous.error?.kind !== 'upload'
  ) {
    return
  }
  // Retrying an old attachment follows the same branch rule as regenerating its answer.
  if (index !== path.length - 1) { pauseTask(sessionId) }
  const reply: AssistantMessage = { ...previous, status: 'pending', error: undefined }
  updateReply(sessionId, reply)
  persist(sessionId)
  void streamReply(sessionId, reply, { history: path.slice(0, index - 1), question })
}

type Request = { history: Message[]; question: UserMessage; prefix?: AssistantMessage }

/** 把补传得到的 serverId 写回会话里所有引用同一附件的消息（编辑、重新生成会共用附件） */
const saveServerIds = (sessionId: string, serverIds: Map<string, string>) => {
  if (serverIds.size === 0) {
    return
  }
  updateSession(sessionId, (session) => ({
    ...session,
    messages: session.messages.map((message) =>
      message.role === 'user' && message.files.some((file) => serverIds.has(file.id))
        ? {
            ...message,
            files: message.files.map((file) =>
              serverIds.has(file.id) ? { ...file, serverId: serverIds.get(file.id) ?? null } : file
            ),
          }
        : message
    ),
  }))
  persist(sessionId)
}

/**
 * 附件的服务端 id：已有直接用；正在上传的等待同一任务；否则读取本地原件补传。
 * 本地也没有原件（导入的文档附件只有元数据）时返回 null，该附件只展示、不进入请求。
 */
const ensureServerId = async (apiKey: string, file: FileAttachment): Promise<string | null> => {
  if (file.serverId) {
    return file.serverId
  }
  const task = useUploads.getState().tasks[file.id]
  if (task?.status === 'done') {
    return task.serverId
  }
  const blob = await db.loadFile(file.id)
  if (!blob) {
    return null
  }
  return uploadAttachment(apiKey, file.id, blob, file.name, file.isImage)
}

/** 用会话里的最新消息替换请求快照：重传前会重置附件的 serverId，快照必须跟着更新 */
const refreshRequest = (sessionId: string, request: Request): Request => {
  const session = getSession(sessionId)
  if (!session) {
    return request
  }
  const byId = new Map(session.messages.map((message) => [message.id, message]))
  const pick = <T extends Message>(message: T): T =>
    (byId.get(message.id) as T | undefined) ?? message
  return {
    history: request.history.map(pick),
    question: pick(request.question),
    prefix: request.prefix,
  }
}

/**
 * 发送前补齐附件的 serverId。
 * - 本轮提问的附件并行补齐，任一失败则整体失败，已成功的照常写回，重试时复用成功结果；
 * - 历史轮次（仅进入上下文的）中没有 serverId 的附件，多为导入的图片：从最新的消息往前逐张补传，
 *   失败静默跳过，该附件不进入本次请求，下次发送时再试。
 */
const prepareFiles = async (sessionId: string, request: Request, signal: AbortSignal) => {
  const epoch = historyEpoch
  // 服务端判定 file_id 失效时会清掉会话里的 serverId，先用最新消息替换请求快照，
  // 否则快照里仍是旧 id，补传会直接复用它。
  request = refreshRequest(sessionId, request)
  const apiKey = useSettings.getState().apiKey ?? ''
  const serverIds = new Map<string, string>()
  // 停止生成立即生效；上传本身不取消（输入框与其他消息可能共用同一任务），完成后照常写回 serverId
  const aborted = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
  const uploads = Promise.allSettled(
    request.question.files.map(async (file) => {
      const serverId = await ensureServerId(apiKey, file)
      if (serverId) {
        serverIds.set(file.id, serverId)
      }
    })
  )
  void uploads.then(() => {
    if (epoch === historyEpoch) {
      saveServerIds(sessionId, serverIds)
    }
  })
  const results = await Promise.race([uploads, aborted])
  const failed = results.find((result) => result.status === 'rejected')
  if (failed) {
    throw failed.reason
  }

  const pending = new Map<string, FileAttachment>()
  for (const [user] of getContextRounds(request.history).toReversed()) {
    for (const file of user.files) {
      if (!file.serverId && !serverIds.has(file.id) && !pending.has(file.id)) {
        pending.set(file.id, file)
      }
    }
  }
  for (const file of pending.values()) {
    signal.throwIfAborted()
    try {
      const serverId = await Promise.race([ensureServerId(apiKey, file), aborted])
      if (serverId) {
        serverIds.set(file.id, serverId)
        saveServerIds(sessionId, new Map([[file.id, serverId]]))
      }
    } catch {
      signal.throwIfAborted()
    }
  }

  // 用补齐后的会话重新取历史与提问，保证请求里都是 serverId
  const session = getSession(sessionId)
  const resolve = <T extends Message>(message: T): T =>
    (session?.messages.find((m) => m.id === message.id) as T | undefined) ?? message
  return {
    history: request.history.map(resolve),
    question: resolve(request.question),
    prefix: request.prefix,
  }
}

/** 本次请求实际会用到的服务端 file_id */
const collectServerFileIds = (request: Request): Set<string> => {
  const ids = new Set<string>()
  const add = (files: FileAttachment[]) => {
    for (const file of files) {
      if (file.serverId) {
        ids.add(file.serverId)
      }
    }
  }
  add(request.question.files)
  for (const [user] of getContextRounds(request.history)) {
    add(user.files)
  }
  return ids
}

/**
 * 服务端判定 file_id 失效时，清掉对应附件的 serverId 并丢弃旧的上传任务，
 * 下一次补齐会重新读取本地原件上传。报错里点名了 file_id 就只重置这些，
 * 没点名（如 invalid file_id）则重置本次请求用到的全部附件。
 */
const reuploadInvalidatedFiles = (sessionId: string, request: Request, error: unknown): boolean => {
  if (!(error instanceof ApiError) || !getFileErrorCode(error)) {
    return false
  }
  const mentioned = extractFileIds(error.message)
  // 重试时原始快照里还是上一轮已被清掉的 serverId，先换成会话里的最新消息
  const targets =
    mentioned.length > 0
      ? new Set(mentioned)
      : collectServerFileIds(refreshRequest(sessionId, request))
  const session = getSession(sessionId)
  if (targets.size === 0 || !session) {
    return false
  }
  const localIds: string[] = []
  const messages = session.messages.map((message) => {
    if (message.role !== 'user') {
      return message
    }
    let changed = false
    const files = message.files.map((file) => {
      if (!file.serverId || !targets.has(file.serverId)) {
        return file
      }
      localIds.push(file.id)
      changed = true
      return { ...file, serverId: null }
    })
    return changed ? { ...message, files } : message
  })
  if (localIds.length === 0) {
    return false
  }
  updateSession(sessionId, (current) => ({ ...current, messages }))
  // 上传任务里可能还留着同一个失效的 serverId，清掉后 ensureServerId 才会重新上传
  localIds.forEach(cancelUpload)
  persist(sessionId)
  return true
}

/** 重传前的退避等待；停止生成时立即返回，由调用方按已停止收尾 */
const waitForRetry = (attempt: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    function onAbort() {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      },
      FILE_RETRY_BASE_DELAY * 2 ** attempt
    )
    signal.addEventListener('abort', onAbort, { once: true })
  })

/**
 * 请求并消费流：先补齐附件的 serverId，再发请求；流式增量按动画帧刷新内存，完成、失败或停止后落盘。
 * 补传失败时回复记为 upload 错误，可重试。
 * 服务端判定 file_id 失效时重新补传后重发，退避重试且次数有上限，超过则按原始报错收尾。
 */
const streamReply = async (sessionId: string, initial: AssistantMessage, request: Request) => {
  const statusAtSend = useToolsInfo.getState()
  const enabledAtSend = canUseLocalTask(statusAtSend)
  const planAtSend = getTask(sessionId).plan
  const activeAtSend = planAtSend?.mode === 'active'
  // A hidden task must not return mid-upload, or silently lose a zero-tool limit.
  const unknownLocal = activeAtSend && !enabledAtSend
  if (unknownLocal) { pauseTask(sessionId) }
  const localTask = startTaskTurn(sessionId, initial.id, enabledAtSend)
  const controller = new AbortController()
  if (!getSession(sessionId)?.title) {
    titleRequests.add(controller)
  }
  set((state) => ({
    streaming: { ...state.streaming, [sessionId]: controller },
    pluginContexts: Object.fromEntries(Object.entries(state.pluginContexts).filter(([id]) => id !== sessionId)),
  }))
  let reply = initial
  let frame = 0
  let drawn = initial
  let timer: ReturnType<typeof setTimeout> | undefined
  const flush = () => {
    cancelAnimationFrame(frame)
    frame = 0
    if (drawn !== reply) {
      drawn = reply
      updateReply(sessionId, reply)
    }
  }
  const checkpoint = (leaving = false) => {
    timer = undefined
    if (controller.signal.aborted || get().importingHistory || get().sessionConflicts[sessionId] === true) {
      return
    }
    // 后端忙时最多保留一个定时器，不排队保存过时的增量。
    if (!leaving && savingSessions.has(sessionId)) {
      timer = setTimeout(checkpoint, CHECKPOINT_MS)
      return
    }
    reply = reply.stopReason === 'refusal'
      ? settleReply(reply, 'done', Date.now())
      : { ...reply, checkpointAt: Date.now() }
    flush()
    persist(sessionId)
  }
  streamFlushes.set(sessionId, () => {
    // visibilitychange 和 pagehide 可能连续发生；同一段新内容只提前落盘一次。
    if (timer !== undefined) {
      clearTimeout(timer)
      checkpoint(true)
    }
  })

  let compactNote: PluginHookText | undefined
  try {
    for (let attempt = 0; ; attempt += 1) {
      /** 附件补齐前出错属于上传失败，请求还没有发出 */
      let preparing = true
      let receivedContent = false
      try {
        if (unknownLocal) {
          preparing = false
          throw new Error(bilingual('本机工具能力暂时无法核实。已暂停固定任务，这次没有请求模型。请检查任务和工具上限后再发送。', 'Can’t check local tools right now. The pinned task was paused and nothing was sent to the model. Check the task and tool limit, then send again.'))
        }
        let prepared = await prepareFiles(sessionId, request, controller.signal)
        preparing = false
        // 上下文压缩只在第一次发送前试一次；重试时 prepareFiles 会从会话里取到已写入的总结。
        if (attempt === 0 && !prepared.prefix) {
          const outcome = await autoCompact(sessionId, prepared, controller.signal)
          if (outcome === 'failed') {
            compactNote = COMPACT_FAILED_NOTE
          } else if (outcome === 'done') {
            const fresh = refreshRequest(sessionId, prepared)
            prepared = { ...prepared, history: fresh.history, question: fresh.question }
          }
        }
        // 附件就绪后获取本轮信息；续写沿用原回答快照，重新生成的快照独立保存。
        const latestReminder = prepared.prefix
          ? prepared.prefix.latestReminder
          : createLatestReminder(useSettings.getState())
        if (reply.latestReminder !== latestReminder) {
          reply = { ...reply, latestReminder }
          flush()
          persist(sessionId)
        }
        const messages = toRequestMessages(
          prepared.history,
          prepared.question,
          prepared.prefix,
          initial.thinking ?? false,
          latestReminder
        )
        const { readOnlySessions, execRemoteDisabledSessions } = useSettings.getState()
        const readOnly = readOnlySessions.has(sessionId)
        controller.signal.throwIfAborted()
        if (localTask) {
          if (getTask(sessionId).plan !== planAtSend) {
            throw new Error(bilingual('准备消息时任务已更改，这次没有请求模型。请核对任务后重新发送。', 'The task changed while the message was being prepared. Nothing was sent to the model. Check the task and send again.'))
          }
          if (!canUseLocalTask(useToolsInfo.getState())) {
            pauseTask(sessionId)
            throw new Error(bilingual('本机工具能力已变化，无法核实工具上限。已暂停固定任务，这次没有请求模型。', 'Local tools changed, so the tool limit can’t be checked. The pinned task was paused and nothing was sent to the model.'))
          }
          if (messages.at(-1)?.role !== 'user') {
            throw new Error(bilingual('固定任务只随提问发送。请新发一条提问，或先暂停任务再续写原回答。', 'Pinned tasks go with a new message only. Send a new message, or pause the task before continuing the old reply.'))
          }
        }
        const events = streamMessage(
          useSettings.getState().apiKey ?? '',
          // 中立请求：不带任何模型私有字段（身份提示词、DeepSeek 工具、safety_check 都归后端插件）
          {
            messages,
            thinking: { type: initial.thinking ? 'enabled' : 'disabled' },
            x_workbench: {
              search: !readOnly && (initial.search ?? false),
              readOnly,
              execRemote: !readOnly && !execRemoteDisabledSessions.has(sessionId),
              title: titleRequests.has(controller),
              // 当前对话编号：后端「搜聊天记录」工具据此排除正在进行的这个对话
              session: sessionId,
              locale: useSettings.getState().locale,
              ...(localTask ? { localTask } : {}),
            },
          },
          controller.signal,
          initial.id
        )
        const blockIndexes = new Map<number, number>()
        let annotations: PluginHookText[] | undefined
        for await (const event of events) {
          controller.signal.throwIfAborted()
          if (localTask && event.type === 'content_block_start' && event.content_block.type === 'tool_result') {
            noteTaskResult(sessionId, initial.id, event.content_block.is_error === true, event.content_block.x_repeated === true)
          }
          if (event.type === 'workbench_plugin_context') {
            set((state) => ({
              pluginContexts: { ...state.pluginContexts, [sessionId]: { replyId: initial.id, items: event.items } },
            }))
            continue
          }
          if (event.type === 'workbench_plugin_annotations') {
            annotations = event.items
            continue
          }
          if (event.type === 'message_stop') {
            const notes = [...(annotations ?? []), ...(compactNote ? [compactNote] : [])]
            if (notes.length) {
              reply = { ...reply, pluginAnnotations: notes }
            }
          }
          receivedContent ||= event.type === 'content_block_start'
          if (
            event.type === 'message_delta' &&
            (event.delta.stop_reason === 'end_turn' || event.delta.stop_reason === 'max_tokens') &&
            event.delta.title?.trim() &&
            titleRequests.has(controller) &&
            !controller.signal.aborted &&
            !get().importingHistory
          ) {
            const title = event.delta.title.trim()
            updateSession(sessionId, (session) => (session.title ? session : { ...session, title }))
            titleRequests.delete(controller)
          }
          const next = applyEvent(reply, event, Date.now(), blockIndexes)
          if (next !== reply) {
            reply = next
            // 页面隐藏后动画帧可能暂停，定时保存仍会直接合并最新内容。
            frame ||= requestAnimationFrame(flush)
            if (timer === undefined && reply.blocks.length > 0 && !reply.stopReason) {
              timer = setTimeout(checkpoint, CHECKPOINT_MS)
            }
          }
        }
        reply = settleReply(reply, 'done', Date.now())
        break
      } catch (error) {
        if (controller.signal.aborted) {
          reply = settleReply(reply, 'stopped', Date.now())
          break
        }
        if (preparing) {
          reply = settleReply(reply, 'error', Date.now(), {
            kind: 'upload',
            message: '',
            localMessage: describeUploadError(error),
            retryable: isRetryableApiError(error),
          })
          break
        }
        // 附件失效：重新补传后重发。收到过内容块（含丢弃的客户端工具）后不自动重发。
        if (
          attempt < FILE_RETRY_LIMIT &&
          !receivedContent &&
          reuploadInvalidatedFiles(sessionId, request, error)
        ) {
          await waitForRetry(attempt, controller.signal)
          if (controller.signal.aborted) {
            reply = settleReply(reply, 'stopped', Date.now())
            break
          }
          continue
        }
        if (error instanceof ApiError && error.kind === 'interrupted' && reply.stopReason) {
          // 已收到 message_delta 的结束原因，只是缺了结尾的 message_stop
          reply = settleReply(reply, 'done', Date.now())
        } else if (error instanceof ApiError) {
          reply = settleReply(reply, 'error', Date.now(), {
            kind: error.kind,
            message: error.message,
            status: error.status,
            localMessage: error.localMessage,
          })
        } else {
          reply = settleReply(reply, 'error', Date.now(), {
            kind: 'protocol',
            message: error instanceof Error ? error.message : String(error),
          })
        }
        break
      }
    }
  } finally {
    const wantedTitle = titleRequests.delete(controller)
    streamFlushes.delete(sessionId)
    clearTimeout(timer)
    cancelAnimationFrame(frame)
    updateReply(sessionId, { ...reply, checkpointAt: undefined })
    // 模型服务没给标题（只有个别服务会给）时，用第一句提问的开头兜底；用户之后可以改名。
    if (wantedTitle && !get().importingHistory) {
      const fallback = fallbackTitle(getSession(sessionId))
      if (fallback) {
        updateSession(sessionId, (session) =>
          session.title ? session : { ...session, title: fallback }
        )
      }
    }
    set((state) => ({
      streaming: Object.fromEntries(
        Object.entries(state.streaming).filter(([id]) => id !== sessionId)
      ),
    }))
    persist(sessionId)
    settlePendingNote(sessionId, reply.status)
  }
}

// ---------- 上下文压缩（设计 out/inkfall-frontend/2026-12-18-上下文压缩-design.md）----------

const COMPACT_FAILED_NOTE: PluginHookText = {
  pluginId: 'inkfall.compact.failed',
  pluginName: bilingual('工作台 · 上下文压缩', 'Inkfall · context compaction'),
  hookId: 'beforeSend',
  text: bilingual('压缩没成功，这次发送的是完整对话。', 'Compaction failed, so the full chat was sent.'),
}

const contextLengthNow = () => useWorkbench.getState().profile?.capabilities.contextLength ?? 0

const setCompacting = (sessionId: string, on: boolean) =>
  set((state) => ({
    compacting: on
      ? { ...state.compacting, [sessionId]: true }
      : Object.fromEntries(Object.entries(state.compacting).filter(([id]) => id !== sessionId)),
  }))

/** 发一次总结请求：不带工具、记忆和固定任务，也不带会话编号（避免清掉本会话的自动批准） */
const summarizeOnce = async (content: string, signal: AbortSignal): Promise<{ text: string; model: string | null }> => {
  let text = ''
  let model: string | null = null
  const events = streamMessage(
    useSettings.getState().apiKey ?? '',
    { messages: [{ role: 'user', content }], thinking: { type: 'disabled' }, x_workbench: { compact: true } },
    signal,
    createId()
  )
  for await (const event of events) {
    signal.throwIfAborted()
    if (event.type === 'message_start') {
      model = event.message.model ?? null
    } else if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
      text += event.delta.text
    }
  }
  if (!text.trim()) {
    throw new Error('压缩没有得到总结')
  }
  return { text: text.trim(), model }
}

/** 按计划生成总结（长文字稿分段滚动），写到保留下来的第一条提问上 */
const applyCompaction = async (
  sessionId: string,
  plan: CompactionPlan,
  contextLength: number,
  auto: boolean,
  signal: AbortSignal
) => {
  setCompacting(sessionId, true)
  try {
    // 滚动总结只传模型写的理解部分；原话和操作清单由 buildContextSummary 原样累加
    let summary = plan.previous?.text ?? null
    let model: string | null = null
    for (const part of splitTranscript(roundsToTranscript(plan.rounds), chunkChars(contextLength))) {
      const result = await summarizeOnce(summaryRequest(summary, part), signal)
      summary = result.text
      model = result.model
    }
    signal.throwIfAborted()
    if (summary === null) {
      throw new Error('压缩没有得到总结')
    }
    const contextSummary = buildContextSummary(plan, summary, model, auto, Date.now())
    updateSession(sessionId, (session) => ({
      ...session,
      messages: session.messages.map((message) =>
        message.id === plan.anchorId && message.role === 'user' ? { ...message, contextSummary } : message
      ),
    }))
    persist(sessionId)
  } finally {
    setCompacting(sessionId, false)
  }
}

/** 历史超过这么多才在发送前核对实际上下文长度（Ollama 最小的默认值是 4096） */
const PREPARE_TOKENS = 2500

/** 发送前：占用超过阈值就先压缩。停止会照常抛出；其它失败退回发送完整对话。 */
const autoCompact = async (
  sessionId: string,
  request: Request,
  signal: AbortSignal
): Promise<'none' | 'done' | 'failed'> => {
  const session = getSession(sessionId)
  if (!session || !useSettings.getState().autoCompact) {
    return 'none'
  }
  // 本机 Ollama 重启或闲置后，要等模型加载好才知道能装多少；对话短就不必等
  if (estimateTokens(toRequestMessages(request.history, request.question)) > PREPARE_TOKENS) {
    await prepareProfile(signal)
    signal.throwIfAborted()
  }
  const contextLength = contextLengthNow()
  const plan = planCompaction(request.history, request.question, {
    contextLength, force: false,
    measuredTokens: measuredContext(session, useWorkbench.getState().profile?.serviceContext),
  })
  if (!plan) {
    return 'none'
  }
  try {
    await applyCompaction(sessionId, plan, contextLength, true, signal)
    return 'done'
  } catch (error) {
    signal.throwIfAborted()
    // eslint-disable-next-line no-console
    console.warn('上下文压缩失败，改为发送完整对话', error)
    return 'failed'
  }
}

/** 手动压缩当前分支：只保留最近 2 轮。正在生成时不做。成功返回 true。 */
export const compactSession = async (sessionId: string): Promise<boolean> => {
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return false
  }
  const path = getVisibleMessages(session)
  const question: UserMessage = { id: '', role: 'user', content: '', files: [], createdAt: 0 }
  const contextLength = contextLengthNow()
  const plan = planCompaction(path, question, { contextLength, measuredTokens: null, force: true })
  if (!plan) {
    return false
  }
  const controller = new AbortController()
  set((state) => ({ streaming: { ...state.streaming, [sessionId]: controller } }))
  try {
    await applyCompaction(sessionId, plan, contextLength, false, controller.signal)
    return true
  } catch (error) {
    if (!controller.signal.aborted) {
      // eslint-disable-next-line no-console
      console.warn('手动压缩失败', error)
    }
    return false
  } finally {
    set((state) => ({
      streaming: Object.fromEntries(Object.entries(state.streaming).filter(([id]) => id !== sessionId)),
    }))
  }
}

/** 撤销一次压缩：去掉总结，下次发送恢复完整历史 */
export const undoCompaction = (sessionId: string, messageId: string) => {
  updateSession(sessionId, (session) => ({
    ...session,
    messages: session.messages.map((message) => {
      if (message.id !== messageId || message.role !== 'user' || !message.contextSummary) {
        return message
      }
      const rest = { ...message }
      delete rest.contextSummary
      return rest
    }),
  }))
  persist(sessionId)
}
