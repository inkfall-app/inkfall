import { bilingual, useTranslate } from '../../i18n/index.js'
import clsx from 'clsx'
import { memo, useEffect, useState, type ReactNode } from 'react'
import {
  IconBrowseOutline16,
  IconBrowseWarningOutline16,
  IconChevronDownOutline14,
  IconChevronRightOutline14,
  IconCheckedOutline14,
  IconCloseFill14,
  IconDataOutline16,
  IconWarningOutline16,
  IconLinkOutline16,
  IconRightUpOutline14,
  IconSearchOutline16,
  IconSearchWarningOutline16,
  IconThinkOutline16,
} from '../base/icons.js'
import type { AssistantMessage } from '../../services/chat/types.js'
import { useToolProgress } from '../../services/chat/liveToolProgress.js'
import { toolLabels } from '../../services/tools.js'
import { deleteMemory, undoMemoryRevision } from '../../services/memories.js'
import { revertSkillVersion } from '../../services/skills.js'
import {
  getAreaTitle,
  isDeepSearchKind,
  isImageSearchKind,
  type FindStep,
  type OpenStep,
  type PageItem,
  type ReadLinkStep,
  type ReplyView,
  type SearchStep,
  type Source,
  type Step,
  type ToolCallStep,
} from '../../services/chat/view.js'
import { Tooltip } from '../base/Tooltip.js'
import { Markdown } from '../markdown/Markdown.js'
import { SiteThumbnails } from '../search/SiteLogo.js'
import { toggleSearchPanel, useSearchPanel } from '../search/searchPanelState.js'
import styles from './ReplyArea.module.css'
import { UserNoteBubble } from './UserNoteBubble.js'
import './thinking.markdown.css'

/** 进行中时每秒刷新，用于思考用时与搜索词轮播 */
const useTicker = (active: boolean, interval: number) => {
  const [tick, setTick] = useState(0)
  useEffect(() => {
    if (!active) {
      return
    }
    const timer = setInterval(() => setTick((value) => value + 1), interval)
    return () => clearInterval(timer)
  }, [active, interval])
  return tick
}

/**
 * 思考与工具步骤的时间线：
 * 开启深度思考时带可折叠的标题（正在思考 / 正在搜索 / 正在浏览网页 / 已思考（用时 N 秒））；
 * 未开启时只有工具步骤（如普通搜索的「已阅读 N 个网页」）。
 */
export const ReplyArea = memo(function ReplyArea({
  message,
  view,
  streaming,
  hasResponse,
}: {
  message: AssistantMessage
  view: ReplyView
  streaming: boolean
  hasResponse: boolean
}) {
  useTranslate()
  const [open, setOpen] = useState(true)
  const titleActive = streaming && !hasResponse
  useTicker(titleActive, 1000)
  if (view.steps.length === 0 && !(message.thinking && streaming)) {
    return null
  }
  // 未记录请求开关时，按是否有思考内容显示标题。
  const thinking = message.thinking ?? view.steps.some((step) => step.type === 'thinking')
  const title = thinking ? getAreaTitle(view, streaming, Date.now(), hasResponse) : null
  const stopped = !streaming && !hasResponse
  return (
    <div className={styles.area}>
      {title ? (
        <div className={styles.title} onClick={() => setOpen((value) => !value)}>
          <span className={clsx(styles.titleIcon, stopped && styles.stoppedIcon)}>
            <IconThinkOutline16 />
          </span>
          <span className={clsx(styles.titleText, titleActive && styles.shimmer)}>{title}</span>
          {open ? <IconChevronDownOutline14 /> : <IconChevronRightOutline14 />}
        </div>
      ) : null}
      {open || !title ? (
        <div className={styles.steps}>
          {view.steps.map((step, index) => (
            <StepItem
              key={stepKey(step, index)}
              step={step}
              message={message}
              sources={view.sources}
              streaming={streaming}
              isLast={index === view.steps.length - 1}
            />
          ))}
        </div>
      ) : null}
    </div>
  )
})

const stepKey = (step: Step, index: number) =>
  step.type === 'thinking' || step.type === 'text' || step.type === 'search' || step.type === 'tool' ||
  step.type === 'user_note'
    ? step.key
    : `${step.type}-${index}`

