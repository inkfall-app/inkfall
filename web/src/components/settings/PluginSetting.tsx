import { useEffect, useRef, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import {
  cancelPluginStage,
  fetchPlugins,
  installPlugin,
  PluginApiError,
  pluginErrorMessages,
  setPluginEnabled,
  setPluginHookTrust,
  setPluginHooksEnabled,
  stagePluginFolder,
  stagePluginZip,
  uninstallPlugin,
  usePlugins,
  type InstalledPlugin,
  type PluginHook,
  type PluginPermission,
  type PluginMcpServer,
  type PluginProfile,
  type PluginPreview,
} from '../../services/plugins.js'
import { Button } from '../base/Button.js'
import { IconWarningOutline16 } from '../base/icons.js'
import { Modal } from '../base/Modal.js'
import { Switch } from '../base/Switch.js'
import styles from './McpSetting.module.css'
import pluginStyles from './PluginSetting.module.css'

const permissionLabels = {
  'commands:contribute': 'pluginCommandPermission',
  'profiles:contribute': 'pluginProfilePermission',
  'themes:contribute': 'pluginThemePermission',
  'mcp:configure': 'pluginMcpPermission',
  'hooks:execute': 'pluginHookExecute',
  'hooks:read-user-text': 'pluginHookReadUser',
  'hooks:read-assistant-text': 'pluginHookReadAssistant',
  'panels:contribute': 'pluginPanelPermission',
} as const satisfies Record<PluginPermission, string>

const capabilityLabels = [
  ['tools', 'pluginCapabilityTools'],
  ['thinking', 'pluginCapabilityThinking'],
  ['vision', 'pluginCapabilityVision'],
  ['search', 'pluginCapabilitySearch'],
  ['contextLength', 'pluginCapabilityContext'],
] as const

const profileSettingLabels = {
  thinking: 'pluginProfileThinking',
  request: 'pluginProfileRequest',
  sampling: 'pluginProfileSampling',
} as const

type HookConfirmation = { scope: 'global' } | { scope: 'plugin'; plugin: InstalledPlugin }

export const PluginSetting = () => {
  const t = useTranslate()
  const plugins = usePlugins((state) => state.plugins)
  const hooksEnabled = usePlugins((state) => state.hooksEnabled)
  const input = useRef<HTMLInputElement>(null)
  const zipInput = useRef<HTMLInputElement>(null)
  const lifetime = useRef<AbortController | null>(null)
  const pendingStage = useRef<PluginPreview | null>(null)
  const [preview, setPreview] = useState<PluginPreview | null>(null)
  const [hookConfirmation, setHookConfirmation] = useState<HookConfirmation | null>(null)
  const [busy, setBusy] = useState(true)
  const [errors, setErrors] = useState<string[]>([])

  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    void fetchPlugins(controller.signal).catch((error: unknown) => {
      if (!controller.signal.aborted) {
        setErrors(pluginErrorMessages(error))
      }
    }).finally(() => {
      if (!controller.signal.aborted) {
        setBusy(false)
      }
    })
    return () => {
      controller.abort()
      const stage = pendingStage.current
      pendingStage.current = null
      if (stage) {
        void cancelPluginStage(stage.stageId).catch(() => {})
      }
    }
  }, [])

  const run = async (operation: (signal: AbortSignal) => Promise<void>) => {
    const signal = lifetime.current?.signal
    if (!signal || signal.aborted || busy) {
      return
    }
    setBusy(true)
    setErrors([])
    try {
      await operation(signal)
    } catch (error) {
      if (!signal.aborted) {
        setErrors(pluginErrorMessages(error))
      }
    } finally {
      if (!signal.aborted) {
        setBusy(false)
      }
    }
  }

  const setHookTrust = (plugin: InstalledPlugin, trusted: boolean) => run(async () => {
    try {
      await setPluginHookTrust(plugin.id, plugin.fingerprint, trusted)
    } catch (error) {
      await fetchPlugins().catch(() => {})
      throw error
    }
  })

  const closeHookConfirmation = () => setHookConfirmation(null)
  const confirmHooks = () => {
    closeHookConfirmation()
    if (hookConfirmation?.scope === 'plugin') {
      void setHookTrust(hookConfirmation.plugin, true)
    } else if (hookConfirmation?.scope === 'global') {
      void run(() => setPluginHooksEnabled(true))
    }
  }

  const stage = (read: (signal: AbortSignal) => Promise<PluginPreview>) => run(async (signal) => {
    const result = await read(signal)
    if (signal.aborted) {
      await cancelPluginStage(result.stageId)
    } else {
      pendingStage.current = result
      setPreview(result)
    }
  })

  const finish = (current: PluginPreview, confirmed: boolean) => run(async (signal) => {
    // 确认请求发出后，离开页面也让它提交完成。
    pendingStage.current = null
    try {
      if (confirmed) {
        await installPlugin(current.stageId, current.isUpdate ? current.id : undefined)
      } else {
        await cancelPluginStage(current.stageId)
      }
      if (!signal.aborted) {
        setPreview(null)
      }
    } catch (error) {
      if (signal.aborted) {
        void cancelPluginStage(current.stageId).catch(() => {})
      } else if (error instanceof PluginApiError && [404, 409].includes(error.status)) {
        setPreview(null)
      } else {
        pendingStage.current = current
      }
      throw error
    }
  })

  return (
    <div className={styles.page} aria-busy={busy}>
      <section className={styles.section} aria-label={t('settingsPlugins')}>
        <div className={styles.listHeader}>
          <h3 className={styles.heading}>{t('settingsPlugins')}</h3>
          <div className={styles.actions}>
            <Button variant="outlined" size="s" disabled={busy} onClick={() => void run(fetchPlugins)}>
              {t('mcpReloadList')}
            </Button>
            <Button size="s" disabled={busy || Boolean(preview)} onClick={() => input.current?.click()}>
              {t('pluginFromFolder')}
            </Button>
            <Button size="s" disabled={busy || Boolean(preview)} onClick={() => zipInput.current?.click()}>
              {t('pluginFromZip')}
            </Button>
          </div>
          <input
            ref={input}
            type="file"
            {...{ webkitdirectory: '' }}
            hidden
            onChange={(event) => {
              const files = Array.from(event.currentTarget.files ?? [])
              event.currentTarget.value = ''
              if (files.length) {
                void stage((signal) => stagePluginFolder(files, signal))
              }
            }}
          />
          <input
            ref={zipInput}
            type="file"
            accept=".zip"
            hidden
            onChange={(event) => {
              const file = event.currentTarget.files?.[0]
              event.currentTarget.value = ''
              if (file) {
                void stage((signal) => stagePluginZip(file, signal))
              }
            }}
          />
        </div>
        <label className={styles.switchRow}>
          <span>{t('pluginHooksEnable')}</span>
          <Switch checked={hooksEnabled} disabled={busy} onChange={(enabled) => {
            if (enabled) {
              setHookConfirmation({ scope: 'global' })
            } else {
              void run(() => setPluginHooksEnabled(false))
            }
          }} />
        </label>
        {errors.length ? (
          <ul className={styles.warnings} role="alert">
            {errors.map((message, index) => <li key={index} className={styles.error}>{message}</li>)}
          </ul>
        ) : null}
        {busy ? <p className={styles.hint} role="status">{t('mcpLoading')}</p> : null}
        {preview ? (
          <PluginPreviewCard preview={preview} busy={busy} onFinish={(confirmed) => void finish(preview, confirmed)} />
        ) : null}
        {!busy && !errors.length && !plugins.length ? <p className={styles.hint}>{t('pluginEmpty')}</p> : null}
        <ul className={styles.list}>
          {plugins.map((plugin) => (
            <PluginCard
              key={plugin.id + ':' + plugin.fingerprint}
              plugin={plugin}
              busy={busy || Boolean(preview)}
              onToggle={(enabled) => void run(async () => {
                try {
                  await setPluginEnabled(plugin.id, enabled)
                } catch (error) {
                  await fetchPlugins().catch(() => {})
                  throw error
                }
              })}
              onDelete={() => void run(async () => {
                try {
                  await uninstallPlugin(plugin.id)
                } catch (error) {
                  await fetchPlugins().catch(() => {})
                  throw error
                }
              })}
              onTrust={(trusted) => {
                if (trusted) {
                  setHookConfirmation({ scope: 'plugin', plugin })
                } else {
                  void setHookTrust(plugin, false)
                }
              }}
            />
          ))}
        </ul>
      </section>
      {hookConfirmation ? (
        <Modal
          title={t(hookConfirmation.scope === 'global' ? 'pluginHooksEnable' : 'pluginHooksTrust')}
          trapFocus
          onClose={closeHookConfirmation}
          footer={
            <>
              <Button variant="outlined" onClick={closeHookConfirmation}>{t('cancel')}</Button>
              <Button disabled={busy} onClick={confirmHooks}>
                {t(hookConfirmation.scope === 'global' ? 'pluginHooksConfirmEnable' : 'pluginHooksConfirmTrust')}
              </Button>
            </>
          }
        >
          {hookConfirmation.scope === 'plugin' ? (
            <div>{t('pluginHookTrustWarning', { name: hookConfirmation.plugin.name })}</div>
          ) : null}
          <div>{t('pluginHooksWarning')}</div>
        </Modal>
      ) : null}
    </div>
  )
}

