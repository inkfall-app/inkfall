import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { useTranslate } from '../../i18n/index.js'
import {
  clearApprovals,
  decideApproval,
  restoreApprovals,
  useApprovals,
  type ApprovalRequest,
  type CommandApproval,
  type SamplingApproval,
  type ToolApproval,
} from '../../services/approvals.js'
import { formatSize } from '../../services/attachments.js'
import { useSettings } from '../../services/settings.js'
import { fetchExecGrants, revokeExecGrant, useToolsInfo, type ExecGrant } from '../../services/tools.js'
import { useWorkbench } from '../../services/workbench.js'
import { Button } from '../base/Button.js'
import { ElicitationForm } from './ElicitationForm.js'
import { commandLine, paramsLine, programName } from './approvalText.js'
import styles from './ApprovalCards.module.css'

/** 剩余分钟数，每 10 秒刷新一次 */
const useMinutesLeft = (expiresAt: number, autoApproved: boolean) => {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (autoApproved) {
      return
    }
    const timer = window.setInterval(() => setNow(Date.now()), 10_000)
    return () => window.clearInterval(timer)
  }, [autoApproved])
  return Math.max(0, Math.ceil((expiresAt - now) / 60_000))
}

const SamplingDetails = ({ item }: { item: SamplingApproval }) => {
  const t = useTranslate()
  const transcript = [
    ...(item.systemPrompt ? [t('approvalSamplingSystem'), item.systemPrompt] : []),
    ...item.messages.flatMap(({ role, content }) => [
      t(role === 'user' ? 'approvalSamplingUser' : 'approvalSamplingAssistant'),
      content,
    ]),
  ].join('\n')
  const id = useId()
  const preview = useRef<HTMLPreElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [overflows, setOverflows] = useState(false)
  useEffect(() => {
    const element = preview.current
    if (!element || expanded) {
      return
    }
    const measure = () => setOverflows(element.scrollHeight > element.clientHeight)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [expanded, transcript])
  return (
    <>
      <div className={styles.message}>{t('approvalSamplingExplanation')}</div>
      <div className={styles.label}>
        {t(item.route === '本地模型' ? 'approvalSamplingLocal' : 'modelRouteRemote')}
        {' · '}
        {t('approvalSamplingTokens', { count: item.maxTokens })}
      </div>
      <pre
        id={id}
        ref={preview}
        className={`${styles.input} ${expanded ? '' : styles.preview}`}
        tabIndex={expanded ? 0 : undefined}
      >
        {transcript}
      </pre>
      {overflows ? (
        <Button
          className={styles.expand}
          variant="outlined"
          size="s"
          aria-controls={id}
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {t(expanded ? 'mcpCollapse' : 'mcpExpand')}
        </Button>
      ) : null}
    </>
  )
}

const showDiffControls = (text: string) => text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (char) => {
  if (char === '\n' || char === '\t') {
    return char
  }
  return char === '\r' ? '␍'
    : char === '\ufeff' ? '⟦BOM⟧'
      : `⟦U+${char.codePointAt(0)?.toString(16).padStart(4, '0')}⟧`
})

/** 长路径只留最后两级，完整路径放悬停提示，免得卡片被路径撑成两三行。 */
const shortPath = (path: string) => {
  if (path.length <= 40) {
    return path
  }
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts.length > 2 ? `…${path.includes('\\') ? '\\' : '/'}${parts.slice(-2).join(path.includes('\\') ? '\\' : '/')}` : path
}