const StepItem = ({
  step,
  message,
  sources,
  streaming,
  isLast,
}: {
  step: Step
  message: AssistantMessage
  sources: Source[]
  streaming: boolean
  isLast: boolean
}) => {
  switch (step.type) {
    case 'thinking': {
      const lastBlock = step.blocks.at(-1)
      const thinking =
        streaming && lastBlock?.startedAt !== undefined && lastBlock.endedAt === undefined
      return (
        <ContentItem isLast={isLast} active={thinking}>
          <Markdown
            content={step.blocks.map((block) => block.thinking).join('')}
            loading={thinking}
            cacheKey={`${message.id}-${step.key}`}
            disableLink
          />
        </ContentItem>
      )
    }
    case 'text':
      return (
        <ContentItem isLast={isLast} active={false}>
          <Markdown
            content={step.markdown}
            loading={streaming && isLast}
            cacheKey={`${message.id}-${step.key}`}
            disableLink={false}
            sources={sources}
          />
        </ContentItem>
      )
    case 'search':
      return <SearchRow step={step} message={message} streaming={streaming} isLast={isLast} />
    case 'open':
      return <OpenRow step={step} sources={sources} isLast={isLast} />
    case 'find':
      return <FindRow step={step} isLast={isLast} />
    case 'read_link':
      return <ReadLinkRow step={step} isLast={isLast} />
    case 'tool':
      return <ToolCallRow step={step} replyId={message.id} isLast={isLast} />
    case 'user_note':
      return <UserNoteRow text={step.text} isLast={isLast} />
    default:
      return null
  }
}

/** 回答进行中用户补充的话：时间线里的一个小气泡 */
const UserNoteRow = ({ text, isLast }: { text: string; isLast: boolean }) => (
  <ContentItem isLast={isLast} active={false}>
    <UserNoteBubble text={text} />
  </ContentItem>
)

/** 思考或过程性文字：左侧圆点 + 竖线，小号 markdown */
const ContentItem = ({
  children,
  active,
  isLast,
}: {
  children: ReactNode
  active: boolean
  isLast: boolean
}) => (
  <div className={clsx(styles.content, 'ds-think-content', isLast && styles.lastItem)}>
    <span className={styles.dot}>
      <span className={clsx(styles.dotInner, !active && styles.inactive)} />
    </span>
    {children}
  </div>
)

/** 搜索：普通搜索为「已阅读 N 个网页」，边想边搜为「搜索到 N 个网页」，点击打开搜索结果 */
const SearchRow = ({
  step,
  message,
  streaming,
  isLast,
}: {
  step: SearchStep
  message: AssistantMessage
  streaming: boolean
  isLast: boolean
}) => {
  const t = useTranslate()
  const entry = useSearchPanel((state) => state.entry)
  const wip = step.status === 'wip'
  const tick = useTicker(wip && step.queries.length > 1, 2000)
  const count = step.results.length
  const clickable = !wip && count > 0
  const panelEntry = `${message.id}-search-${step.key}`
  const failed = step.status === 'failed'
  const interrupted = failed && !streaming && message.status === 'stopped'

  let body: ReactNode
  if (wip) {
    body =
      step.queries.length > 0 ? (
        <>
          <span className={styles.prefix}>{t('toolSearchIntro')}</span>
          <span className={styles.query} key={tick}>
            {step.queries[tick % step.queries.length]}
          </span>
        </>
      ) : (
        <span>{t(isImageSearchKind(step.kind) ? 'imageSearching' : 'messageSearching')}</span>
      )
  } else if (interrupted) {
    body = <span>{t('searchStopped')}</span>
  } else if (failed) {
    body = <span>{t('toolSearchFail')}</span>
  } else if (count === 0) {
    body = (
      <span>{t(isDeepSearchKind(step.kind) ? 'toolSearchNoResult' : 'messageSearchNoResult')}</span>
    )
  } else {
    const text = t(
      isDeepSearchKind(step.kind)
        ? count === 1
          ? 'toolSearch1Result'
          : 'toolSearchResults'
        : count === 1
          ? 'messageSearchResult'
          : 'messageSearchResults',
      { count }
    )
    body = (
      <>
        <span className={styles.summary}>{text}</span>
        <SiteThumbnails sources={step.results} />
      </>
    )
  }
  return (
    <div
      className={clsx(
        styles.row,
        !isLast && styles.withLine,
        clickable && styles.clickable,
        entry === panelEntry && styles.active
      )}
      onClick={clickable ? () => toggleSearchPanel(panelEntry, step.results) : undefined}
    >
      <span className={styles.rowIcon}>
        {failed ? <IconSearchWarningOutline16 /> : <IconSearchOutline16 />}
      </span>
      {body}
    </div>
  )
}

