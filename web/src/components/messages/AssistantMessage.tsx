import { useTranslate } from '../../i18n/index.js'
import clsx from 'clsx'
import { memo } from 'react'
import { IconRefreshOutline16, IconWarningOutline16 } from '../base/icons.js'
import { describeReply } from '../../services/chat/describe.js'
import { canContinueReply } from '../../services/chat/reply.js'
import { getDraft, setDraftText, useDrafts } from '../../services/chat/drafts.js'
import { continueReply, regenerateReply, sendMessage } from '../../services/chat/store.js'
import type { AssistantMessage as AssistantMessageType } from '../../services/chat/types.js'
import { openSettings } from '../settings/settingsDialogState.js'
import { useSettings } from '../../services/settings.js'
import { IconButton } from '../base/IconButton.js'
import { Button } from '../base/Button.js'
import { Markdown } from '../markdown/Markdown.js'
import { SiteThumbnails } from '../search/SiteLogo.js'
import { toggleSearchPanel, useSearchPanel } from '../search/searchPanelState.js'
import { CopyButton } from './CopyButton.js'
import { ErrorDetail } from '../base/ErrorDetail.js'
import { UserNoteBubble } from './UserNoteBubble.js'
import { TopUpLink } from './TopUpLink.js'
import { ReplyArea } from './ReplyArea.js'
import { TaskProposalCard } from './TaskProposalCard.js'
import { taskProposals, unconfirmedOps } from '../../services/chat/view.js'
import { UndoFileChanges } from './UndoFileChanges.js'
import { useReplyView } from './useReplyView.js'
import {
  BranchSwitcher,
  type MessageVersions,
  type SelectMessageVersion,
} from './BranchSwitcher.js'
import styles from './AssistantMessage.module.css'

