import clsx from 'clsx'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  IconPaperclipOutline16,
  IconSendOutline16,
  IconStopFill16,
  IconThinkOutline14,
} from '../base/icons.js'
import { setThinking, useSettings } from '../../services/settings.js'
import { canUseLocalTask, localTaskWaiting, useToolsInfo } from '../../services/tools.js'
import { NavIconIncognito } from '../base/navIcons.js'
import { TaskBar } from './TaskBar.js'
import { ToolNoticeBar } from './ToolNoticeBar.js'
import { ReleaseBar } from './ReleaseBar.js'
import { useWorkbench } from '../../services/workbench.js'
import { fetchMcpServers, useMcpServers } from '../../services/mcp.js'
import { fetchPlugins } from '../../services/plugins.js'
import { useIsMobile } from '../../app/viewport.js'
import { sendDuringReply, sendMessage, stopReply, useChatStore } from '../../services/chat/store.js'
import { PendingNoteBar } from './PendingNoteBar.js'
import {
  addDraftFiles,
  EMPTY_DRAFT,
  getDraft,
  onPanelDraft,
  prepareDraftMessage,
  removeDraftAttachment,
  retryDraftAttachment,
  setDraftText,
  useDrafts,
} from '../../services/chat/drafts.js'
import { Button } from '../base/Button.js'
import { IconButton } from '../base/IconButton.js'
import { Tooltip } from '../base/Tooltip.js'
import { ensureApiKey } from '../settings/settingsDialogState.js'
import { ToolsChip } from './ToolsChip.js'
import { SessionChip } from './SessionChip.js'
import { ModelPicker } from './ModelPicker.js'
import { DragMask, useFileDrop } from './DragMask.js'
import { showToast } from '../base/toastState.js'
import { ACCEPT, useUploads, validateFiles } from '../../services/attachments.js'
import { convertFiles } from '../../services/fileConvert.js'
import { DraftAttachments } from './DraftAttachments.js'
import { useTranslate } from '../../i18n/index.js'
import { McpResourcePicker } from './McpResourcePicker.js'
import { useMcpPromptMenu } from './McpPromptMenu.js'
import { firstSlashToken } from './mcpInput.js'
import mcpStyles from './McpInput.module.css'
import styles from './ChatInput.module.css'

/** 输入框：自适应高度的文本框 + 文件 + 深度思考与智能搜索开关 + 语音输入 + 发送 / 停止 */
export const ChatInput = memo(function ChatInput({ sessionId }: { sessionId: string | null }) {
  // 切换目标时释放录音、转写和 DOM 状态；文字与附件由草稿服务保留。
  return <Input key={sessionId === null ? 'new' : `session:${sessionId}`} sessionId={sessionId} />
})

