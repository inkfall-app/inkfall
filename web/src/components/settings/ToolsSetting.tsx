import clsx from 'clsx'
import { useEffect, useState } from 'react'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import { formatSize } from '../../services/attachments.js'
import {
  clearExecEnvironment,
  execTrustedActive,
  fetchExecBackend,
  fetchExecEnvironment,
  probeExecBackend,
  refreshTools,
  setToolsInfo,
  toolLabels,
  updateToolSettings,
  useToolsInfo,
  type ExecEnvironment,
  type ExecLimitKey,
  type ToolSettings,
  type ToolSettingsPatch,
} from '../../services/tools.js'
import { Button } from '../base/Button.js'
import { Switch } from '../base/Switch.js'
import { FolderPicker } from './FolderPicker.js'
import { ToolLog } from './ToolLog.js'
import page from './SettingsPage.module.css'
import styles from './ToolsSetting.module.css'

type SwitchKey = Exclude<keyof ToolSettings, 'workspace' | 'userInstructions' | 'execLimits' | 'execTrustedWorkspace' | 'webDocHosts'>
type SwitchItem = { key: SwitchKey; label: TranslationKey; hint: TranslationKey }

// 模型能做什么
const abilitySwitches: SwitchItem[] = [
  { key: 'projectNotes', label: 'toolsProjectNotes', hint: 'toolsProjectNotesHint' },
  { key: 'web', label: 'toolsWeb', hint: 'toolsWebHint' },
  { key: 'webSearch', label: 'toolsWebSearch', hint: 'toolsWebSearchHint' },
  { key: 'execFiles', label: 'toolsExecFiles', hint: 'toolsExecFilesHint' },
  { key: 'execCommand', label: 'toolsExecCommand', hint: 'toolsExecCommandHint' },
  { key: 'archiveResults', label: 'toolsArchive', hint: 'toolsArchiveHint' },
]

// 本地模型和外部接口各能用到哪些
const scopeSwitches: SwitchItem[] = [
  { key: 'execLocal', label: 'toolsExecLocal', hint: 'toolsExecLocalHint' },
  { key: 'execLocalGrants', label: 'toolsExecLocalGrants', hint: 'toolsExecLocalGrantsHint' },
  { key: 'execAutoOffline', label: 'toolsExecAutoOffline', hint: 'toolsExecAutoOfflineHint' },
  { key: 'filesOnRemote', label: 'toolsFilesOnRemote', hint: 'toolsFilesOnRemoteHint' },
  { key: 'execOnRemote', label: 'toolsExecOnRemote', hint: 'toolsExecOnRemoteHint' },
  { key: 'memoryOnRemote', label: 'toolsMemoryOnRemote', hint: 'toolsMemoryOnRemoteHint' },
  { key: 'sessionsOnRemote', label: 'toolsSessionsOnRemote', hint: 'toolsSessionsOnRemoteHint' },
  { key: 'mcpOnRemote', label: 'toolsMcpOnRemote', hint: 'toolsMcpOnRemoteHint' },
]

const execLimitFields: { key: ExecLimitKey; label: TranslationKey; max: number }[] = [
  { key: 'callsPerTurn', label: 'toolsExecCallsPerTurn', max: 100 },
  { key: 'commandsPerTurn', label: 'toolsExecCommandsPerTurn', max: 50 },
  { key: 'commandMaxSeconds', label: 'toolsExecCommandMaxSeconds', max: 3600 },
  { key: 'turnCommandSeconds', label: 'toolsExecTurnCommandSeconds', max: 7200 },
]

