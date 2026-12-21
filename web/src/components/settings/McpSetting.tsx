import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import {
  addMcpServer,
  deleteMcpServer,
  fetchMcpLogs,
  fetchMcpServers,
  previewMcpServer,
  previewMcpEnable,
  refreshMcpServer,
  stopMcpServer,
  updateMcpServer,
  updateMcpTool,
  type McpEnablePreview,
  type McpLogLine,
  type McpPreview,
  type McpRefresh,
  type McpServer,
  type McpServerInput,
  type McpServerState,
  type McpTool,
  type McpToolState,
  type McpTransport,
} from '../../services/mcp.js'
import { Button } from '../base/Button.js'
import { ErrorDetail } from '../base/ErrorDetail.js'
import { IconWarningOutline16 } from '../base/icons.js'
import { Switch } from '../base/Switch.js'
import { McpOAuthClientFields } from './McpOAuthClientFields.js'
import { McpAuthBadge, McpServerOAuth, type McpServerPoll } from './McpServerOAuth.js'
import { emptyOAuthDraft, mcpTransportLabels, oauthForAdd } from './mcpOAuth.js'
import styles from './McpSetting.module.css'

const serverStates: Record<Exclude<McpServerState, 'needs_login' | 'needs_client'>, TranslationKey> = {
  stopped: 'mcpStopped',
  connecting: 'mcpConnecting',
  ready: 'mcpReady',
  error: 'mcpConnectionFailed',
}

const toolStates: Record<McpToolState, TranslationKey> = {
  changed: 'mcpToolChanged',
  review: 'mcpToolReview',
  enabled: 'mcpToolEnabled',
  disabled: 'mcpToolDisabled',
}

const toolOrder: McpToolState[] = ['changed', 'review', 'enabled', 'disabled']

type RefreshResult = { refresh: McpRefresh; added?: boolean }
type ServerEntry = { server: McpServer; result?: RefreshResult }
type Scope = 'list' | 'add' | `server:${string}`
type Run = (operation: () => Promise<void>) => Promise<void>
type ToolPatch = Parameters<typeof updateMcpTool>[2]

const splitLines = (value: string) => value.split('\n').map((line) => line.replace(/\r$/, ''))

const parseSecrets = (text: string, transport: McpTransport) => {
  const separator = transport === 'stdio' ? '=' : ':'
  const entries: [string, string][] = []
  for (const [index, line] of splitLines(text).entries()) {
    if (!line.trim()) {
      continue
    }
    const split = line.indexOf(separator)
    const name = split < 0 ? '' : line.slice(0, split).trim()
    if (!name) {
      return { entries, invalidLine: index + 1 }
    }
    const value = line.slice(split + 1)
    entries.push([name, transport === 'http' ? value.replace(/^[ \t]+/, '') : value])
  }
  return { entries, invalidLine: null }
}

const errorMessage = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