/** 工具行外壳：左侧图标，右侧可换行的内容 */
const ToolRow = ({
  icon,
  children,
  isLast,
}: {
  icon: ReactNode
  children: ReactNode
  isLast: boolean
}) => (
  <div className={clsx(styles.tool, !isLast && styles.withLine)}>
    <span className={clsx(styles.rowIcon, styles.toolIcon)}>{icon}</span>
    <div className={styles.toolBody}>{children}</div>
  </div>
)

const PageLink = ({ page, failedTip }: { page: PageItem; failedTip?: string }) => (
  <span
    className={clsx(styles.page, page.status === 'failed' ? styles.pageFailed : styles.pageDone)}
  >
    {page.status === 'failed' ? (
      <Tooltip content={failedTip}>
        <span className={styles.pageText}>{page.title}</span>
      </Tooltip>
    ) : (
      <a className={styles.pageText} href={page.url} target="_blank" rel="noreferrer">
        {page.title}
      </a>
    )}
    <span className={styles.pageIcon}>
      <IconRightUpOutline14 />
    </span>
  </span>
)

/** 边想边搜打开的网页：「浏览 N 个页面」+ 最多 5 个页面 */
const OpenRow = ({
  step,
  sources,
  isLast,
}: {
  step: OpenStep
  sources: Source[]
  isLast: boolean
}) => {
  const t = useTranslate()
  const allFailed = step.pages.every((page) => page.status === 'failed')
  const count = step.pages.length
  const intro = t(count === 1 ? 'toolOpenOneIntro' : 'toolOpensIntro', { count })
  const panelEntry = `open-${step.pages[0]?.id}`
  return (
    <ToolRow
      icon={allFailed ? <IconBrowseWarningOutline16 /> : <IconBrowseOutline16 />}
      isLast={isLast}
    >
      {allFailed ? (
        t('toolOpenFail')
      ) : (
        <>
          <span className={styles.intro}>{intro}</span>
          {step.pages.slice(0, 5).map((page) => (
            <PageLink key={page.id} page={page} failedTip={t('toolOpenFailTooltip')} />
          ))}
          {count > 5 ? (
            <span
              className={styles.chip}
              onClick={() =>
                toggleSearchPanel(
                  panelEntry,
                  sources.filter((source) => step.pages.some((page) => page.url === source.url))
                )
              }
            >
              {t('toolOpenViewAll')}
            </span>
          ) : null}
        </>
      )}
    </ToolRow>
  )
}

/** 边想边搜的页内查找：「查找关键词」+ 关键词标签 */
const FindRow = ({ step, isLast }: { step: FindStep; isLast: boolean }) => {
  const t = useTranslate()
  const allFailed = step.patterns.every((item) => item.status === 'failed')
  return (
    <ToolRow
      icon={allFailed ? <IconBrowseWarningOutline16 /> : <IconBrowseOutline16 />}
      isLast={isLast}
    >
      {allFailed ? (
        t('toolFindFail')
      ) : (
        <>
          <span className={styles.intro}>{t('toolFindIntro')}</span>
          {step.patterns.map((item) => (
            <Tooltip
              key={item.id}
              content={item.status === 'failed' ? t('toolFindFailTooltip') : null}
            >
              <span className={clsx(styles.chip, item.status === 'failed' && styles.chipFailed)}>
                {item.status === 'wip' ? null : (
                  <span className={styles.chipIcon}>
                    {item.status === 'failed' ? <IconCloseFill14 /> : <IconCheckedOutline14 />}
                  </span>
                )}
                <span className={styles.chipText}>{item.pattern}</span>
              </span>
            </Tooltip>
          ))}
        </>
      )}
    </ToolRow>
  )
}