/** 改动要点：第一条增删行（跳过开头两行文件头），一行显示。 */
const firstChange = (diff: string, max = 120) => {
  const line = diff.split('\n').slice(2).find((text) => /^[+-]\S|^[+-]\s*\S/.test(text))
  if (!line) {
    return ''
  }
  const text = line.replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

const DiffHeading = ({ file }: { file: NonNullable<ToolApproval['fileChange']> }) => (
  <span className={styles.diffHeader}>
    <bdi title={file.path}>{showDiffControls(shortPath(file.path))}</bdi>
    <span><span className={styles.diffAdded}>+{file.added}</span> <span className={styles.diffRemoved}>−{file.removed}</span></span>
  </span>
)

const DiffPreview = ({ file, withHeading = true }: { file: NonNullable<ToolApproval['fileChange']>; withHeading?: boolean }) => {
  const t = useTranslate()
  const id = useId()
  const [expanded, setExpanded] = useState(false)
  const limit = 4000
  // 点开「查看改动」就该看得到改动，框内自己滚动；特别长的才要再点一次展开
  const lines = 60
  const cutoff = useMemo(() => {
    let end = 0
    for (let i = 0; i < lines; i += 1) {
      const next = file.diff.indexOf('\n', end)
      if (next < 0 || next >= limit) {
        return Math.min(file.diff.length, limit)
      }
      end = next + 1
    }
    return end
  }, [file.diff])
  const groups = useMemo(() => {
    const text = expanded ? file.diff : file.diff.slice(0, cutoff)
    const groups: { color: string; text: string }[] = []
    let index = 0
    for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
      const color = index >= 2 && line[0] === '+' ? styles.diffAdded
        : index >= 2 && line[0] === '-' ? styles.diffRemoved : ''
      const last = groups.at(-1)
      if (last?.color === color) {
        last.text += line
      } else {
        groups.push({ color, text: line })
      }
      index += 1
    }
    return groups.map(({ color, text }, index) => (
      <span key={index} className={color}>
        {showDiffControls(text)}
      </span>
    ))
  }, [cutoff, expanded, file.diff])
  return (
    <>
      {withHeading ? <DiffHeading file={file} /> : null}
      <pre id={id} className={`${styles.input} ${styles.diff}`} tabIndex={0}>{groups}</pre>
      {cutoff < file.diff.length ? (
        <Button className={styles.expand} variant="outlined" size="s" aria-controls={id} aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}>
          {t(expanded ? 'mcpCollapse' : 'mcpExpand')}
        </Button>
      ) : null}
    </>
  )
}

const EXCLUDED_LABELS = [
  ['protected', 'approvalExcludedProtected'],
  ['configured', 'approvalExcludedConfigured'],
  ['link', 'approvalExcludedLink'],
  ['nonRegular', 'approvalExcludedNonRegular'],
  ['unsafe', 'approvalExcludedUnsafe'],
] as const

const formatMemoryGb = (memoryMb: number) => {
  const gigabytes = memoryMb / 1024
  return Number.isInteger(gigabytes) ? String(gigabytes) : gigabytes.toFixed(1)
}

const CommandArgs = ({ command }: { command: CommandApproval }) => {
  const t = useTranslate()
  return (
    <dl className={styles.command}>
      <dt>{t('approvalCommandProgram')}</dt>
      <dd><code className={styles.chip}>{showDiffControls(command.program)}</code></dd>
      <dt>{t('approvalCommandArgs')}</dt>
      <dd>
        {command.args.length ? (
          <ol className={styles.args}>
            {command.args.map((arg, index) => (
              <li key={index}><code className={styles.chip}>{showDiffControls(JSON.stringify(arg))}</code></li>
            ))}
          </ol>
        ) : t('approvalCommandNoArgs')}
      </dd>
      <dt>{t('approvalCommandCwd')}</dt>
      <dd><code className={styles.chip}>{showDiffControls(command.cwd)}</code></dd>
    </dl>
  )
}