export const McpSetting = () => {
  const t = useTranslate()
  const [entries, setEntries] = useState<ServerEntry[] | null>(null)
  const [failure, setFailure] = useState<{ scope: Scope; message: string } | null>(null)
  const [busyScope, setBusyScope] = useState<Scope | null>(null)
  const inFlight = useRef(false)
  const operationVersion = useRef(0)

  const run = useCallback(async (scope: Scope, operation: () => Promise<void>) => {
    if (inFlight.current) {
      return
    }
    inFlight.current = true
    operationVersion.current++
    setBusyScope(scope)
    setFailure(null)
    try {
      await operation()
    } catch (cause) {
      setFailure({ scope, message: errorMessage(cause) })
    } finally {
      inFlight.current = false
      setBusyScope(null)
    }
  }, [])

  const load = useCallback(
    () =>
      run('list', async () => {
        const list = await fetchMcpServers()
        setEntries((before) => {
          const results = new Map(before?.map(({ server, result }) => [server.id, result]))
          return list.map((server) => ({ server, result: results.get(server.id) }))
        })
      }),
    [run]
  )
  useEffect(() => {
    void load()
  }, [load])

  const pollServer = useCallback<McpServerPoll>(async (id, signal) => {
    if (inFlight.current) {
      return undefined
    }
    const version = operationVersion.current
    const next = (await fetchMcpServers(signal)).find((item) => item.id === id)
    if (signal.aborted || version !== operationVersion.current) {
      return undefined
    }
    if (next) {
      setEntries((list) =>
        list?.map((item) => item.server.id === id ? { ...item, server: next } : item) ?? null
      )
    }
    return next ?? null
  }, [])

  const busy = busyScope !== null
  return (
    <div className={styles.page}>
      <p className={styles.hint}>{t('mcpIntro')}</p>

      <section className={styles.section} aria-label={t('mcpServerList')}>
        <div className={styles.listHeader}>
          <h3 className={styles.heading}>{t('mcpServerList')}</h3>
          <Button variant="outlined" size="s" disabled={busy} onClick={() => void load()}>
            {t('mcpReloadList')}
          </Button>
        </div>
        {failure?.scope === 'list' ? (
          <ErrorLine message={t('mcpLoadFailed')} detail={failure.message} />
        ) : null}
        {entries === null && busyScope === 'list' ? (
          <p className={styles.hint} role="status">
            {t('mcpLoading')}
          </p>
        ) : null}
        {entries?.length === 0 ? <p className={styles.hint}>{t('mcpEmpty')}</p> : null}
        <ul className={styles.list}>
          {entries?.map(({ server, result }) => {
            const scope: Scope = `server:${server.id}`
            const updateEntry = (update: (item: ServerEntry) => ServerEntry) =>
              setEntries(
                (list) =>
                  list?.map((item) => (item.server.id === server.id ? update(item) : item)) ?? null
              )
            return (
              <ServerCard
                key={server.id}
                server={server}
                result={result}
                busy={busy}
                error={failure?.scope === scope ? failure.message : undefined}
                run={(operation) => run(scope, operation)}
                onServerChange={(next, result) =>
                  updateEntry((item) => ({
                    server: next,
                    result: result === null ? undefined : result ?? item.result,
                  }))
                }
                pollServer={pollServer}
                onToolChange={(next) =>
                  updateEntry((item) => ({
                    ...item,
                    server: {
                      ...item.server,
                      tools: item.server.tools.map((tool) =>
                        tool.name === next.name ? next : tool
                      ),
                    },
                  }))
                }
                onDelete={() =>
                  setEntries((list) => list?.filter((item) => item.server.id !== server.id) ?? null)
                }
              />
            )
          })}
        </ul>
      </section>

      <AddServer
        busy={busy}
        error={failure?.scope === 'add' ? failure.message : undefined}
        clearError={() => setFailure((current) => (current?.scope === 'add' ? null : current))}
        run={(operation) => run('add', operation)}
        onAdded={(server, refresh) =>
          setEntries((list) => [...(list ?? []), { server, result: { refresh, added: true } }])
        }
      />
    </div>
  )
}

const ErrorLine = ({ message, detail }: { message: string; detail?: string }) => (
  <p className={styles.error} role="alert">
    {message}
    {detail ? <ErrorDetail detail={detail} /> : null}
  </p>
)

const Warnings = ({ warnings }: { warnings: string[] }) =>
  warnings.length ? (
    <ul className={styles.warnings}>
      {warnings.map((warning, index) => (
        <li key={index}>
          <span aria-hidden="true">
            <IconWarningOutline16 />
          </span>
          {warning}
        </li>
      ))}
    </ul>
  ) : null

const RefreshFeedback = ({ result }: { result: RefreshResult }) => {
  const t = useTranslate()
  const { refresh, added } = result
  if (!refresh.ok) {
    return (
      <ErrorLine
        message={t(added ? 'mcpAddedOffline' : 'mcpRefreshFailed')}
        detail={refresh.error}
      />
    )
  }
  return (
    <div className={styles.section} role="status">
      <p className={styles.hint}>
        {t(added ? 'mcpAdded' : 'mcpRefreshed', { count: refresh.count })}
      </p>
      {refresh.summary?.changed.length ? (
        <Warnings
          warnings={[
            t('mcpRefreshChanged', {
              count: refresh.summary.changed.length,
              names: refresh.summary.changed.join(', '),
            }),
          ]}
        />
      ) : null}
      {refresh.summary?.added.length ? (
        <p className={styles.hint}>
          {t('mcpRefreshAdded', { count: refresh.summary.added.length })}
        </p>
      ) : null}
      {refresh.summary?.removed.length ? (
        <p className={styles.hint}>
          {t('mcpRefreshRemoved', { names: refresh.summary.removed.join(', ') })}
        </p>
      ) : null}
      {refresh.rejected.length ? (
        <Warnings
          warnings={refresh.rejected.map(({ name, reason }) => t('mcpRejected', { name, reason }))}
        />
      ) : null}
    </div>
  )
}