const PluginCard = ({
  plugin, busy, onToggle, onDelete, onTrust,
}: {
  plugin: InstalledPlugin
  busy: boolean
  onToggle: (enabled: boolean) => void
  onDelete: () => void
  onTrust: (trusted: boolean) => void
}) => {
  const t = useTranslate()
  const [confirm, setConfirm] = useState(false)
  return (
    <li className={styles.card}>
      <div className={styles.meta}>
        <h4 className={styles.heading}>{plugin.name}</h4>
        <span className={styles.tag}>{plugin.version}</span>
      </div>
      <code className={styles.mono}>{plugin.id}</code>
      {plugin.description ? <p className={pluginStyles.summary}>{plugin.description}</p> : null}
      <p className={pluginStyles.counts}>
        {t('pluginContributes', {
          commands: plugin.commands.length,
          profiles: plugin.profiles.length,
          themes: plugin.themes.length,
          mcp: plugin.mcpServers?.length ?? 0,
          hooks: plugin.hooks?.length ?? 0,
          panels: plugin.panels?.length ?? 0,
        })}
      </p>
      <label className={styles.switchRow}>
        <span>{t('pluginEnable')}</span>
        <Switch checked={plugin.enabled} disabled={busy} onChange={onToggle} />
      </label>
      {plugin.enabled && plugin.hooks?.length ? (
        <>
          <HookList hooks={plugin.hooks} />
          <label className={styles.switchRow}>
            <span>{t('pluginHooksTrust')}</span>
            <Switch checked={plugin.hooksTrusted} disabled={busy} onChange={onTrust} />
          </label>
        </>
      ) : null}
      <div className={styles.actions}>
        <Button variant="dangerOutlined" size="s" disabled={busy} onClick={() => {
          setConfirm(!confirm)
          if (confirm) {
            onDelete()
          }
        }}>
          {t(confirm ? 'pluginUninstallConfirm' : 'pluginUninstall')}
        </Button>
        {confirm ? (
          <Button variant="outlined" size="s" disabled={busy} onClick={() => setConfirm(false)}>
            {t('cancel')}
          </Button>
        ) : null}
      </div>
    </li>
  )
}