/** 命令详情。notices=false 时不重复卡片外面已经单独写出的提醒（危险原因、加内存、联网） */
const CommandDetails = ({ command, notices = true }: { command: CommandApproval; notices?: boolean }) => {
  const t = useTranslate()
  if (command.backend === 'native') {
    return (
      <>
        <CommandArgs command={command} />
        <div className={styles.hint}>
          {notices && command.danger.length ? (
            <div className={styles.warning} role="note">
              {t('approvalNativeDanger', { reasons: command.danger.map(showDiffControls).join('；') })}
            </div>
          ) : null}
          <div className={styles.warning}>{t('approvalNativeBackend', { seconds: Math.round(command.timeoutMs / 100) / 10 })}</div>
          {t('approvalNativeUndo')}
          {command.viaCmd ? <><br />{t('approvalNativeViaCmd')}</> : null}
        </div>
      </>
    )
  }
  const { imported, memoryMb, memoryDefaultMb } = command
  const memory = formatMemoryGb(memoryMb)
  const excluded = EXCLUDED_LABELS
    .filter(([key]) => imported.excluded[key] > 0)
    .map(([key, label]) => t(label, { count: imported.excluded[key] }))
  return (
    <>
      <CommandArgs command={command} />
      <div className={styles.hint}>
        {notices && memoryMb > memoryDefaultMb ? (
          <div className={styles.warning}>
            {t('approvalCommandMemoryRequest', { memory, defaultMemory: formatMemoryGb(memoryDefaultMb) })}
          </div>
        ) : null}
        {notices && command.network === 'packages' ? (
          <div className={styles.warning} role="note">
            {t('approvalCommandPackageHosts', { hosts: command.packageHosts.map(showDiffControls).join('、') })}
          </div>
        ) : null}
        {t('approvalCommandBackend', { distro: command.distro, seconds: Math.round(command.timeoutMs / 100) / 10, memory,
          network: t(command.network === 'packages' ? 'approvalCommandNetworkPackages' : 'approvalCommandNetworkOffline') })}
        <br />
        {t('approvalCommandImport', { files: imported.files, size: formatSize(imported.bytes) })}
        {excluded.length ? <><br />{t('approvalCommandExcluded', { list: excluded.join(' · ') })}</> : null}
      </div>
    </>
  )
}

/** 按会话授权自动允许的调用：只占一行，可展开看详情，可以手动关掉；回复结束时自动清掉 */
type AutoItem = ApprovalRequest & { type: 'x_approval' }

const AutoApprovedRow = ({ item, leaving = false }: { item: AutoItem; leaving?: boolean }) => {
  const t = useTranslate()
  const what = item.command
    ? item.sandboxAuto ? commandLine(item.command, 80) : programName(item.command.program)
    : item.fileChange ? shortPath(item.fileChange.path) : item.toolTitle || item.tool
  return (
    <div className={`${styles.autoRow} ${leaving ? styles.autoLeave : styles.autoEnter}`}
      role={leaving ? undefined : 'status'} aria-hidden={leaving || undefined}>
      <span className={styles.autoMark} aria-hidden>✓</span>
      <span className={styles.autoText} title={item.fileChange?.path}>
        {t(item.sandboxAuto ? 'approvalSandboxAutoRan' : 'approvalAutoRan', { what: showDiffControls(what) })}
      </span>
      {item.command ? (
        <details className={styles.autoDetails}>
          <summary>{t('approvalCommandDetails')}</summary>
          <CommandDetails command={item.command} />
        </details>
      ) : null}
      <button type="button" className={styles.grantRemove} aria-label={t('approvalDismiss')}
        onClick={() => clearApprovals([item.id])}>×</button>
    </div>
  )
}

const AUTO_FADE_MS = 260

/** 自动允许只占一个位置：新的一条顶替旧的，旧的在原处渐隐；队列里只留最新一条 */
const AutoApprovedSlot = ({ items }: { items: AutoItem[] }) => {
  const latest = items.at(-1)
  const [leaving, setLeaving] = useState<AutoItem>()
  const shown = useRef(latest)
  useEffect(() => {
    const previous = shown.current
    shown.current = latest
    if (!previous || !latest || previous.id === latest.id) {
      return
    }
    setLeaving(previous)
    const timer = window.setTimeout(() => setLeaving(undefined), AUTO_FADE_MS)
    return () => window.clearTimeout(timer)
  }, [latest])
  const olderIds = items.slice(0, -1).map((item) => item.id).join(' ')
  useEffect(() => {
    if (olderIds) {
      clearApprovals(olderIds.split(' '))
    }
  }, [olderIds])
  if (!latest) {
    return null
  }
  return (
    <div className={styles.autoSlot}>
      {leaving && leaving.id !== latest.id ? <AutoApprovedRow key={leaving.id} item={leaving} leaving /> : null}
      <AutoApprovedRow key={latest.id} item={latest} />
    </div>
  )
}

/**
 * 一张确认卡片。工作台自己的确认（改文件、跑命令、写回、写记忆）和 MCP 工具调用都是一行说清
 * 「做什么、动到哪」，细节收起；倒计时和「结果发给外部接口」是角上的小标签。
 * 红字只留给真反常的情况：命中危险规则、要加内存或联网、读过外部资料。
 * MCP 要你填信息、要用你的模型生成（A7）样子不变。
 */