type ServerChange = (next: McpServer, result?: RefreshResult | null) => void

const ServerCard = ({
  server,
  result,
  busy,
  error,
  run,
  onServerChange,
  pollServer,
  onToolChange,
  onDelete,
}: {
  server: McpServer
  result?: RefreshResult
  busy: boolean
  error?: string
  run: Run
  onServerChange: ServerChange
  pollServer: McpServerPoll
  onToolChange: (next: McpTool) => void
  onDelete: () => void
}) => {
  const t = useTranslate()
  const { id, transport, status } = server
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [enablePreview, setEnablePreview] = useState<McpEnablePreview | null>(null)
  const [logs, setLogs] = useState<McpLogLine[] | null>(null)
  const [showLogs, setShowLogs] = useState(false)
  const logId = useId()
  const logRef = useRef<HTMLPreElement>(null)
  const local = transport === 'stdio'
  const owned = Boolean(server.ownerPlugin)
  const locked = Boolean(server.pluginLocked)
  const requiredKeys = local ? server.requiredEnvKeys : server.requiredHeaderKeys
  const secretKeys = local ? server.envKeys : server.headerKeys
  const { state } = status
  const connectionLabel = state === 'needs_login' || state === 'needs_client' ? null : serverStates[state]
  const transportLabel = status.transport ? mcpTransportLabels[status.transport] : local ? 'mcpLocal' : 'mcpHttp'

  useEffect(() => {
    if (!confirmDelete) {
      return
    }
    const timer = window.setTimeout(() => setConfirmDelete(false), 5000)
    return () => window.clearTimeout(timer)
  }, [confirmDelete])

  useEffect(() => {
    const panel = logRef.current
    if (panel) {
      panel.scrollTop = panel.scrollHeight
    }
  }, [logs, showLogs])

  const readLogs = async () => setLogs([...(await fetchMcpLogs(id))].sort((a, b) => a.at - b.at))
  const loadLogs = () => run(readLogs)
  const refreshTools = async () => {
    const { server: next, refresh } = await refreshMcpServer(id)
    onServerChange(next, { refresh })
    if (showLogs) {
      await readLogs()
    }
  }

  return (
    <li className={styles.card}>
      <div className={styles.meta}>
        <h4 className={styles.heading}>{server.ownerServiceName ?? server.alias}</h4>
        {owned ? <code>{server.alias}</code> : null}
        {server.ownerPlugin ? <span className={styles.tag}>{t('mcpFromPlugin', { name: server.ownerPluginName ?? server.ownerPlugin })}</span> : null}
        <span className={styles.tag}>{t(local ? 'mcpLocal' : 'mcpRemote')}</span>
        {locked ? <span className={styles.tag}>{t('mcpPluginLocked')}</span> : connectionLabel ? (
          <span className={state === 'error' ? styles.error : undefined}>
            {t(connectionLabel)}
          </span>
        ) : null}
        {!local ? <McpAuthBadge status={status} /> : null}
      </div>
      <div className={styles.meta}>
        <span>{t(transportLabel)}</span>
        {status.state === 'ready' && status.serverInfo ? (
          <span>
            {status.serverInfo.name} {status.serverInfo.version}
          </span>
        ) : null}
        {status.state === 'ready' && status.protocolVersion ? (
          <span>
            {status.protocolVersion}{' '}
            {status.era ? t(status.era === 'modern' ? 'mcpModern' : 'mcpLegacy') : null}
          </span>
        ) : null}
      </div>

      <code className={styles.mono}>
        {local
          ? [
              server.command,
              ...server.args.map((arg) => (/\s/.test(arg) ? '"' + arg + '"' : arg)),
            ].join(' ')
          : server.url.split(/[?#]/, 1)[0]}
      </code>
      {local && server.cwd ? (
        <p className={styles.hint}>{t('mcpWorkingDirectoryValue', { path: server.cwd })}</p>
      ) : null}
      {requiredKeys?.length ? (
        <p className={styles.hint}>{t('pluginMcpCredentials')} · {requiredKeys.join(', ')}</p>
      ) : null}
      {secretKeys.length ? (
        <p className={styles.hint}>
          {t(local ? 'mcpEnvSet' : 'mcpHeadersSet', {
            names: secretKeys.map((name) => t('mcpSecretSet', { name })).join(', '),
          })}
        </p>
      ) : null}
      {status.error && (local || status.error !== status.authError) ? (
        <ErrorLine message={status.error} />
      ) : null}
      <Warnings warnings={status.warnings} />

      <label className={styles.switchRow}>
        <span>{t('mcpEnableServer')}</span>
        <Switch
          checked={server.enabled}
          disabled={busy || locked || Boolean(enablePreview)}
          onChange={(enabled) =>
            void run(async () => {
              if (enabled && owned) {
                setEnablePreview(await previewMcpEnable(id))
              } else {
                onServerChange(await updateMcpServer(id, { enabled }), null)
              }
            })
          }
        />
      </label>
      {enablePreview && !locked && !server.enabled ? (
        <div className={styles.panel}>
          <PreviewDetails preview={enablePreview} />
          <div className={styles.actions}>
            <Button size="s" disabled={busy} onClick={() => void run(async () => {
              setEnablePreview(null)
              onServerChange(await updateMcpServer(id, { enabled: true, previewToken: enablePreview.previewToken }), null)
              await refreshTools()
            })}>
              {t('mcpConfirmEnable')}
            </Button>
            <Button variant="outlined" size="s" disabled={busy} onClick={() => setEnablePreview(null)}>
              {t('cancel')}
            </Button>
          </div>
        </div>
      ) : null}
      <label className={styles.switchRow}>
        <span className={styles.field}>
          <span>{t('mcpOnRemote')}</span>
          <span className={styles.hint}>{t('mcpOnRemoteHint')}</span>
        </span>
        <Switch
          checked={server.onRemote}
          disabled={busy || locked || Boolean(enablePreview)}
          onChange={(onRemote) =>
            void run(async () => onServerChange(await updateMcpServer(id, { onRemote })))
          }
        />
      </label>

      <div className={styles.actions}>
        <Button
          variant="outlined"
          size="s"
          disabled={busy || locked || (owned && !server.enabled)}
          onClick={() => void run(refreshTools)}
        >
          {t('mcpRefreshTools')}
        </Button>
        {status.state === 'ready' ? (
          <Button
            variant="outlined"
            size="s"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                onServerChange(await stopMcpServer(id))
                if (showLogs) {
                  await readLogs()
                }
              })
            }
          >
            {t('mcpDisconnect')}
          </Button>
        ) : null}
        <Button
          variant="outlined"
          size="s"
          aria-expanded={showLogs}
          aria-controls={showLogs ? logId : undefined}
          disabled={busy}
          onClick={() => {
            setShowLogs(!showLogs)
            if (!showLogs) {
              void loadLogs()
            }
          }}
        >
          {t('mcpLogs')}
        </Button>
        {owned ? <p className={styles.hint}>{t('mcpPluginOwned')}</p> : (
          <>
            <Button
              variant="dangerOutlined"
              size="s"
              disabled={busy}
              onClick={() => {
                if (!confirmDelete) {
                  setConfirmDelete(true)
                  return
                }
                setConfirmDelete(false)
                void run(async () => {
                  await deleteMcpServer(id)
                  onDelete()
                })
              }}
            >
              {t(confirmDelete ? 'mcpDeleteConfirm' : 'delete')}
            </Button>
            {confirmDelete ? (
              <Button variant="outlined" size="s" onClick={() => setConfirmDelete(false)}>
                {t('cancel')}
              </Button>
            ) : null}
          </>
        )}
      </div>

      {result && !locked ? <RefreshFeedback result={result} /> : null}
      {error !== undefined ? <ErrorLine message={error} /> : null}
      {showLogs ? (
        <div id={logId} className={styles.panel}>
          <div className={styles.actions}>
            <Button variant="outlined" size="s" disabled={busy} onClick={() => void loadLogs()}>
              {t('mcpReloadLogs')}
            </Button>
          </div>
          {logs === null ? (
            busy ? (
              <p className={styles.hint} role="status">
                {t('mcpLoading')}
              </p>
            ) : null
          ) : logs.length ? (
            <pre
              ref={logRef}
              className={`${styles.mono} ${styles.log}`}
              tabIndex={0}
              aria-label={t('mcpLogs')}
            >
              {logs
                .map(
                  ({ at, stream, text }) =>
                    `${new Date(at).toLocaleTimeString('en-GB', { hour12: false })} ${stream} ${text}`
                )
                .join('\n')}
            </pre>
          ) : (
            <p className={styles.hint}>{t('mcpNoLogs')}</p>
          )}
        </div>
      ) : null}

      {!locked && (!owned || requiredKeys?.length) ? (
        <SecretEditor server={server} busy={busy || Boolean(enablePreview)} run={run} onServerChange={onServerChange} />
      ) : null}
      {!local && !locked ? (
        <McpServerOAuth
          server={server}
          busy={busy || Boolean(enablePreview)}
          run={run}
          onServerChange={(next) => onServerChange(next, null)}
          pollServer={pollServer}
        />
      ) : null}

      {!locked && server.tools.length ? (
        <ul className={styles.list}>
          {[...server.tools]
            .sort((a, b) => toolOrder.indexOf(a.state) - toolOrder.indexOf(b.state))
            .map((tool) => (
              <ToolRow
                key={tool.name}
                tool={tool}
                busy={busy}
                onUpdate={(patch) =>
                  run(async () => onToolChange(await updateMcpTool(id, tool.name, patch)))
                }
              />
            ))}
        </ul>
      ) : null}
    </li>
  )
}