const PluginPreviewCard = ({
  preview, busy, onFinish,
}: {
  preview: PluginPreview
  busy: boolean
  onFinish: (confirmed: boolean) => void
}) => {
  const t = useTranslate()
  return (
    <div className={styles.card}>
      <div className={styles.meta}>
        <h4 className={styles.heading}>{preview.name}</h4>
        <span className={styles.tag}>{preview.version}</span>
      </div>
      <code className={styles.mono}>{preview.id}</code>
      <p className={styles.description}>{preview.description}</p>
      {preview.isUpdate ? (
        <p className={styles.hint}>
          {t('pluginUpdateNotice', { oldVersion: preview.oldVersion ?? '', version: preview.version })}
        </p>
      ) : <p className={styles.hint}>{t('pluginInstallDisabled')}</p>}
      <dl className={styles.preview}>
        <dt>{t('pluginPermissions')}</dt>
        <dd>
          {preview.permissions.length ? (
            <ul className={pluginStyles.items}>
              {preview.permissions.map((permission) => <li key={permission}>{t(permissionLabels[permission])}</li>)}
            </ul>
          ) : t('mcpNone')}
        </dd>
        <dt>{t('pluginCommandList')}</dt>
        <dd>
          {preview.commands.length ? (
            <ul className={pluginStyles.items}>
              {preview.commands.map(({ id, title }) => <li key={id}><code>/{preview.id}:{id}</code> {title}</li>)}
            </ul>
          ) : t('mcpNone')}
        </dd>
        {preview.profiles?.length ? (
          <>
            <dt>{t('pluginProfileList')}</dt>
            <dd>
              <ul className={pluginStyles.items}>
                {preview.profiles.map((profile) => <ProfilePreview key={profile.id} profile={profile} />)}
              </ul>
            </dd>
          </>
        ) : null}
        {preview.themes?.length ? (
          <>
            <dt>{t('pluginThemeList')}</dt>
            <dd>
              <ul className={pluginStyles.items}>
                {preview.themes.map(({ id, name }) => <li key={id}>{name}</li>)}
              </ul>
            </dd>
          </>
        ) : null}
        {preview.mcpServers?.length ? (
          <>
            <dt>{t('pluginMcpList')}</dt>
            <dd>
              <ul className={pluginStyles.items}>
                {preview.mcpServers.map((server) => <BundledMcpPreview key={server.id} server={server} />)}
              </ul>
              {preview.mcpServers.some(({ transport }) => transport === 'stdio') ? (
                <ul className={styles.warnings}>
                  <li><span aria-hidden="true"><IconWarningOutline16 /></span>{t('pluginMcpLaunchWarning')}</li>
                </ul>
              ) : <p className={styles.hint}>{t('pluginMcpEnableHint')}</p>}
            </dd>
          </>
        ) : null}
        {preview.hooks?.length ? (
          <>
            <dt>{t('pluginHookList')}</dt>
            <dd><HookList hooks={preview.hooks} /></dd>
          </>
        ) : null}
        {preview.panels?.length ? (
          <>
            <dt>{t('pluginPanelList')}</dt>
            <dd>
              <ul className={pluginStyles.items}>
                {preview.panels.map(({ id, title, entry }) => <li key={id}>{title} · <code>{entry}</code></li>)}
              </ul>
            </dd>
          </>
        ) : null}
        <dt>{t('pluginFingerprint')}</dt>
        <dd><code className={styles.mono}>{preview.fingerprint}</code></dd>
      </dl>
      <div className={styles.actions}>
        <Button variant="outlined" size="s" disabled={busy} onClick={() => onFinish(false)}>{t('cancel')}</Button>
        <Button size="s" disabled={busy} onClick={() => onFinish(true)}>{t('pluginInstallConfirm')}</Button>
      </div>
    </div>
  )
}

