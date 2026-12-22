import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useIsMobile } from '../../app/viewport.js'
import {
  buildMessageVersions,
  getVisibleMessages,
  type MessageVersions,
} from '../../services/chat/branches.js'
import { useTranslate } from '../../i18n/index.js'
import { findMessages, moveResult, searchTerms } from '../../services/chat/find.js'
import { revealSearchVersion, selectMessageVersion, useChatStore } from '../../services/chat/store.js'
import type { Session } from '../../services/chat/types.js'
import { closeSearchPanel } from '../search/searchPanelState.js'
import { AssistantMessage } from './AssistantMessage.js'
import { CompactionDivider } from './CompactionDivider.js'
import { ScrollToBottomContext } from './scrollContext.js'
import { UserMessage } from './UserMessage.js'
import type { Message } from '../../services/chat/types.js'

/**
 * 会话共用可重试的附件上传失败入口，覆盖当前提问与历史消息中的附件。
 * 点击后按失败的回答重新补传附件并请求。
 */
const getUploadRetryId = (messages: Message[], streaming: boolean) => {
  const last = messages.at(-1)
  return !streaming &&
    last?.role === 'assistant' &&
    last.status === 'error' &&
    last.error?.kind === 'upload' &&
    last.error.retryable
    ? last.id
    : null
}
import styles from './MessageList.module.css'

/**
 * 滚动跟随方式：
 * - bottom：打开会话时停在最底下，内容增高继续贴底；
 * - anchor：发出新消息后把这条提问顶到视口上方并停住，回答往下长，不追着滚；
 * - free：用户自己动过滚轮、触屏、滚动条或翻页键，之后一律不再自动滚，直到下一次发消息。
 */
type FollowMode = 'bottom' | 'anchor' | 'free'
/** 提问顶到上方时留出的空隙 */
const ANCHOR_GAP = 12
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '])
/** 滚轮、按键之后这么久内对话位置变了，算用户滚的（平滑滚动会持续一会儿） */
const USER_SCROLL_WINDOW_MS = 800
const EMPTY_VERSIONS: MessageVersions = { ids: [], index: -1 }

/** 只在当前命中的一条消息内定位可见正文，不碰 Markdown 结构与复制内容。 */
const locateText = (message: HTMLElement, query: string) => {
  const body = message.querySelector('[data-chat-text], .ds-assistant-message-main-content')
  if (!body) {
    return null
  }
  const terms = searchTerms(query).map((term) => term.toLowerCase())
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
  let node: Node | null
  while ((node = walker.nextNode())) {
    const raw = node.textContent ?? ''
    const text = raw.toLowerCase()
    for (const term of terms) {
      const at = text.indexOf(term)
      if (at < 0 || at + term.length > raw.length) {
        continue
      }
      const range = document.createRange()
      range.setStart(node, at)
      range.setEnd(node, at + term.length)
      if (range.getClientRects().length) {
        return range
      }
    }
  }
  return null
}