const SecretEditor = ({
  server,
  busy,
  run,
  onServerChange,
}: {
  server: McpServer
  busy: boolean
  run: Run
  onServerChange: ServerChange
}) => {
  const t = useTranslate()
  const [draft, setDraft] = useState('')
  const local = server.transport === 'stdio'
  const label = t(local ? 'mcpUpdateEnv' : 'mcpUpdateHeaders')

  return (
    <details>
      <summary className={styles.disclosure}>{label}</summary>
      <form
        className={styles.panel}
        onSubmit={(event) => {
          event.preventDefault()
          void run(async () => {
            const { entries, invalidLine } = parseSecrets(draft, server.transport)
            if (invalidLine !== null) {
              throw new Error(
                t(local ? 'mcpBadEnvLine' : 'mcpBadHeaderLine', { line: invalidLine })
              )
            }
            const patch = Object.fromEntries(
              entries.map(([name, value]) => [name, value === '' ? null : value])
            )
            onServerChange(
              await updateMcpServer(server.id, local ? { env: patch } : { headers: patch })
            )
            setDraft('')
          })
        }}
      >
        <label className={styles.field}>
          <span className={styles.hint}>
            {t(local ? 'mcpUpdateEnvHint' : 'mcpUpdateHeadersHint')}
          </span>
          <textarea
            className={styles.input}
            rows={3}
            aria-label={label}
            autoComplete="off"
            spellCheck={false}
            value={draft}
            disabled={busy}
            onChange={(event) => setDraft(event.target.value)}
          />
        </label>
        <div className={styles.actions}>
          <Button type="submit" size="s" disabled={busy || !draft.trim()}>
            {t('mcpSaveSecrets')}
          </Button>
        </div>
      </form>
    </details>
  )
}