/** 阅读用户消息中的链接：视图只保留仍在读取的链接。 */
const ReadLinkRow = ({ step, isLast }: { step: ReadLinkStep; isLast: boolean }) => {
  const t = useTranslate()
  return (
    <ToolRow icon={<IconLinkOutline16 />} isLast={isLast}>
      <span className={clsx(styles.intro, styles.shimmer)}>{t('readingLink')}</span>
      {step.links.map((link) => (
        <PageLink key={link.id} page={link} />
      ))}
    </ToolRow>
  )
}

/** 「记一条」卡片上的撤销：删掉刚记下的记忆（模型自己不能删，用户可以，设计 08）。 */
export const MemoryUndo = ({ memoryId }: { memoryId: string }) => {
  const t = useTranslate()
  const [state, setState] = useState<'idle' | 'busy' | 'undone' | 'gone' | 'failed'>('idle')
  if (state === 'undone' || state === 'gone') {
    return (
      <span className={styles.toolCallMeta}>{t(state === 'undone' ? 'toolMemoryUndone' : 'toolMemoryGone')}</span>
    )
  }
  return (
    <button
      type="button"
      className={styles.toolCallUndo}
      disabled={state === 'busy'}
      onClick={() => {
        setState('busy')
        deleteMemory(memoryId)
          .then(() => setState('undone'))
          .catch((error: unknown) =>
            setState((error as { status?: number }).status === 404 ? 'gone' : 'failed')
          )
      }}
    >
      {t('toolMemoryUndo')}
      {state === 'failed' ? ' ⚠' : ''}
    </button>
  )
}

/** 「记一条」改写旧记忆时的撤销：恢复改前的文字，合并掉的放回（2026-12-20 记忆查重）。之后又被改过时后端拒绝。 */
export const MemoryRevisionUndo = ({ revisionId }: { revisionId: string }) => {
  const t = useTranslate()
  const [state, setState] = useState<'idle' | 'busy' | 'undone' | 'changed' | 'failed'>('idle')
  if (state === 'undone' || state === 'changed') {
    return (
      <span className={styles.toolCallMeta}>
        {t(state === 'undone' ? 'toolMemoryRevisionUndone' : 'toolMemoryRevisionChanged')}
      </span>
    )
  }
  return (
    <button
      type="button"
      className={styles.toolCallUndo}
      disabled={state === 'busy'}
      onClick={() => {
        setState('busy')
        undoMemoryRevision(revisionId)
          .then(() => setState('undone'))
          .catch((error: unknown) => {
            const status = (error as { status?: number }).status
            setState(status === 404 ? 'undone' : status === 409 ? 'changed' : 'failed')
          })
      }}
    >
      {t('toolMemoryRevisionUndo')}
      {state === 'failed' ? ' ⚠' : ''}
    </button>
  )
}

/** 「改技能」卡片上的撤销：回到这次改动之前（设计 16）。之后又改过时后端拒绝，显示原因。 */
export const SkillUndo = ({ versionId }: { versionId: string }) => {
  const t = useTranslate()
  const [state, setState] = useState<'idle' | 'busy' | 'undone' | 'failed'>('idle')
  const [reason, setReason] = useState('')
  if (state === 'undone') {
    return <span className={styles.toolCallMeta}>{t('toolMemoryUndone')}</span>
  }
  return (
    <button
      type="button"
      className={styles.toolCallUndo}
      disabled={state === 'busy'}
      title={reason || undefined}
      onClick={() => {
        setState('busy')
        revertSkillVersion(versionId)
          .then(() => setState('undone'))
          .catch((error: unknown) => {
            setReason(error instanceof Error ? error.message : String(error))
            setState('failed')
          })
      }}
    >
      {t('toolMemoryUndo')}
      {state === 'failed' ? ' ⚠' : ''}
    </button>
  )
}

/** 卡片标题旁的一句话参数：取第一个字符串参数，没有就不显示 */
const SKILL_ACTIONS: Record<string, [string, string]> = { create: ['新建', 'create'], patch: ['修改', 'edit'], write_file: ['写附件', 'add file'], remove_file: ['删附件', 'remove file'] }