export const MessageList = ({
  session,
  streaming,
  footer,
}: {
  session: Session
  streaming: boolean
  footer: React.ReactNode
}) => {
  const isMobile = useIsMobile()
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const spacerRef = useRef<HTMLDivElement>(null)
  const modeRef = useRef<FollowMode>('bottom')
  const anchorIdRef = useRef<string | null>(null)
  const followedRef = useRef<{ sessionId: string; lastId: string | undefined } | null>(null)
  const scrollTopRef = useRef(0)
  const restoreScrollRef = useRef<{ messageId: string; top: number } | null>(null)
  const messages = getVisibleMessages(session)
  const t = useTranslate()
  const target = useChatStore((state) => state.searchTarget?.sessionId === session.id ? state.searchTarget : null)
  const hits = useMemo(() => target ? findMessages(session, target.query) : [], [session, target])
  const preferred = hits.findIndex((item) => target?.messageId ? item.id === target.messageId : item.visible)
  const hitIndex = Math.max(0, preferred)
  const hit = hits[hitIndex]
  const move = (delta: 1 | -1) => {
    if (!target || !hits.length) {
      return
    }
    const item = hits[moveResult(hitIndex, hits.length, delta)]
    useChatStore.setState({ searchTarget: { ...target, messageId: item.id } })
  }
  const dismiss = () => useChatStore.setState({ searchTarget: null })
  const pluginContext = useChatStore((state) => state.pluginContexts[session.id])
  const [previousVersions, setPreviousVersions] = useState(() =>
    buildMessageVersions(session, new Map())
  )
  const versions = useMemo(
    () => buildMessageVersions(session, previousVersions),
    [session, previousVersions]
  )
  if (versions !== previousVersions) {
    setPreviousVersions(versions)
  }
  const lastMessageId = messages.at(-1)?.id
  const setSpacer = (height: number) => {
    const spacer = spacerRef.current
    if (spacer && spacer.offsetHeight !== height) {
      spacer.style.height = height ? `${height}px` : ''
    }
  }

  /** 按当前跟随方式摆放：贴底、把提问钉在上方，或什么都不动。 */
  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current
    if (!el) {
      return
    }
    const mode = modeRef.current
    const anchorId = anchorIdRef.current
    const node = anchorId
      ? el.querySelector<HTMLElement>(`[data-chat-message="${CSS.escape(anchorId)}"]`)
      : null
    if (node) {
      // 回答还短时在末尾垫空白，让提问能顶到上方；回答变长后空白随之缩掉。
      const anchorTop = Math.max(
        0,
        el.scrollTop + node.getBoundingClientRect().top - el.getBoundingClientRect().top - ANCHOR_GAP
      )
      const spacer = spacerRef.current?.offsetHeight ?? 0
      setSpacer(Math.max(0, Math.ceil(anchorTop + el.clientHeight - (el.scrollHeight - spacer))))
      if (mode === 'anchor') {
        el.scrollTop = anchorTop
      }
    }
    if (mode === 'bottom') {
      el.scrollTop = el.scrollHeight
    }
    scrollTopRef.current = el.scrollTop
  }, [])

  // 内容、键盘和输入框高度变化时，继续遵循当前跟随状态。
  useLayoutEffect(() => {
    const content = contentRef.current
    const scroll = scrollRef.current
    if (!content || !scroll) {
      return
    }
    const observer = new ResizeObserver(scrollToBottom)
    observer.observe(content)
    observer.observe(scroll)
    return () => observer.disconnect()
  }, [isMobile, scrollToBottom])

  // 切换版本后将选择器留在原位置，避免回答长短变化导致操作区跳出视口。
  useLayoutEffect(() => {
    const anchor = restoreScrollRef.current
    const scroll = scrollRef.current
    if (anchor && scroll) {
      const switcher = scroll.querySelector<HTMLElement>(
        `[data-message-version="${CSS.escape(anchor.messageId)}"]`
      )
      if (switcher) {
        scroll.scrollTop += switcher.getBoundingClientRect().top - anchor.top
      }
      restoreScrollRef.current = null
      followedRef.current = { sessionId: session.id, lastId: lastMessageId }
      return
    }
    const previous = followedRef.current
    followedRef.current = { sessionId: session.id, lastId: lastMessageId }
    const lastUser = messages.findLast((message) => message.role === 'user')
    const sent = previous?.sessionId === session.id && !!previous.lastId
    if (lastMessageId && lastUser && (sent || streaming)) {
      // 新发了问题或重新生成（新对话的第一问也算）：提问顶到上方，回答在下面长。
      modeRef.current = 'anchor'
      anchorIdRef.current = lastUser.id
    } else {
      // 打开或切换会话：停在最底下。
      modeRef.current = 'bottom'
      anchorIdRef.current = null
      setSpacer(0)
    }
    scrollToBottom()
    // 只在换会话、来新消息时定位；回答过程中 messages 和 streaming 一直在变，不能跟着重跑
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [session.id, lastMessageId, scrollToBottom])

  useLayoutEffect(() => {
    const scroll = scrollRef.current
    if (!target || !scroll || !hit?.visible) {
      return
    }
    const element = scroll.querySelector<HTMLElement>(`[data-chat-message="${CSS.escape(hit.id)}"]`)
    if (!element) {
      return
    }
    modeRef.current = 'free'
    element.dataset.located = ''
    const range = locateText(element, target.query)
    const top = (range ?? element).getBoundingClientRect().top
    scroll.scrollTop += top - scroll.getBoundingClientRect().top - Math.min(70, scroll.clientHeight / 5)
    scrollTopRef.current = scroll.scrollTop
    if (range && typeof Highlight !== 'undefined' && CSS.highlights) {
      CSS.highlights.set('inkfall-match', new Highlight(range))
    }
    return () => {
      delete element.dataset.located
      CSS.highlights?.delete('inkfall-match')
    }
  }, [target, hit?.id, hit?.visible, isMobile])

  useEffect(closeSearchPanel, [session.id, lastMessageId])

  const selectVersion = useCallback(
    (messageId: string, anchorTop: number) => {
      if (streaming) {
        return
      }
      restoreScrollRef.current = { messageId, top: anchorTop }
      modeRef.current = 'free'
      closeSearchPanel()
      selectMessageVersion(session.id, messageId)
    },
    [session.id, streaming]
  )

  // 跨移动端断点时切换滚动层，并保持输入框及当前阅读位置。
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) {
      return
    }
    if (modeRef.current === 'free') {
      el.scrollTop = scrollTopRef.current
    } else {
      scrollToBottom()
    }
    // 用户亲手滚动时立刻交出控制权。不看事件落在哪（输入框、确认卡片上滚轮也会带动对话），
    // 而看对话本身的位置：刚有过滚轮、触摸、按键或按住鼠标，位置又不是我们自己设的，就是用户滚的。
    // 确认卡片列表自己内部滚动时对话不动，不会误判。
    let inputAt = 0
    let pressing = false
    const touched = () => {
      inputAt = Date.now()
    }
    const onKey = (event: KeyboardEvent) => {
      if (SCROLL_KEYS.has(event.key)) {
        touched()
      }
    }
    const onDown = () => {
      pressing = true
      touched()
    }
    const onUp = () => {
      pressing = false
    }
    const onScroll = () => {
      const byUser = pressing || Date.now() - inputAt < USER_SCROLL_WINDOW_MS
      if (byUser && Math.abs(el.scrollTop - scrollTopRef.current) > 1) {
        modeRef.current = 'free'
      }
      scrollTopRef.current = el.scrollTop
    }
    const events: [string, EventListener][] = [
      ['wheel', touched], ['touchmove', touched], ['keydown', onKey as EventListener],
      ['pointerdown', onDown], ['pointerup', onUp], ['pointercancel', onUp],
    ]
    el.addEventListener('scroll', onScroll, { passive: true })
    for (const [name, handler] of events) {
      window.addEventListener(name, handler, { capture: true, passive: true })
    }
    return () => {
      el.removeEventListener('scroll', onScroll)
      for (const [name, handler] of events) {
        window.removeEventListener(name, handler, { capture: true })
      }
    }
  }, [isMobile, scrollToBottom])

  const lastIndex = messages.length - 1
  const uploadRetryId = getUploadRetryId(messages, streaming)
  return (
    <ScrollToBottomContext.Provider value={scrollToBottom}>
      {target && hit && (
        <div className={styles.find} role="group" aria-label={t('findInChat')}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              dismiss()
            }
          }}
        >
          <span className={styles.query} title={target.query} dir="auto">{target.query}</span>
          <span role="status">{t('findPosition', { index: hitIndex + 1, count: hits.length })}</span>
          {!hit.visible && (
            <button type="button" disabled={streaming}
              onClick={() => revealSearchVersion(session.id, hit.id)}>
              {t(streaming ? 'findBusy' : 'findReveal')}
            </button>
          )}
          {hits.length > 1 && (
            <>
              <button type="button" aria-label={t('findPrevious')} title={t('findPrevious')}
                onClick={() => move(-1)}>↑</button>
              <button type="button" aria-label={t('findNext')} title={t('findNext')}
                onClick={() => move(1)}>↓</button>
            </>
          )}
          <button type="button" aria-label={t('close')} title={t('close')} onClick={dismiss}>×</button>
        </div>
      )}
      <div ref={isMobile ? undefined : scrollRef} className={styles.container}>
        <div ref={isMobile ? scrollRef : undefined} className={styles.scroll}>
          <div ref={contentRef} className={styles.column}>
            {messages.map((message, index) =>
              message.role === 'user' ? (
                <Fragment key={message.id}>
                {message.contextSummary ? (
                  <CompactionDivider
                    sessionId={session.id}
                    messageId={message.id}
                    summary={message.contextSummary}
                    busy={streaming}
                  />
                ) : null}
                <UserMessage
                  sessionId={session.id}
                  message={message}
                  pluginContext={pluginContext?.replyId === messages[index + 1]?.id ? pluginContext?.items : undefined}
                  retryUploadId={uploadRetryId}
                  isFirst={index === 0}
                  isLast={index === lastIndex || index === lastIndex - 1}
                  busy={streaming}
                  versions={versions.get(message.id) ?? EMPTY_VERSIONS}
                  onSelectVersion={selectVersion}
                />
                </Fragment>
              ) : (
                <AssistantMessage
                  key={message.id}
                  sessionId={session.id}
                  message={message}
                  isLast={index === lastIndex}
                  streaming={streaming && index === lastIndex}
                  busy={streaming}
                  versions={versions.get(message.id) ?? EMPTY_VERSIONS}
                  onSelectVersion={selectVersion}
                />
              )
            )}
            <div ref={spacerRef} aria-hidden="true" />
          </div>
        </div>
        {footer}
      </div>
    </ScrollToBottomContext.Provider>
  )
}