const ToolDetails = ({
  description,
  inputSchema,
  heading,
}: {
  description: string
  inputSchema: unknown
  heading?: string
}) => {
  const t = useTranslate()
  const [expanded, setExpanded] = useState(false)
  const descriptionId = useId()
  return (
    <div className={styles.section}>
      {heading ? <h5 className={styles.heading}>{heading}</h5> : null}
      <div className={styles.description}>
        <div className={styles.hint}>{t('mcpExternalDescription')}</div>
        <p
          id={descriptionId}
          className={
            expanded ? styles.descriptionText : `${styles.descriptionText} ${styles.clamped}`
          }
        >
          {description || t('mcpNoDescription')}
        </p>
        {description.length > 160 || description.split('\n').length > 4 ? (
          <button
            type="button"
            className={styles.link}
            aria-expanded={expanded}
            aria-controls={descriptionId}
            onClick={() => setExpanded(!expanded)}
          >
            {t(expanded ? 'mcpCollapse' : 'mcpExpand')}
          </button>
        ) : null}
      </div>
      <details>
        <summary className={styles.disclosure}>{t('mcpSchema')}</summary>
        <pre className={styles.mono}>{JSON.stringify(inputSchema, null, 2)}</pre>
      </details>
    </div>
  )
}

const ToolRow = ({
  tool,
  busy,
  onUpdate,
}: {
  tool: McpTool
  busy: boolean
  onUpdate: (patch: ToolPatch) => Promise<void>
}) => {
  const t = useTranslate()
  const [approvalPrompt, setApprovalPrompt] = useState<McpTool | null>(null)
  const { state, previous } = tool
  const changed = state === 'changed'

  return (
    <li className={styles.tool}>
      <div className={styles.meta}>
        <code className={styles.mono}>{tool.name}</code>
        {tool.title ? <span>{tool.title}</span> : null}
        <span className={styles.tag}>{t(toolStates[state])}</span>
      </div>
      <div className={changed && previous ? styles.comparison : undefined}>
        {changed && previous ? (
          <ToolDetails
            heading={t('mcpPrevious')}
            description={previous.description}
            inputSchema={previous.inputSchema}
          />
        ) : null}
        <ToolDetails
          heading={changed ? t('mcpCurrent') : undefined}
          description={tool.description}
          inputSchema={tool.inputSchema}
        />
      </div>

      <div className={styles.actions}>
        {state !== 'enabled' ? (
          <Button
            variant="primary"
            size="s"
            disabled={busy}
            onClick={() => void onUpdate({ state: 'enabled' })}
          >
            {t(changed ? 'mcpAcceptChange' : 'mcpEnableTool')}
          </Button>
        ) : null}
        {state !== 'disabled' ? (
          <Button
            variant="outlined"
            size="s"
            disabled={busy}
            onClick={() => void onUpdate({ state: 'disabled' })}
          >
            {t(
              changed ? 'mcpKeepDisabled' : state === 'review' ? 'mcpDeclineTool' : 'mcpDisableTool'
            )}
          </Button>
        ) : null}
        {state === 'enabled' ? (
          <label className={styles.approvalSwitch}>
            <Switch
              checked={tool.approval === 'ask'}
              disabled={busy || approvalPrompt === tool}
              onChange={(ask) => {
                if (ask) {
                  void onUpdate({ approval: 'ask' })
                } else {
                  setApprovalPrompt(tool)
                }
              }}
            />
            {t('mcpAskEachTime')}
          </label>
        ) : null}
      </div>
      {state === 'enabled' && approvalPrompt === tool ? (
        <div className={styles.panel}>
          <p className={styles.hint} role="status">
            {t('mcpAlwaysConfirm')}
          </p>
          <div className={styles.actions}>
            <Button
              variant="primary"
              size="s"
              disabled={busy}
              onClick={() => {
                setApprovalPrompt(null)
                void onUpdate({ approval: 'always' })
              }}
            >
              {t('confirm')}
            </Button>
            <Button variant="outlined" size="s" onClick={() => setApprovalPrompt(null)}>
              {t('cancel')}
            </Button>
          </div>
        </div>
      ) : null}
    </li>
  )
}