export const AssistantMessage = memo(function AssistantMessage({
  sessionId,
  message,
  isLast,
  streaming,
  busy,
  versions,
  onSelectVersion,
}: {
  sessionId: string
  message: AssistantMessageType
  isLast: boolean
  streaming: boolean
  busy: boolean
  versions: MessageVersions
  onSelectVersion: SelectMessageVersion
}) {
  const t = useTranslate()
  const view = useReplyView(message, streaming)
  const panelEntry = useSearchPanel((state) => state.entry)
  const notice = streaming ? null : describeReply(message)
  // 安全拒绝：已下发的思考与正文按协议丢弃，只显示模板答复。
  const refused = message.stopReason === 'refusal'
  const answer = refused ? null : view.answer
  const responseText = [answer?.text, notice?.presentation === 'response' ? notice.text : null]
    .filter(Boolean)
    .join('\n\n')
  const copyText = responseText || notice?.text
  const waiting = streaming && view.steps.length === 0 && !view.answer && !message.thinking
  const summaryEntry = `${message.id}-summary`
  const readOnlySession = useSettings((state) => state.readOnlySessions.has(sessionId))
  const execTurns = new Set(view.steps.flatMap((step) => step.type === 'tool' && step.execTurn ? [step.execTurn] : []))
  return (
    <div className={styles.message} data-glass-surface="strong" data-chat-message={message.id}>
      {refused
        ? message.blocks.map((block) =>
          block.type === 'x_user_note' ? <UserNoteBubble key={block.id} text={block.text} /> : null)
        : null}
      {refused ? null : (
        <ReplyArea
          message={message}
          view={view}
          streaming={streaming}
          hasResponse={!!responseText}
        />
      )}
      {answer ? (
        <Markdown
          className="ds-assistant-message-main-content"
          content={answer.markdown}
          loading={streaming}
          cacheKey={message.id}
          disableLink={false}
          sources={view.sources}
        />
      ) : null}
      {taskProposals(view).map((proposal) => (
        <TaskProposalCard key={proposal.id} sessionId={sessionId} proposal={proposal} streaming={streaming}
          readOnly={readOnlySession} />
      ))}
      {streaming ? null : [...execTurns].map((turn) => (
        <UndoFileChanges key={turn} turn={turn} sessionId={sessionId} />
      ))}
      {!streaming && unconfirmedOps(view) > 0 ? (
        <div className={styles.recovered} role="status">
          {t('opsUnconfirmed', { count: unconfirmedOps(view) })}
        </div>
      ) : null}
      {message.pluginAnnotations?.map(({ pluginId, pluginName, hookId, text }) => (
        <div key={pluginId + ':' + hookId} className={styles.pluginAnnotation}>
          {/* 工作台自己的说明（inkfall.*）不是插件，不加「插件」前缀 */}
          <strong>{pluginId.startsWith('inkfall.') ? pluginName : t('pluginHookAnnotation', { name: pluginName })}</strong>
          <div>{text}</div>
          {pluginId === TOOL_LIMIT_ANNOTATION && isLast && !streaming ? (
            <ContinueAfterLimit sessionId={sessionId} busy={busy} />
          ) : null}
        </div>
      ))}
      {waiting ? (
        <div className={styles.waiting}>
          {[0, 1, 2].map((index) => (
            <span key={index} className={styles.waitingDot} />
          ))}
        </div>
      ) : null}
      {message.recovered && !streaming && !refused ? (
        <div className={styles.recovered} role="status">
          {t(message.checkpointAt ? 'replyRecovered' : 'replyLeftOpen')}
        </div>
      ) : null}
      {notice?.presentation === 'response' ? (
        <Markdown
          className="ds-assistant-message-main-content"
          content={notice.text}
          loading={false}
          cacheKey={`${message.id}-template`}
          disableLink={false}
        />
      ) : notice?.presentation === 'muted' ? (
        <div className={clsx(styles.notice, styles.noticeMuted)} role="status">
          <span>{notice.text}</span>
        </div>
      ) : notice ? (
        <div className={styles.notice}>
          <IconWarningOutline16 />
          <div>
            {notice.text}
            {notice.topUp ? <TopUpLink className={styles.noticeAction} /> : null}
            {notice.action === 'remote' || notice.action === 'local' ? (
              <>
                {' '}
                <button
                  type="button"
                  className={styles.noticeAction}
                  onClick={() => openSettings(notice.action === 'local' ? 'local' : 'remote')}
                >
                  {t(notice.action === 'local' ? 'replyOpenLocal' : 'settingsRemote')}
                </button>
              </>
            ) : notice.action === 'retry' && isLast ? (
              <>
                {' '}
                <button
                  type="button"
                  className={styles.noticeAction}
                  disabled={busy}
                  onClick={() => regenerateReply(sessionId, message.id)}
                >
                  {t('replyRetry')}
                </button>
              </>
            ) : null}
            {notice.detail ? <ErrorDetail detail={notice.detail} /> : null}
          </div>
        </div>
      ) : null}
      {!streaming && !refused && view.searchResults.length > 0 ? (
        <div
          className={clsx(styles.summary, panelEntry === summaryEntry && styles.summaryActive)}
          onClick={() => toggleSearchPanel(summaryEntry, view.searchResults)}
        >
          <SiteThumbnails sources={view.searchResults} />
          <span>
            {t(
              view.searchResults.length === 1 ? 'messageSearchSummary' : 'messageSearchSummaries',
              { count: view.searchResults.length }
            )}
          </span>
        </div>
      ) : null}
      {streaming ? null : (
        <div className={styles.bottom}>
          <BranchSwitcher versions={versions} disabled={busy} onSelect={onSelectVersion} />
          <div className={clsx(styles.actions, isLast && styles.alwaysShow)}>
            {copyText ? <CopyButton text={copyText} /> : null}
            <IconButton
              icon={<IconRefreshOutline16 />}
              tooltip={t('regenerate')}
              tooltipPlacement="bottom"
              disabled={busy || refused}
              onClick={() => regenerateReply(sessionId, message.id)}
            />
          </div>
          {message.modelReported && message.model ? (
            <span className={styles.model} title={t('replyModel', { model: message.model })} dir="auto">
              {message.model.split(/[\\/]/).at(-1)}
            </span>
          ) : null}
          {isLast && canContinueReply(message) ? (
            <Button
              variant="outlined"
              size="s"
              className={styles.continueButton}
              disabled={busy}
              onClick={() => continueReply(sessionId, message.id)}
            >
              {t('continueGenerating')}
            </Button>
          ) : null}
        </div>
      )}
    </div>
  )
})

/** 后端「工具次数已用完」说明的标记，和 server/tools/loop.mjs 的 TOOL_LIMIT_ANNOTATION 一致 */
const TOOL_LIMIT_ANNOTATION = 'inkfall.tool.limit'

/** 次数用完后的「继续」：发一条新提问，后端重新计数，模型能看到自己刚才的总结 */
function ContinueAfterLimit({ sessionId, busy }: { sessionId: string; busy: boolean }) {
  const t = useTranslate()
  // 输入框里有没发的内容时不抢，免得把用户的草稿一起发出去
  const draftBusy = useDrafts((state) => {
    const draft = state.drafts.get(sessionId)
    return Boolean(draft && (draft.text.trim() || draft.attachments.length))
  })
  return (
    <Button
      variant="outlined"
      size="s"
      className={styles.limitContinue}
      disabled={busy || draftBusy}
      title={draftBusy ? t('toolLimitDraftBusy') : undefined}
      onClick={() => {
        if (getDraft(sessionId).text.trim()) {
          return
        }
        setDraftText(sessionId, t('toolLimitContinuePrompt'))
        if (!sendMessage(sessionId)) {
          setDraftText(sessionId, '')
        }
      }}
    >
      {t('toolLimitContinue')}
    </Button>
  )
}