const summarizeInput = (input: Record<string, unknown>) => {
  // skill_manage 第一个参数是 action，只看它不知道改的是哪个技能
  if (typeof input.action === 'string' && typeof input.name === 'string' && input.action in SKILL_ACTIONS) {
    return `${input.name} · ${bilingual(...SKILL_ACTIONS[input.action])}`
  }
  const value = Object.values(input).find((item) => typeof item === 'string' && item !== '')
  return typeof value === 'string' ? value : ''
}

const TOOL_OUTCOME_LABELS = { denied: 'toolCallDenied', timeout: 'toolCallTimedOut', blocked: 'toolCallBlocked' } as const

const formatElapsed = (ms: number) => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`)

/**
 * 工具卡片：只有后端真正执行过的调用才会走到这里（模型在正文里写的"调用"只是文字）。
 * 折叠时显示工具、参数摘要、状态与耗时；展开看完整参数和结果。
 */
const ToolCallRow = ({
  step,
  replyId,
  isLast,
}: {
  step: ToolCallStep
  replyId: string
  isLast: boolean
}) => {
  const t = useTranslate()
  const [open, setOpen] = useState(false)
  const progress = useToolProgress((state) =>
    step.status === 'wip' ? state.replies.get(replyId)?.get(step.key) : undefined
  )
  const label = toolLabels[step.name]
  const summary = summarizeInput(step.input)
  // 被拒绝、超时、被工作台拦下都不是出错：灰色说明，不用警告图标
  const failed = step.status === 'failed' && !step.outcome
  return (
    <ToolRow icon={failed ? <IconWarningOutline16 /> : <IconDataOutline16 />} isLast={isLast}>
      <div className={styles.toolCall}>
        <button
          type="button"
          className={styles.toolCallHead}
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          <span className={clsx(styles.intro, step.status === 'wip' && styles.shimmer)}>
            {label ? t(label) : step.name}
          </span>
          {summary ? <span className={styles.toolCallSummary}>{summary}</span> : null}
          <span className={clsx(styles.toolCallMeta, failed && styles.toolCallFailed)}>
            {step.status === 'wip'
              ? t('toolCallRunning')
              : step.result === null
                ? t('toolCallInterrupted')
                : [
                    step.outcome ? t(TOOL_OUTCOME_LABELS[step.outcome]) : failed ? t('toolCallFailed') : null,
                    step.result.repeated ? t('toolCallRepeated') : null,
                    step.result.elapsedMs === null ? null : formatElapsed(step.result.elapsedMs),
                  ]
                    .filter(Boolean)
                    .join(' · ')}
          </span>
          {open ? <IconChevronDownOutline14 /> : <IconChevronRightOutline14 />}
        </button>
        {progress ? (
          <div className={styles.toolProgress}>
            <progress
              aria-label={t('toolCallProgress')}
              aria-valuetext={progress.total === undefined
                ? t('toolCallProgressCount', { count: progress.progress }) : undefined}
              max={progress.total}
              value={progress.total === undefined ? undefined :
                Math.min(progress.total, Math.max(0, progress.progress))}
            />
            {progress.total === undefined ? <span>{progress.progress}</span> : null}
            {progress.message ? <span>{progress.message}</span> : null}
          </div>
        ) : null}
        {step.result?.memoryId ? <MemoryUndo memoryId={step.result.memoryId} /> : null}
        {step.result?.memoryRevisionId ? <MemoryRevisionUndo revisionId={step.result.memoryRevisionId} /> : null}
        {step.result?.skillVersionId ? <SkillUndo versionId={step.result.skillVersionId} /> : null}
        {open ? (
          <div className={styles.toolCallDetail}>
            <div className={styles.toolCallLabel}>
              {t('toolCallInput')} · {step.name}
            </div>
            <pre className={styles.toolCallPre}>{JSON.stringify(step.input, null, 2)}</pre>
            {step.result ? (
              <>
                <div className={styles.toolCallLabel}>{t('toolCallOutput')}</div>
                <pre className={styles.toolCallPre}>{step.result.content}</pre>
              </>
            ) : null}
          </div>
        ) : null}
      </div>
    </ToolRow>
  )
}