const DependencyEnvironment = ({ workspace, revision, disabled }: { workspace: string; revision: number; disabled: boolean }) => {
  const t = useTranslate()
  const [environment, setEnvironment] = useState<ExecEnvironment>()
  const [error, setError] = useState<string>()
  const [confirm, setConfirm] = useState(false)
  const [clearing, setClearing] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    setEnvironment(undefined)
    setError(undefined)
    setConfirm(false)
    void fetchExecEnvironment(controller.signal).then(setEnvironment, (failure: Error) => {
      if (!controller.signal.aborted) {
        setError(failure.message)
      }
    })
    return () => controller.abort()
  }, [workspace, revision])

  const clear = async () => {
    setClearing(true)
    setError(undefined)
    try {
      setEnvironment(await clearExecEnvironment(workspace))
      setConfirm(false)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setClearing(false)
    }
  }
  const current = environment?.workspace === workspace ? environment : undefined
  const tools = current && [current.tools.venv && 'python3-venv', current.tools.pip && 'pip', current.tools.npm && 'npm']
    .filter(Boolean).join(' · ')
  return (
    <>
      <div className={styles.backend}>
        <span className={styles.hint} role="status">
          {current ? t('toolsExecEnvSize', { used: formatSize(current.sizeBytes), limit: current.maxMb }) : t('toolsExecEnv')}
        </span>
        <div className={styles.workspaceRow}>
          <Button size="s" variant="dangerOutlined" disabled={disabled || clearing || !current?.exists}
            onClick={() => confirm ? void clear() : setConfirm(true)}>
            {t(confirm ? 'toolsExecEnvConfirm' : 'toolsExecEnvClear')}
          </Button>
          {confirm ? <Button size="s" variant="outlined" disabled={clearing} onClick={() => setConfirm(false)}>{t('cancel')}</Button> : null}
        </div>
      </div>
      {current ? <p className={styles.hint}>{tools || t('toolsExecEnvNoTools')}</p> : null}
      {current && !current.tools.venv ? <p className={styles.hint}>{t('toolsExecEnvNoVenv')}</p> : null}
      {current?.packageProblem ? <p className={styles.hint}>{current.packageProblem}</p> : null}
      {current?.overLimit ? <p className={styles.error} role="status">{t('toolsExecEnvOverLimit')}</p> : null}
      {error ? <p className={styles.error} role="alert">{error}</p> : null}
    </>
  )
}

const DocHosts = ({ saved, disabled, onSave }: { saved: string[]; disabled: boolean; onSave: (hosts: string[]) => void }) => {
  const t = useTranslate()
  const text = saved.join('\n')
  const [draft, setDraft] = useState(text)
  useEffect(() => setDraft(text), [text])
  const hosts = draft.split(/\s+/).filter(Boolean)
  return (
    <details className={page.fold}>
      <summary>{t('toolsDocHosts')}</summary>
      <form onSubmit={(event) => {
        event.preventDefault()
        onSave(hosts)
      }}>
        <p id="tools-doc-hosts-hint" className={page.subWrap}>{t('toolsDocHostsHint')}</p>
        <textarea className={clsx(page.input, page.textarea)} aria-label={t('toolsDocHosts')} aria-describedby="tools-doc-hosts-hint"
          rows={6} spellCheck={false} value={draft} disabled={disabled} onChange={(event) => setDraft(event.target.value)} />
        <div className={page.actions}>
          <button type="submit" className={clsx(page.button, page.primary)} disabled={disabled || hosts.join('\n') === text}>
            {t('toolsWorkspaceSave')}
          </button>
        </div>
      </form>
    </details>
  )
}

/**
 * 工具设置：工作区文件夹、开关、当前可用的工具列表。
 * 设置存在后端，改了立即生效；工具由后端执行，这里只是看和改开关。
 */