const emptyDraft = {
  transport: 'stdio' as McpTransport,
  alias: '',
  command: '',
  args: '',
  cwd: '',
  env: '',
  url: '',
  headers: '',
}

type DraftField = {
  key: Exclude<keyof typeof emptyDraft, 'transport'>
  label: TranslationKey
  hint?: TranslationKey
  placeholder?: TranslationKey
  rows?: number
  required?: boolean
}

const aliasField: DraftField = {
  key: 'alias',
  label: 'mcpAlias',
  hint: 'mcpAliasHint',
  required: true,
}
const fields: Record<McpTransport, DraftField[]> = {
  stdio: [
    aliasField,
    { key: 'command', label: 'mcpCommand', placeholder: 'mcpCommandExample', required: true },
    { key: 'args', label: 'mcpArguments', hint: 'mcpArgumentsHint', rows: 3 },
    { key: 'cwd', label: 'mcpWorkingDirectoryOptional' },
    { key: 'env', label: 'mcpEnvOptional', hint: 'mcpEnvHint', rows: 3 },
  ],
  http: [
    aliasField,
    { key: 'url', label: 'mcpAddress', hint: 'mcpAddressHint', required: true },
    { key: 'headers', label: 'mcpHeadersOptional', hint: 'mcpHeadersHint', rows: 3 },
  ],
}