const Card = ({ item }: { item: ApprovalRequest }) => {
  const t = useTranslate()
  const formId = useId()
  const busy = useApprovals((state) => state.busy.includes(item.id))
  const error = useApprovals((state) => state.errors[item.id] ?? '')
  const execution = item.type === 'x_approval' ? item : undefined
  const autoApproved = execution?.autoApproved === true
  const minutes = useMinutesLeft(item.expiresAt, autoApproved)
  const { id, expiresAt } = item
  useEffect(() => {
    if (autoApproved) {
      return
    }
    const timer = window.setTimeout(() => clearApprovals([id]), Math.max(0, expiresAt - Date.now()))
    return () => window.clearTimeout(timer)
  }, [id, expiresAt, autoApproved])

  const scope = execution?.sessionGrant
  // 第二个按钮直接写明放行范围（R3），不用再在下面单独解释
  const scopeButton = execution?.outsideGrant === 'resume'
    ? t('approvalOutsideResume')
    : scope?.kind === 'site'
    ? t('approvalAllowSessionSite', { host: showDiffControls(scope.values.join('、')) })
    : scope?.kind === 'program'
    ? t(scope.packages ? 'approvalAllowSessionProgramPackages' : 'approvalAllowSessionProgram',
      { program: showDiffControls(scope.values.map(programName).join('、')) })
    : scope?.values.includes('')
      ? t('approvalAllowSessionWorkspace')
      : scope && t('approvalAllowSessionDirectories',
        { directories: scope.values.map((value) => showDiffControls(`${value}/`)).join('、') })
  const scopeTip = execution?.outsideGrant
    ? t('approvalOutsideGrantTip')
    : scope?.kind === 'program'
    ? t(scope.packages ? 'approvalGrantProgramPackages' : 'approvalGrantProgram', { program: showDiffControls(scope.values.join('、')) })
    : undefined

  const memoryText = execution?.builtin && execution.tool === 'remember' && execution.input &&
    typeof (execution.input as { text?: unknown }).text === 'string'
    ? (execution.input as { text: string }).text : null
  // 改写旧记忆：后端把会被改掉、合并掉的原文放在 input.replaces 里，卡片上直接摆出来（不收起）
  const memoryReplaces = memoryText !== null && Array.isArray((execution?.input as { replaces?: unknown } | undefined)?.replaces)
    ? (execution?.input as { replaces: unknown[] } | undefined ?? { replaces: [] }).replaces
      .map((item) => (item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string'
        ? (item as { text: string }).text : ''))
      .filter(Boolean)
    : []

  let summary: ReactNode
  if (!execution) {
    summary = t(item.type === 'x_elicitation' ? 'approvalElicitationTitle' : 'approvalSamplingTitle', { server: item.server })
  } else if (execution.webAccess) {
    summary = t(execution.webAccess.redirected ? 'approvalWebRedirect' : 'approvalWebOpen',
      { host: showDiffControls(execution.webAccess.host) })
  } else if (execution.fileChange) {
    const file = execution.fileChange
    summary = (
      <span title={file.path}>
        {t(execution.tool === 'write_file' ? 'approvalFileCreate' : 'approvalFileEdit',
          { path: showDiffControls(shortPath(file.path)) })}
        {' '}<span className={styles.counts}>
          <span className={styles.diffAdded}>+{file.added}</span> <span className={styles.diffRemoved}>−{file.removed}</span>
        </span>
      </span>
    )
  } else if (execution.fileChanges) {
    summary = t('approvalImportSummary', { count: execution.fileChanges.length })
  } else if (execution.command) {
    const line = showDiffControls(commandLine(execution.command))
    summary = execution.command.backend === 'native'
      ? t('approvalNativeSummary', { command: line })
      : t(execution.command.network === 'packages' ? 'approvalCommandSummaryPackages' : 'approvalCommandSummary', { command: line })
  } else if (memoryText !== null) {
    summary = memoryReplaces.length
      ? t('approvalMemoryReviseSummary', { count: memoryReplaces.length, text: showDiffControls(memoryText.slice(0, 200)) })
      : t('approvalMemorySummary', { text: showDiffControls(memoryText.slice(0, 200)) })
  } else if (execution.builtin) {
    summary = t('approvalBuiltinTitle')
  } else {
    summary = t('approvalMcpSummary', { server: execution.server, tool: execution.toolTitle || execution.tool })
  }
  const label = typeof summary === 'string' ? summary : execution?.fileChange?.path ?? ''

  return (
    <div className={styles.card} role="group" aria-label={label}>
      <div className={styles.head}>
        <span className={styles.title}>{summary}</span>
        <span className={styles.tags}>
          {execution?.outbound ? (
            <span className={styles.tag}
              title={t(autoApproved ? 'approvalAutoOutboundWarning' : 'approvalOutboundWarning', {
                model: showDiffControls(execution.outbound.model),
                host: showDiffControls(execution.outbound.host),
              })}>
              {t('approvalOutboundTag', { model: showDiffControls(execution.outbound.model) })}
            </span>
          ) : null}
          {execution && !autoApproved ? (
            <span className={styles.tag} title={t('approvalExpiresTip', { minutes })}>
              {t('approvalExpiresChip', { minutes })}
            </span>
          ) : null}
        </span>
      </div>
      {autoApproved ? (
        <div className={styles.message} role="status">
          {t(execution?.release ? 'approvalReleaseApproved' : 'approvalAutoApproved')}
        </div>
      ) : null}
      {/* 卡片外面只写真反常的情况，红字 */}
      {execution?.command?.backend === 'native' && execution.command.danger.length ? (
        <div className={styles.warning} role="note">
          {t('approvalNativeDanger', { reasons: execution.command.danger.map(showDiffControls).join('；') })}
        </div>
      ) : null}
      {execution?.command && execution.command.backend !== 'native' && execution.command.memoryMb > execution.command.memoryDefaultMb ? (
        <div className={styles.warning}>
          {t('approvalCommandMemoryRequest', { memory: formatMemoryGb(execution.command.memoryMb),
            defaultMemory: formatMemoryGb(execution.command.memoryDefaultMb) })}
        </div>
      ) : null}
      {execution?.command && execution.command.backend !== 'native' && execution.command.network === 'packages' ? (
        <div className={styles.warning} role="note">
          {t('approvalCommandPackageHosts', { hosts: execution.command.packageHosts.map(showDiffControls).join('、') })}
        </div>
      ) : null}
      {memoryReplaces.length ? (
        <ul className={styles.args}>
          {memoryReplaces.map((text, index) => (
            <li key={index}>{t('approvalMemoryReplaced', { text: showDiffControls(text.slice(0, 200)) })}</li>
          ))}
        </ul>
      ) : null}
      {memoryText !== null ? (
        <div className={styles.warning} role="note">{t('approvalMemoryOutside')}</div>
      ) : execution?.outsideSources.length ? (
        <div className={styles.warning} role="note">
          {t('approvalOutsideSources', { sources: execution.outsideSources.map(showDiffControls).join('、') })}
          {execution.outsideRemaining > 0 ? t('approvalOutsideRemaining', { count: execution.outsideRemaining }) : null}
          {' · '}{t('approvalOutsideInstructions')}
        </div>
      ) : execution?.readWorkspace && execution.outbound ? (
        <div className={styles.hint} role="note">{t('approvalReadWorkspace')}</div>
      ) : null}
      {execution && (execution.fileChange || execution.fileChanges) && execution.directories?.length ? (
        <div className={styles.hint}>
          {t('approvalCreateDirectories')}：{execution.directories.map((path) => showDiffControls(`${path}/`)).join('、')}
        </div>
      ) : null}
      {item.type === 'x_approval' && item.fileChange && firstChange(item.fileChange.diff) ? (
        <code className={styles.params}>{showDiffControls(firstChange(item.fileChange.diff))}</code>
      ) : null}
      {item.type === 'x_approval' ? item.webAccess ? (
        <>
          <code className={styles.url}>{showDiffControls(item.webAccess.url)}</code>
          <div className={styles.hint} role="note">{t('approvalWebHint')}</div>
        </>
      ) : item.fileChange ? (
        <details className={styles.change}>
          <summary>{t('approvalFileDiff')}</summary>
          <DiffPreview file={item.fileChange} withHeading={false} />
        </details>
      ) : item.command ? (
        <details className={styles.change}>
          <summary>{t('approvalCommandDetails')}</summary>
          <CommandDetails command={item.command} notices={false} />
        </details>
      ) : item.fileChanges ? (
        <details className={styles.change}>
          <summary>{t('approvalImportList')}</summary>
          {item.fileChanges.map((file) => (
            <details key={file.path} className={styles.change}>
              <summary><DiffHeading file={file} /></summary>
              <DiffPreview file={file} withHeading={false} />
            </details>
          ))}
          {item.skipped?.length ? (
            <details className={styles.change}>
              <summary>{t('approvalImportSkipped', { count: item.skipped.length })}</summary>
              <ul className={styles.args}>
                {item.skipped.map(({ path, reason }, index) => (
                  <li key={index}><bdi>{showDiffControls(path)}</bdi> · {reason}</li>
                ))}
              </ul>
            </details>
          ) : null}
        </details>
      ) : (
        <>
          {memoryText === null && !item.builtin && paramsLine(item.input) ? (
            <code className={styles.params}>{showDiffControls(paramsLine(item.input))}</code>
          ) : null}
          {item.builtin && memoryText === null && item.description ? (
            <div className={styles.message}>{item.description}</div>
          ) : (
            <details className={styles.change}>
              <summary>{t(item.builtin ? 'approvalDetails' : 'approvalMcpDetails')}</summary>
              {item.description ? <div className={styles.description}>{item.description}</div> : null}
              <div className={styles.label}>{t('approvalInput')}</div>
              <pre className={styles.input}>{JSON.stringify(item.input, null, 2)}</pre>
            </details>
          )}
        </>
      ) : item.type === 'x_sampling' ? (
        <SamplingDetails item={item} />
      ) : (
        <>
          <div className={styles.message}>{item.message}</div>
          {item.mode === 'form' ? (
            <>
              {item.sensitiveWarning ? (
                <div className={styles.warning}>{t('approvalSensitiveWarning')}</div>
              ) : null}
              <ElicitationForm id={formId} item={item} busy={busy} />
            </>
          ) : (
            <>
              <strong className={styles.message}>{item.host}</strong>
              <code className={styles.url}>{item.url}</code>
              <div className={styles.hint}>{t('approvalOutsideWorkbench')}</div>
            </>
          )}
        </>
      )}
      {!execution ? <div className={styles.hint}>
        {t(item.type === 'x_elicitation' ? 'approvalElicitationHint' : 'approvalSamplingHint', { minutes })}
      </div> : null}
      {error ? <div className={styles.error} role="alert">{t('approvalFailed', { error })}</div> : null}
      {!autoApproved ? <div className={styles.actions}>
        {item.type === 'x_elicitation' ? (
          <>
            {item.mode === 'form' ? (
              <Button size="s" type="submit" form={formId} disabled={busy}>{t('approvalSubmit')}</Button>
            ) : (
              <>
                <Button size="s" disabled={busy} onClick={() => window.open(item.url, '_blank', 'noopener,noreferrer')}>
                  {t('approvalOpenLink')}
                </Button>
                <Button size="s" variant="outlined" disabled={busy} onClick={() => void decideApproval(id, 'accept')}>
                  {t('approvalCompleted')}
                </Button>
              </>
            )}
            <Button size="s" variant="dangerOutlined" disabled={busy} onClick={() => void decideApproval(id, 'decline')}>
              {t('approvalDeny')}
            </Button>
            <Button size="s" variant="outlined" disabled={busy} onClick={() => void decideApproval(id, 'cancel')}>
              {t('cancel')}
            </Button>
          </>
        ) : (
          <>
            <Button size="s" disabled={busy} onClick={() => void decideApproval(id, 'once')}>
              {t('approvalOnce')}
            </Button>
            {scope ? (
              <span title={scopeTip}>
                <Button size="s" variant="outlined" disabled={busy} onClick={() => void decideApproval(id, 'allow_session')}>
                  {scopeButton}
                </Button>
              </span>
            ) : null}
            {execution?.turnGrant ? (
              <span title={t('approvalAllowTurnTip')}>
                <Button size="s" variant="outlined" disabled={busy} onClick={() => void decideApproval(id, 'allow_turn')}>
                  {t('approvalAllowTurn')}
                </Button>
              </span>
            ) : null}
            {item.type === 'x_approval' && item.allowAlways !== false ? (
              <Button size="s" variant="outlined" disabled={busy} onClick={() => void decideApproval(id, 'always')}>
                {t('approvalAlways')}
              </Button>
            ) : null}
            <Button size="s" variant="dangerOutlined" disabled={busy} onClick={() => void decideApproval(id, 'deny')}>
              {t('approvalDeny')}
            </Button>
          </>
        )}
      </div> : null}
    </div>
  )
}