const Input = ({ sessionId }: { sessionId: string | null }) => {
  const t = useTranslate()
  const draft = useDrafts((state) => state.drafts.get(sessionId) ?? EMPTY_DRAFT)
  const { text, attachments, pluginPanelSource } = draft
  const setText = (value: string) => setDraftText(sessionId, value)
  const draftReady = useUploads((state) => prepareDraftMessage(draft, state.tasks) !== null)
  const streaming = useChatStore(
    (state) => sessionId !== null && Object.hasOwn(state.streaming, sessionId)
  )
  const thinking = useSettings((state) => state.thinking)
  const readOnly = useSettings((state) => state.readOnlySessions.has(sessionId))
  const showTaskBar = useToolsInfo(canUseLocalTask)
  const taskWaiting = useToolsInfo(localTaskWaiting)
  const canExecRemote = useToolsInfo((state) => state.info?.route === 'remote' && state.info.settings.execOnRemote)
  const execRemote = useSettings((state) => !state.execRemoteDisabledSessions.has(sessionId))
  const importingHistory = useChatStore((state) => state.importingHistory)
  const isMobile = useIsMobile()
  const canSearch = useWorkbench((state) => state.profile?.capabilities.search ?? false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const togglesRef = useRef<HTMLDivElement>(null)
  const mcpServers = useMcpServers((state) => state.servers)
  const enabledServers = useMemo(() => mcpServers.filter(({ enabled }) => enabled), [mcpServers])
  const [resourcePickerOpen, setResourcePickerOpen] = useState(false)
  const showResourcePicker = resourcePickerOpen && !importingHistory && enabledServers.length > 0

  useEffect(() => {
    const refresh = () => {
      void fetchMcpServers().catch(() => {})
      void fetchPlugins().catch(() => {})
    }
    refresh()
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [])

  useEffect(() => {
    if (!showResourcePicker) {
      setResourcePickerOpen(false)
    }
  }, [showResourcePicker])

  useLayoutEffect(() => {
    const toggles = togglesRef.current
    if (!toggles) {
      return
    }

    const updateLabels = () => {
      toggles.classList.remove(styles.collapsedToggles)
      toggles.classList.toggle(styles.collapsedToggles, toggles.scrollWidth > toggles.clientWidth)
    }

    updateLabels()
    const observer = new ResizeObserver(updateLabels)
    observer.observe(toggles)
    return () => observer.disconnect()
  }, [t])

  const acceptFiles = async (files: File[]) => {
    if (files.length === 0 || useChatStore.getState().importingHistory || !ensureApiKey()) {
      return
    }
    // 先按原件校验格式、大小、数量，再转换（Word / Excel / PPT / EPUB 取文字，SVG 当文本，BMP 等转 PNG）
    const invalid = validateFiles(files, getDraft(sessionId).attachments.length)
    if (invalid) {
      showToast(invalid)
      return
    }
    const converted = await convertFiles(files)
    if (converted.error) {
      showToast(converted.error)
      return
    }
    const error = addDraftFiles(sessionId, converted.files, useSettings.getState().apiKey ?? '')
    if (error) {
      showToast(error)
    }
  }
  const retryFile = useCallback(
    (id: string) => {
      if (!useChatStore.getState().importingHistory && ensureApiKey()) {
        retryDraftAttachment(sessionId, id, useSettings.getState().apiKey ?? '')
      }
    },
    [sessionId]
  )
  const removeFile = useCallback(
    (id: string) => {
      if (!useChatStore.getState().importingHistory) {
        removeDraftAttachment(sessionId, id)
      }
    },
    [sessionId]
  )
  const dragging = useFileDrop((files) => { void acceptFiles(files) })

  const insertDraftText = useCallback((value: string, token?: string, pluginName?: string) => {
    const textarea = textareaRef.current
    if (
      !textarea || textarea.disabled || useChatStore.getState().importingHistory ||
      (token && firstSlashToken(textarea.value) !== token)
    ) {
      return false
    }
    const start = token ? 0 : textarea.selectionStart
    const end = token ? token.length : textarea.selectionEnd
    const insertion = value.replace(/\r\n?/g, '\n')
    const next = textarea.value.slice(0, start) + insertion + textarea.value.slice(end)
    textarea.focus({ preventScroll: true })
    textarea.setSelectionRange(start, end)
    // 让浏览器把插入记入原有的撤销历史；不支持编辑命令时仍更新受控草稿。
    document.execCommand?.('insertText', false, insertion)
    if (textarea.value !== next) {
      textarea.setRangeText(insertion, start, end, 'end')
    }
    textarea.setSelectionRange(start + insertion.length, start + insertion.length)
    if (pluginName || getDraft(sessionId).text !== textarea.value) {
      setDraftText(sessionId, textarea.value, pluginName)
    }
    return true
  }, [sessionId])

  const insertMcpText = (value: string, truncated: boolean, token?: string) => {
    if (insertDraftText(value, token) && truncated) {
      showToast({ key: 'mcpContentTruncated' })
    }
  }

  useLayoutEffect(() => onPanelDraft((value, pluginName) => {
    if (useChatStore.getState().activeId === sessionId) {
      insertDraftText(value, undefined, pluginName)
    }
  }), [insertDraftText, sessionId])

  const promptMenu = useMcpPromptMenu({
    servers: enabledServers,
    text,
    disabled: importingHistory || showResourcePicker,
    textareaRef,
    onExpand: (token, value, truncated) => insertMcpText(value, truncated, token),
  })

  // 排队、上传中或上传失败的附件都留在输入框，全部上传成功后才能发送
  const canSend = !importingHistory && !streaming && draftReady
  // 回答进行中也能发：只发文字，交给「待送达」（能插就插，否则排队到这一轮结束）
  const compacting = useChatStore((state) => sessionId !== null && Boolean(state.compacting[sessionId]))
  const canNote = streaming && !compacting && text.trim() !== '' && attachments.length === 0

  const send = () => {
    if (streaming && sessionId !== null) {
      if (compacting) {
        return
      }
      if (getDraft(sessionId).attachments.length > 0) {
        showToast({ key: 'pendingNoteNoFiles' })
        return
      }
      void sendDuringReply(sessionId)
      textareaRef.current?.focus()
      return
    }
    if (
      useChatStore.getState().importingHistory ||
      !prepareDraftMessage(getDraft(sessionId), useUploads.getState().tasks)
    ) {
      return
    }
    // 文本与上传完成态由提交动作读取最新快照，不使用上一次渲染的草稿。
    if (!ensureApiKey() || !sendMessage(sessionId)) {
      return
    }
    if (isMobile) {
      textareaRef.current?.blur()
    } else {
      textareaRef.current?.focus()
    }
  }

  const input = (
    <div
      className={clsx(styles.wrapper, sessionId === null ? styles.home : styles.session)}
      data-glass-surface="strong"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          textareaRef.current?.focus({ preventScroll: true })
        }
      }}
    >
      {readOnly ? (
        <div className={styles.incognitoBar} role="note">
          <NavIconIncognito />
          <span>{t('incognitoBanner')}</span>
        </div>
      ) : null}
      {!importingHistory &&
        <TaskBar key={sessionId ?? ''} available={showTaskBar} waiting={taskWaiting} sessionId={sessionId} streaming={streaming} draftText={text}
          onStop={() => { if (sessionId !== null) { stopReply(sessionId) } }} />}
      {sessionId !== null && !readOnly && !importingHistory ? <ReleaseBar sessionId={sessionId} streaming={streaming} /> : null}
      {sessionId !== null && streaming ? <ToolNoticeBar sessionId={sessionId} /> : null}
      {sessionId !== null ? <PendingNoteBar sessionId={sessionId} /> : null}
      <DraftAttachments items={attachments} onRetry={retryFile} onRemove={removeFile} />
      {pluginPanelSource ? (
        <div className={styles.pluginPanelSource} role="status" dir="auto">
          {t('pluginPanelDraftSource', { name: pluginPanelSource })}
        </div>
      ) : null}
      <div className={styles.textareaWrapper}>
        <textarea
          ref={textareaRef}
          className={styles.textarea}
          placeholder={t('chatInputPlaceholderChat')}
          rows={2}
          // 移动端不自动聚焦，避免一打开就弹出键盘
          autoFocus={!isMobile}
          disabled={importingHistory}
          value={text}
          aria-autocomplete={promptMenu.listId ? 'list' : undefined}
          aria-controls={promptMenu.listId}
          aria-activedescendant={promptMenu.activeId}
          onChange={(event) => {
            setText(event.currentTarget.value)
            promptMenu.track(event.currentTarget)
          }}
          onFocus={(event) => promptMenu.onFocus(event.currentTarget)}
          onBlur={(event) => promptMenu.onBlur(event.relatedTarget)}
          onSelect={(event) => promptMenu.track(event.currentTarget)}
          onMouseDown={(event) => {
            // 首次点击时手动聚焦，避免 Safari 把整个页面滚到输入框位置。
            if (isMobile && event.button === 0 && document.activeElement !== event.currentTarget) {
              event.preventDefault()
              event.currentTarget.focus({ preventScroll: true })
            }
          }}
          onKeyDown={(event) => {
            promptMenu.onKeyDown(event)
            if (
              !event.defaultPrevented && event.key === 'Enter' &&
              !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229 && !event.repeat
            ) {
              event.preventDefault()
              send()
            }
          }}
          onPaste={(event) => {
            const files = Array.from(event.clipboardData.files)
            if (files.length > 0) {
              event.preventDefault()
              void acceptFiles(files)
            }
          }}
        />
        <div className={styles.mirror} aria-hidden>
          {`${text}\n`}
        </div>
      </div>
      <div className={clsx(styles.functionRow, enabledServers.length > 0 && mcpStyles.toolbar)}>
        {/* 只放最常用的：模型选择 / 思考 / 工具抽屉，tooltip 在按钮上方 */}
        <div ref={togglesRef} className={styles.toggles}>
          <ModelPicker />
          <Tooltip content={t('deactivatedThinkTooltip')}>
            <button
              type="button"
              className={clsx(styles.toggle, thinking && styles.selected)}
              aria-label={t('thinkingSwitch')}
              aria-pressed={thinking}
              onClick={() => setThinking(!thinking)}
            >
              <IconThinkOutline14 />
              <span className={styles.toggleLabel}>{t('thinkingSwitch')}</span>
            </button>
          </Tooltip>
          <SessionChip
            sessionId={sessionId}
            incognito={readOnly}
            canSearch={canSearch}
            canExecRemote={canExecRemote}
            execRemote={execRemote}
            disabled={importingHistory}
          />
          <ToolsChip
            incognito={readOnly}
            canExecRemote={canExecRemote}
            execRemote={execRemote}
            disabled={importingHistory}
          />
        </div>
        <div className={styles.right}>
          {enabledServers.length ? (
            <Button
              variant="outlined"
              size="s"
              disabled={importingHistory}
              aria-haspopup="dialog"
              onClick={() => setResourcePickerOpen(true)}
            >
              {t('mcpResources')}
            </Button>
          ) : null}
          <IconButton
            size="m"
            tone="primary"
            icon={<IconPaperclipOutline16 />}
            tooltip={t('uploadFile')}
            disabled={importingHistory}
            onClick={() => ensureApiKey() && fileInputRef.current?.click()}
          />
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            accept={ACCEPT}
            onChange={(event) => {
              void acceptFiles(Array.from(event.target.files ?? []))
              event.target.value = ''
            }}
          />
          {streaming && sessionId ? (
            <>
              {canNote || attachments.length > 0 ? (
                <button
                  type="button"
                  className={clsx(styles.sendButton, !canNote && styles.disabled)}
                  aria-label={t(canNote ? 'pendingNoteSend' : 'pendingNoteNoFiles')}
                  title={t(canNote ? 'pendingNoteSend' : 'pendingNoteNoFiles')}
                  aria-disabled={!canNote}
                  onClick={send}
                >
                  <IconSendOutline16 />
                </button>
              ) : null}
              <button
                type="button"
                className={styles.sendButton}
                aria-label={t('chatInputStopButtonTooltip')}
                onClick={() => stopReply(sessionId)}
              >
                <IconStopFill16 />
              </button>
            </>
          ) : (
            <button
              type="button"
              className={clsx(styles.sendButton, !canSend && styles.disabled)}
              aria-label={t('send')}
              aria-disabled={!canSend}
              onClick={send}
            >
              <IconSendOutline16 />
            </button>
          )}
        </div>
      </div>
      {dragging ? <DragMask /> : null}
    </div>
  )
  return (
    <div className={mcpStyles.anchor}>
      {promptMenu.panel}
      {input}
      {showResourcePicker ? (
        <McpResourcePicker
          servers={enabledServers}
          onClose={() => setResourcePickerOpen(false)}
          onInsert={(value, truncated) => {
            setResourcePickerOpen(false)
            requestAnimationFrame(() => insertMcpText(value, truncated))
          }}
        />
      ) : null}
    </div>
  )
}