const HookList = ({ hooks }: { hooks: PluginHook[] }) => {
  const t = useTranslate()
  return (
    <ul className={pluginStyles.items} aria-label={t('pluginHookList')}>
      {hooks.map(({ id, event, entry }) => (
        <li key={id}>{t(event === 'beforeMessage' ? 'pluginHookBefore' : 'pluginHookAfter')} · <code>{entry}</code></li>
      ))}
    </ul>
  )
}

const BundledMcpPreview = ({ server }: { server: PluginMcpServer }) => {
  const t = useTranslate()
  const local = server.transport === 'stdio'
  const credentials = local ? server.envKeys : server.headerKeys
  return (
    <li>
      <details>
        <summary className={styles.disclosure}>{server.name} · {t(local ? 'mcpLocal' : 'mcpRemote')}</summary>
        <dl className={styles.preview}>
          <dt>{t(local ? server.file ? 'mcpActualCommand' : 'mcpWrittenCommand' : 'mcpAddress')}</dt>
          <dd>
            {local ? (
              <>
                <pre className={styles.mono}>{[server.file ?? server.command, ...(server.launchArgs ?? server.args)].join('\n')}</pre>
                {!server.file ? <p className={styles.hint}>{t('pluginMcpResolveOnEnable')}</p> : null}
              </>
            ) : <code className={styles.mono}>{server.url}</code>}
          </dd>
          {local && server.cwd ? (
            <><dt>{t('mcpWorkingDirectory')}</dt><dd><code className={styles.mono}>{server.cwd}</code></dd></>
          ) : null}
          <dt>{t('pluginMcpCredentials')}</dt>
          <dd>{credentials.join(', ') || t('mcpNone')}</dd>
        </dl>
      </details>
    </li>
  )
}

const ProfilePreview = ({ profile }: { profile: PluginProfile }) => {
  const t = useTranslate()
  const changes = capabilityLabels.flatMap(([key, label]) => {
    const value = profile.capabilities[key]
    if (value === undefined) {
      return []
    }
    const display = typeof value === 'boolean' ? t(value ? 'pluginCapabilityOn' : 'pluginCapabilityOff') : value
    return [t('pluginCapabilityChange', { capability: t(label), value: display })]
  })
  changes.push(...profile.settings.map((key) => t(profileSettingLabels[key])))
  return (
    <li>
      <code className={styles.mono}>{profile.id}</code>
      <span className={pluginStyles.sub}>{t('pluginProfileModels', { models: profile.match.join(' · ') })}</span>
      {changes.length ? <span className={pluginStyles.sub}>{changes.join(' · ')}</span> : null}
    </li>
  )
}