export const ExecGrantChips = ({ sessionId }: { sessionId: string }) => {
  const t = useTranslate()
  const info = useToolsInfo((state) => state.info)
  const model = useWorkbench((state) => state.status?.params?.model)
  const readOnly = useSettings((state) => state.readOnlySessions.has(sessionId))
  const execRemote = useSettings((state) => !state.execRemoteDisabledSessions.has(sessionId))
  const revision = useApprovals((state) => state.grantRevision)
  const [refresh, setRefresh] = useState(0)
  const [loaded, setLoaded] = useState<{ sessionId: string; grants: ExecGrant[] }>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const reload = () => setRefresh((current) => current + 1)
    window.addEventListener('focus', reload)
    return () => window.removeEventListener('focus', reload)
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    void fetchExecGrants(sessionId, controller.signal).then((grants) => {
      if (!controller.signal.aborted) {
        setLoaded({ sessionId, grants })
      }
    }, () => {
      if (!controller.signal.aborted) {
        setLoaded(undefined)
      }
    })
    return () => controller.abort()
  }, [sessionId, info, model, readOnly, execRemote, revision, refresh])
  const grants = !readOnly && loaded?.sessionId === sessionId ? loaded.grants : []
  if (!grants.length) {
    return null
  }
  return (
    <div className={styles.grants}>
      <span className={styles.grantsLabel}>{t('approvalGrants')}</span>
      <ul className={styles.grantList} aria-label={t('approvalGrants')}>
        {grants.map((grant) => {
          const value = grant.kind === 'outside'
            ? t('approvalGrantOutside')
            : grant.kind === 'directory'
            ? grant.value ? `${showDiffControls(grant.value)}/` : t('approvalWorkspace')
            : showDiffControls(grant.value)
          const shown = grant.kind !== 'program' ? value : showDiffControls(programName(grant.value))
          return (
            <li key={grant.id} className={styles.grantChip} title={value}>
              <span className={styles.grantKind}>
                {t(grant.kind === 'outside' ? 'approvalGrantKindOutside' : grant.kind === 'site' ? 'approvalGrantKindSite' : grant.kind === 'directory' ? 'approvalGrantKindFiles' :
                  grant.packages ? 'approvalGrantKindPackages' : 'approvalGrantKindProgram')}
              </span>
              <bdi className={styles.grantValue}>{shown}</bdi>
              <button type="button" className={styles.grantRemove} aria-label={t('approvalRevokeGrant', { value })} onClick={() => {
                setFailed(false)
                void revokeExecGrant(grant.id).then(
                  () => setRefresh((current) => current + 1),
                  () => setFailed(true)
                )
              }}>×</button>
            </li>
          )
        })}
      </ul>
      {failed ? <div className={styles.error} role="alert">{t('approvalRevokeFailed')}</div> : null}
    </div>
  )
}

/** 输入框上方的 MCP 审批队列（见 docs/design/10-MCP.md） */
export const ApprovalCards = ({ sessionId }: { sessionId: string }) => {
  const items = useApprovals((state) => state.items)
  useEffect(() => {
    const refresh = () => void restoreApprovals()
    refresh()
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [])
  const visible = items.filter((item) => item.type !== 'x_approval' ||
    !(item.fileChange || item.fileChanges || item.command || item.webAccess) || item.session === sessionId)
  if (visible.length === 0) {
    return null
  }
  const auto = visible.filter((item): item is AutoItem => item.type === 'x_approval' && item.autoApproved === true)
  const cards = visible.filter((item) => !(item.type === 'x_approval' && item.autoApproved))
  return (
    <div className={styles.list}>
      {auto.length ? <AutoApprovedSlot items={auto} /> : null}
      {cards.map((item) => <Card key={item.id} item={item} />)}
    </div>
  )
}