export const ToolsSetting = () => {
  const t = useTranslate()
  const info = useToolsInfo((state) => state.info)
  const loadFailed = useToolsInfo((state) => state.failed)
  const workspace = info?.settings.workspace
  const backend = info?.execBackend
  const [draft, setDraft] = useState(workspace ?? '')
  const [limitDraft, setLimitDraft] = useState<Partial<Record<ExecLimitKey, string>>>({})
  const [busy, setBusy] = useState(false)
  const [probing, setProbing] = useState(false)
  const [confirmTrusted, setConfirmTrusted] = useState(false)
  const [envRevision, setEnvRevision] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [picking, setPicking] = useState(false)
  const [typing, setTyping] = useState(false)

  // 打开时重新取一次（路由可能刚换过）
  useEffect(() => {
    void refreshTools()
  }, [])

  useEffect(() => {
    if (!info?.settings.execCommand || !backend) {
      return
    }
    const controller = new AbortController()
    const interval = window.setInterval(() => {
      void fetchExecBackend(controller.signal).then((status) => {
        if (!controller.signal.aborted && (status.state !== backend.state || status.reason !== backend.reason)) {
          void refreshTools()
        }
      }).catch(() => {})
    }, 5000)
    return () => {
      controller.abort()
      window.clearInterval(interval)
    }
  }, [backend, info?.settings.execCommand])

  // 后端的工作区变了（首次取到、保存成功、清除）就同步到输入框
  useEffect(() => {
    if (workspace !== undefined) {
      setDraft(workspace)
    }
  }, [workspace])

  const apply = async (patch: ToolSettingsPatch) => {
    const before = info
    setBusy(true)
    setError(null)
    // 开关点了立刻变，不等后端回话；后端拒绝时弹回原样并显示原因
    const { execLimits, ...toolPatch } = patch
    if (before && !execLimits && !Object.hasOwn(patch, 'workspace') && !Object.hasOwn(patch, 'userInstructions')) {
      setToolsInfo({ ...before, settings: { ...before.settings, ...toolPatch } })
    }
    try {
      setToolsInfo(await updateToolSettings(patch))
      if (execLimits) {
        setLimitDraft({})
      }
    } catch (failure) {
      if (before) {
        setToolsInfo(before)
      }
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }

  const probe = async () => {
    setProbing(true)
    setError(null)
    try {
      const status = await probeExecBackend()
      if (status.busy) {
        setError(t('toolsExecBackendBusy'))
      }
      await refreshTools()
      setEnvRevision((value) => value + 1)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setProbing(false)
    }
  }

  if (loadFailed && !info) {
    return <p className={styles.notice}>{t('toolsLoadFailed')}</p>
  }
  if (!info) {
    return <p className={styles.notice}>{t('toolsLoading')}</p>
  }

  const locked = (key: keyof ToolSettings) => info.locked.includes(key)
  const changedLimits = execLimitFields.filter(({ key }) => !info.lockedExecLimits.includes(key) &&
    limitDraft[key] !== undefined && Number(limitDraft[key]) !== info.settings.execLimits[key])
  const workspaceChanged = draft.trim() !== info.settings.workspace
  const switchRow = ({ key, label, hint }: SwitchItem) => (
    <label key={key} className={page.row}>
      <span className={page.main}>
        <span className={page.title}>{t(label)}</span>
        <span className={page.sub} title={t(locked(key) ? 'toolsLocked' : hint)}>{t(locked(key) ? 'toolsLocked' : hint)}</span>
      </span>
      <Switch
        checked={key === 'webSearch' ? info.settings.webSearch === 'deepseek' : info.settings[key]}
        disabled={busy || probing || locked(key) || (key === 'execLocalGrants' && !info.settings.execLocal)}
        onChange={(checked) => void apply(key === 'webSearch'
          ? { webSearch: checked ? 'deepseek' : 'off' }
          : { [key]: checked })}
      />
    </label>
  )
  const trusted = execTrustedActive(info.settings)
  // Linux / macOS 没有 WSL2 隔离：命令只能直接在这台电脑上跑，或者不跑
  const isolation = backend?.supported !== false
  const hostOnly = (item: SwitchItem): SwitchItem => (!isolation && item.key === 'execCommand'
    ? { ...item, label: 'toolsExecCommandHost', hint: 'toolsExecCommandHostHint' } : item)
  const workspaceLocked = locked('workspace')

  return (
    <div className={page.page}>
      {info.blocked ? (
        <p className={page.notice} role="status">
          {t('toolsBlocked')}
          {info.blocked}
        </p>
      ) : null}

      <h3 className={page.groupTitle}>{t('toolsGroupAbilities')}</h3>
      <div className={page.group}>
        {abilitySwitches.map(hostOnly).map(switchRow)}
        {info.settings.web ? <DocHosts saved={info.settings.webDocHosts} disabled={busy} onSave={(webDocHosts) => void apply({ webDocHosts })} /> : null}
      </div>

      <h3 className={page.groupTitle}>{t('toolsWorkspace')}</h3>
      <div className={page.group}>
        <div className={page.row}>
          <span className={page.main}>
            <span className={clsx(page.title, info.settings.workspace && page.mono)}>
              {info.settings.workspace || t('toolsWorkspaceEmpty')}
            </span>
            <span className={page.sub} title={t(workspaceLocked ? 'toolsLocked' : 'toolsWorkspaceHint')}>
              {t(workspaceLocked ? 'toolsLocked' : 'toolsWorkspaceHint')}
            </span>
          </span>
          <button
            type="button"
            className={page.link}
            disabled={busy || workspaceLocked}
            aria-expanded={picking}
            onClick={() => setPicking((value) => !value)}
          >
            {t('toolsWorkspaceBrowse')}
          </button>
          <button
            type="button"
            className={page.link}
            disabled={busy || workspaceLocked}
            aria-expanded={typing}
            onClick={() => setTyping((value) => !value)}
          >
            {t('toolsWorkspaceType')}
          </button>
          {info.settings.workspace ? (
            <button
              type="button"
              className={clsx(page.link, page.danger)}
              disabled={busy || workspaceLocked}
              onClick={() => void apply({ workspace: '' })}
            >
              {t('toolsWorkspaceClear')}
            </button>
          ) : null}
        </div>
        {picking ? (
          <div className={page.detail}>
            <FolderPicker
              initial={info.settings.workspace}
              disabled={busy}
              onCancel={() => setPicking(false)}
              onPick={(path) => {
                setPicking(false)
                setDraft(path)
                void apply({ workspace: path })
              }}
            />
          </div>
        ) : null}
        {typing ? (
          <form
            className={page.formBlock}
            onSubmit={(event) => {
              event.preventDefault()
              if (workspaceChanged && !busy) {
                setTyping(false)
                void apply({ workspace: draft })
              }
            }}
          >
            <div className={page.field}>
              <input
                aria-label={t('toolsWorkspace')}
                className={clsx(page.input, page.mono)}
                value={draft}
                placeholder={t('toolsWorkspacePlaceholder', { path: /Windows/.test(navigator.userAgent) ? 'D:\\Projects\\demo' : /Macintosh/.test(navigator.userAgent) ? '/Users/me/projects/demo' : '/home/me/projects/demo' })}
                disabled={busy}
                spellCheck={false}
                autoComplete="off"
                onChange={(event) => setDraft(event.target.value)}
              />
              <button type="submit" className={clsx(page.button, page.primary)} disabled={busy || !workspaceChanged}>
                {t('toolsWorkspaceSave')}
              </button>
            </div>
          </form>
        ) : null}
      </div>

      {info.settings.execCommand ? (
        <>
          <h3 className={page.groupTitle}>{t('toolsGroupExec')}</h3>
          <div className={page.group}>
            {workspace ? (
              <div className={page.row}>
                <span className={page.main}>
                  <span className={page.title}>{t('toolsExecWhere')}</span>
                  <span className={page.sub} title={t(locked('execTrustedWorkspace') ? 'toolsLocked' : 'toolsExecTrustedHint')}>
                    {t(locked('execTrustedWorkspace') ? 'toolsLocked' : trusted ? 'toolsExecTrustedHint' : isolation ? 'toolsExecCommandHint' : 'toolsExecCommandHostHint')}
                  </span>
                </span>
                <div role="radiogroup" aria-label={t('toolsExecWhere')} className={page.segmented}>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={!trusted && !confirmTrusted}
                    className={page.segment}
                    disabled={busy || probing || locked('execTrustedWorkspace')}
                    onClick={() => {
                      setConfirmTrusted(false)
                      if (trusted) {
                        void apply({ execTrustedWorkspace: '' })
                      }
                    }}
                  >
                    {t(isolation ? 'toolsExecIsolated' : 'toolsExecHostOff')}
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={trusted || confirmTrusted}
                    className={page.segment}
                    disabled={busy || probing || locked('execTrustedWorkspace')}
                    // 切到本机前先在下面显示风险说明，确认后才提交
                    onClick={() => !trusted && setConfirmTrusted(true)}
                  >
                    {t('toolsExecOnHost')}
                  </button>
                </div>
              </div>
            ) : null}
            {workspace && confirmTrusted && !trusted ? (
              <div className={page.detail} role="alertdialog" aria-label={t('toolsExecTrusted')}>
                <p className={page.notice}>{t('toolsExecTrustedConfirm')}</p>
                <div className={page.actions}>
                  <button type="button" className={page.link} disabled={busy} onClick={() => setConfirmTrusted(false)}>
                    {t('toolsExecTrustedConfirmNo')}
                  </button>
                  <button
                    type="button"
                    className={clsx(page.button, page.primary)}
                    disabled={busy}
                    onClick={() => {
                      setConfirmTrusted(false)
                      void apply({ execTrustedWorkspace: workspace })
                    }}
                  >
                    {t('toolsExecTrustedConfirmYes')}
                  </button>
                </div>
              </div>
            ) : null}
            {backend && isolation && !trusted ? (
              <div className={page.row}>
                <span
                  className={page.dot}
                  data-tone={backend.state === 'available' ? 'ok' : backend.state === 'unavailable' ? 'bad' : undefined}
                  aria-hidden="true"
                />
                <span className={page.main}>
                  <span className={page.title} role="status">
                    {probing || backend.state === 'probing' ? t('toolsExecBackendChecking')
                      : backend.state === 'available' ? t('toolsExecBackendAvailable')
                        : backend.state === 'unavailable'
                          ? t('toolsExecBackendUnavailable', { reason: backend.reason ?? '' })
                          : t('toolsExecBackendUnchecked')}
                  </span>
                </span>
                <button type="button" className={page.link} disabled={busy || probing} onClick={() => void probe()}>
                  {t('toolsExecBackendProbe')}
                </button>
              </div>
            ) : null}
            {workspace && backend?.state === 'available' && !trusted ? (
              <div className={page.detail}>
                <DependencyEnvironment key={workspace} workspace={workspace} revision={envRevision} disabled={busy || probing} />
              </div>
            ) : null}
            <details className={page.fold}>
              <summary>{t('toolsExecAdvanced')}</summary>
              <form onSubmit={(event) => {
                event.preventDefault()
                void apply({ execLimits: Object.fromEntries(changedLimits.map(({ key }) => [key, Number(limitDraft[key])])) })
              }}>
                <p className={page.subWrap}>{t('toolsExecLimitsHint')}</p>
                {execLimitFields.map(({ key, label, max }) => {
                  const fixed = info.lockedExecLimits.includes(key)
                  return (
                    <label className={page.field} key={key}>
                      <span className={page.main}>
                        <span>{t(label)}</span>
                        <span className={page.sub}>{fixed ? t('toolsLocked') : `1–${max}`}</span>
                      </span>
                      <input
                        className={clsx(page.input, page.numberInput)}
                        type="number"
                        min={1}
                        max={max}
                        required
                        disabled={busy || fixed}
                        value={limitDraft[key] ?? info.settings.execLimits[key]}
                        onChange={(event) => setLimitDraft({ ...limitDraft, [key]: event.target.value })}
                      />
                    </label>
                  )
                })}
                <div className={page.actions}>
                  <button type="submit" className={clsx(page.button, page.primary)} disabled={busy || !changedLimits.length}>
                    {t('toolsWorkspaceSave')}
                  </button>
                </div>
              </form>
            </details>
          </div>
        </>
      ) : null}

      <h3 className={page.groupTitle}>{t('toolsGroupScope')}</h3>
      <div className={page.group}>{scopeSwitches.filter(({ key }) => isolation || key !== 'execAutoOffline').map(switchRow)}</div>
      {error ? <p className={page.error} role="alert">{error}</p> : null}

      <details className={clsx(page.fold, page.foldOuter)}>
        <summary>{t('toolsListCount', { count: info.available.length })}</summary>
        <ul className={styles.list}>
          {info.available.map((tool) => (
            <li key={tool.name} className={styles.item}>
              <span className={clsx(styles.dot, styles.on)} aria-hidden="true" />
              <span className={styles.name}>
                {toolLabels[tool.name] ? t(toolLabels[tool.name]) : tool.label ?? tool.name}
              </span>
              <span className={styles.raw}>{tool.name}</span>
            </li>
          ))}
          {info.unavailable.map((tool) => (
            <li key={tool.name} className={clsx(styles.item, styles.off)}>
              <span className={styles.dot} aria-hidden="true" />
              <span className={styles.name}>
                {toolLabels[tool.name] ? t(toolLabels[tool.name]) : tool.label ?? tool.name}
              </span>
              <span className={styles.reason}>{tool.reason}</span>
            </li>
          ))}
        </ul>
      </details>
      <details className={clsx(page.fold, page.foldOuter)}>
        <summary>{t('toolLogTitle')}</summary>
        <ToolLog />
      </details>
    </div>
  )
}

/** 给模型的说明：放在「通用 → 个人」里 */
export const UserInstructionsSetting = () => {
  const t = useTranslate()
  const info = useToolsInfo((state) => state.info)
  const saved = info?.settings.userInstructions
  const [draft, setDraft] = useState(saved ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!info) {
      void refreshTools()
    }
  }, [info])

  useEffect(() => {
    if (saved !== undefined) {
      setDraft(saved)
    }
  }, [saved])

  if (!info) {
    return null
  }
  const changed = draft !== saved

  return (
    <form
      className={page.row}
      style={{ display: 'block' }}
      onSubmit={(event) => {
        event.preventDefault()
        if (!changed || busy) {
          return
        }
        setBusy(true)
        setError(null)
        updateToolSettings({ userInstructions: draft }).then(setToolsInfo, (failure: unknown) => {
          setError(failure instanceof Error ? failure.message : String(failure))
        }).finally(() => setBusy(false))
      }}
    >
      <label className={page.title} htmlFor="tools-user-instructions">{t('toolsUserInstructions')}</label>
      <p id="tools-user-instructions-hint" className={page.subWrap}>{t('toolsUserInstructionsHint')}</p>
      <textarea
        id="tools-user-instructions"
        className={clsx(page.input, page.textarea)}
        aria-describedby="tools-user-instructions-hint"
        rows={4}
        maxLength={4000}
        value={draft}
        disabled={busy}
        onChange={(event) => setDraft(event.target.value)}
      />
      <div className={page.actions}>
        <button type="submit" className={clsx(page.button, page.primary)} disabled={busy || !changed}>
          {t('toolsWorkspaceSave')}
        </button>
      </div>
      {error ? <p className={page.error} role="alert">{error}</p> : null}
    </form>
  )
}