const AddServer = ({
  busy,
  error,
  run,
  clearError,
  onAdded,
}: {
  busy: boolean
  error?: string
  run: Run
  clearError: () => void
  onAdded: (server: McpServer, result: McpRefresh) => void
}) => {
  const t = useTranslate()
  const [draft, setDraft] = useState(emptyDraft)
  const [oauthDraft, setOAuthDraft] = useState(emptyOAuthDraft)
  const [confirmation, setConfirmation] = useState<{
    input: McpServerInput
    preview: McpPreview
  } | null>(null)
  const transportId = useId()
  // 平时只露一个按钮，点开才显示表单；添加成功后自动收起
  const [open, setOpen] = useState(false)

  const requestPreview = async () => {
    const transport = draft.transport
    const local = transport === 'stdio'
    const { entries, invalidLine } = parseSecrets(local ? draft.env : draft.headers, transport)
    if (invalidLine !== null) {
      throw new Error(t(local ? 'mcpBadEnvLine' : 'mcpBadHeaderLine', { line: invalidLine }))
    }
    if (!local && oauthDraft.clientSecret && !oauthDraft.clientId.trim()) {
      throw new Error(t('mcpOAuthSecretNeedsClient'))
    }
    const secrets = entries.length ? Object.fromEntries(entries) : undefined
    const alias = draft.alias.trim()
    const input: McpServerInput =
      transport === 'stdio'
        ? {
            alias,
            transport,
            command: draft.command.trim(),
            args: splitLines(draft.args).filter((line) => line !== ''),
            cwd: draft.cwd.trim() || undefined,
            env: secrets,
          }
        : { alias, transport, url: draft.url.trim(), headers: secrets }
    const preview = await previewMcpServer(input)
    setConfirmation({
      input: input.transport === 'http' ? { ...input, oauth: oauthForAdd(oauthDraft) } : input,
      preview,
    })
  }

  if (!open) {
    return (
      <section className={styles.add}>
        <div>
          <Button variant="outlined" size="m" onClick={() => setOpen(true)}>
            ＋ {t('mcpAddServer')}
          </Button>
        </div>
      </section>
    )
  }

  return (
    <section className={styles.add}>
      <div className={styles.listHeader}>
        <h3 className={styles.heading}>{t('mcpAddServer')}</h3>
        <button
          type="button"
          className={styles.link}
          disabled={busy}
          onClick={() => {
            setOpen(false)
            setConfirmation(null)
            clearError()
          }}
        >
          {t('mcpAddCollapse')}
        </button>
      </div>
      {confirmation ? (
        <div className={styles.section}>
          <PreviewDetails preview={confirmation.preview} input={confirmation.input} />
          {error !== undefined ? <ErrorLine message={error} /> : null}
          <div className={styles.actions}>
            <Button
              variant="primary"
              size="m"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const { server, refresh } = await addMcpServer(confirmation.input)
                  onAdded(server, refresh)
                  setConfirmation(null)
                  setDraft(emptyDraft)
                  setOAuthDraft(emptyOAuthDraft)
                  setOpen(false)
                })
              }
            >
              {t('mcpConfirmAdd')}
            </Button>
            <Button
              variant="outlined"
              size="m"
              disabled={busy}
              onClick={() => {
                setConfirmation(null)
                clearError()
              }}
            >
              {t('mcpBackToForm')}
            </Button>
          </div>
        </div>
      ) : (
        <form
          className={styles.section}
          onSubmit={(event) => {
            event.preventDefault()
            void run(requestPreview)
          }}
        >
          <fieldset className={styles.transport} disabled={busy}>
            <legend>{t('mcpTransport')}</legend>
            <div className={styles.actions}>
              {(['stdio', 'http'] as const).map((transport) => (
                <label className={styles.radio} key={transport}>
                  <input
                    type="radio"
                    name={transportId}
                    checked={draft.transport === transport}
                    onChange={() => setDraft((before) => ({ ...before, transport }))}
                  />
                  {t(transport === 'stdio' ? 'mcpLocalOption' : 'mcpRemoteOption')}
                </label>
              ))}
            </div>
          </fieldset>
          {fields[draft.transport].map(({ key, label, hint, placeholder, rows, required }) => (
            <label className={styles.field} key={key}>
              <span>{t(label)}</span>
              {hint ? <span className={styles.hint}>{t(hint)}</span> : null}
              {rows ? (
                <textarea
                  className={styles.input}
                  rows={rows}
                  value={draft[key]}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busy}
                  onChange={(event) => setDraft({ ...draft, [key]: event.target.value })}
                />
              ) : (
                <input
                  className={styles.input}
                  value={draft[key]}
                  placeholder={placeholder ? t(placeholder) : undefined}
                  required={required}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busy}
                  onChange={(event) => setDraft({ ...draft, [key]: event.target.value })}
                />
              )}
            </label>
          ))}
          {draft.transport === 'http' ? (
            <details>
              <summary className={styles.disclosure}>{t('mcpOAuthOptional')}</summary>
              <div className={styles.panel}>
                <McpOAuthClientFields draft={oauthDraft} disabled={busy} onChange={setOAuthDraft} />
              </div>
            </details>
          ) : null}
          {error !== undefined ? <ErrorLine message={error} /> : null}
          <div className={styles.actions}>
            <Button type="submit" size="m" disabled={busy}>
              {t('mcpPreview')}
            </Button>
          </div>
        </form>
      )}
    </section>
  )
}

const PreviewDetails = ({ preview, input }: { preview: McpPreview; input?: McpServerInput }) => {
  const oauth = input?.transport === 'http' ? input.oauth : undefined
  const t = useTranslate()
  return (
    <>
      <dl className={styles.preview}>
        {preview.transport === 'stdio' ? (
          <>
            <dt>{t('mcpWrittenCommand')}</dt>
            <dd>
              <pre className={styles.mono}>{preview.display}</pre>
            </dd>
            <dt>{t('mcpActualCommand')}</dt>
            <dd>
              <pre className={styles.mono}>{[preview.file, ...preview.args].join('\n')}</pre>
            </dd>
            <dt>{t('mcpWorkingDirectory')}</dt>
            <dd>
              <code className={styles.mono}>{preview.cwd || t('mcpNone')}</code>
            </dd>
            <dt>{t('mcpPreviewEnv')}</dt>
            <dd>{preview.envKeys.join(', ') || t('mcpNone')}</dd>
          </>
        ) : (
          <>
            <dt>{t('mcpAddress')}</dt>
            <dd>
              <code className={styles.mono}>{preview.url}</code>
            </dd>
            <dt>{t('mcpPreviewHeaders')}</dt>
            <dd>{preview.headerKeys.join(', ') || t('mcpNone')}</dd>
            {input ? (
              <>
                <dt>{t('mcpOAuthClientId')}</dt>
                <dd>{t(oauth?.clientId ? 'mcpOAuthWillSave' : 'mcpOAuthWillNotSave')}</dd>
                <dt>{t('mcpOAuthClientSecret')}</dt>
                <dd>{t(oauth?.clientSecret ? 'mcpOAuthWillSave' : 'mcpOAuthWillNotSave')}</dd>
              </>
            ) : null}
          </>
        )}
      </dl>
      <Warnings warnings={preview.warnings} />
    </>
  )
}
