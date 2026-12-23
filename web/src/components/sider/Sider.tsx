import clsx from 'clsx'
import { useEffect, useMemo, useState } from 'react'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import {
  IconDataOutline16,
  IconPanelLeftOutline16,
  IconSettingsOutline16,
  NewChatIcon,
} from '../base/icons.js'
import { setSiderCollapsed } from '../../services/settings.js'
import { groupSessions } from '../../services/chat/sessionGroups.js'
import { importLegacyHistory } from '../../services/chat/backup.js'
import { countLegacySessions } from '../../services/chat/legacyDb.js'
import { removeSession, useChatStore } from '../../services/chat/store.js'
import type { SessionSummary } from '../../services/chat/types.js'
import { useWorkbench, useWorkbenchPolling, type LlamaState } from '../../services/workbench.js'
import { hasPluginPanels, usePlugins } from '../../services/plugins.js'
import { Button } from '../base/Button.js'
import { IconButton } from '../base/IconButton.js'
import { Modal } from '../base/Modal.js'
import { showToast } from '../base/toastState.js'
import { openModelDialog } from '../model/modelDialogState.js'
import { useUpdate } from '../../services/update.js'
import { openSettings } from '../settings/settingsDialogState.js'
import { closeMobileSider, useMobileSider } from './mobileSiderState.js'
import { openPluginPanelDrawer, usePluginPanelDrawer } from './pluginPanelDrawerState.js'
import { NavIconIncognito, NavIconSupervisor } from '../base/navIcons.js'
import { showChat, showSupervisor, useMainView } from '../../services/mainView.js'
import { startNewChat } from './newChat.js'
import { SessionItem } from './SessionItem.js'
import { SessionSearch } from './SessionSearch.js'
import styles from './Sider.module.css'

const modelStateLabels: Record<LlamaState, TranslationKey> = {
  stopped: 'modelStateStopped',
  starting: 'modelStateStarting',
  running: 'modelStateRunning',
  external: 'modelStateExternal',
  stopping: 'modelStateStopping',
  error: 'modelStateError',
}

/** 独立挂载，非本地模式不会订阅工作台轮询。 */

/** 云端主管：打开右侧的主管页，再点一次回到聊天 */
const SupervisorEntry = () => {
  const t = useTranslate()
  const active = useMainView((state) => state.view === 'supervisor')
  return (
    <button
      type="button"
      className={clsx(styles.settings, styles.modelEntry, active && styles.entryActive)}
      aria-pressed={active}
      onClick={() => {
        if (active) {
          showChat()
        } else {
          showSupervisor()
        }
        closeMobileSider()
      }}
    >
      <span className={styles.settingsIcon}>
        <NavIconSupervisor />
      </span>
      <span className={styles.settingsLabel}>{t('supervisorEntry')}</span>
    </button>
  )
}

/** 有没看过的新版本时亮一个小点；在设置里看到提示后就灭 */
const SettingsEntry = () => {
  const t = useTranslate()
  const fresh = useUpdate(({ info, seen }) => info?.available === true && info.latest !== seen)
  return (
    <button
      type="button"
      className={styles.settings}
      aria-label={fresh ? `${t('settings')}: ${t('updateDot')}` : undefined}
      title={fresh ? t('updateDot') : undefined}
      onClick={() => openSettings('general')}
    >
      <span className={styles.settingsIcon}>
        <IconSettingsOutline16 />
      </span>
      <span className={styles.settingsLabel}>{t('settings')}</span>
      {fresh ? <span className={styles.modelStatusDot} data-state="external" aria-hidden="true" /> : null}
    </button>
  )
}

const ModelEntry = () => {
  const t = useTranslate()
  useWorkbenchPolling(10000)
  const state = useWorkbench((store) => store.status?.state)
  const stateLabel = t(state ? modelStateLabels[state] : 'modelStateUnknown')

  return (
    <button
      type="button"
      className={clsx(styles.settings, styles.modelEntry)}
      aria-label={`${t('modelEntry')}: ${stateLabel}`}
      title={stateLabel}
      onClick={() => {
        openModelDialog()
        closeMobileSider()
      }}
    >
      <span className={styles.settingsIcon}>
        <IconDataOutline16 />
      </span>
      <span className={styles.settingsLabel}>{t('modelEntry')}</span>
      <span className={styles.modelStatusDot} data-state={state} aria-hidden="true" />
    </button>
  )
}

/** 后端还没有会话、浏览器里有搬家前的旧会话时，提供一次性导入。 */
const LegacyImport = () => {
  const t = useTranslate()
  const empty = useChatStore((state) => state.ready && state.sessions.length === 0)
  const importing = useChatStore((state) => state.importingHistory)
  const [count, setCount] = useState(0)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!empty) {
      setCount(0)
      return
    }
    let cancelled = false
    countLegacySessions()
      .then((n) => !cancelled && setCount(n))
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [empty])

  if (!empty || count === 0) {
    return null
  }
  return (
    <div className={styles.legacyImport}>
      <div className={styles.legacyImportText}>{t('legacyHistoryFound', { count })}</div>
      <Button
        variant="outlined"
        disabled={busy || importing}
        onClick={async () => {
          setBusy(true)
          try {
            const imported = await importLegacyHistory()
            showToast({ key: 'historyImported', params: { count: imported } })
          } catch {
            showToast({ key: 'legacyHistoryImportFailed', type: 'error' })
          } finally {
            setBusy(false)
          }
        }}
      >
        {t('legacyHistoryImport')}
      </Button>
    </div>
  )
}

const PluginPanelEntry = () => {
  const t = useTranslate()
  const available = usePlugins(({ plugins, changingPanels }) =>
    plugins.some((plugin) => hasPluginPanels(plugin, changingPanels))
  )
  const open = usePluginPanelDrawer((state) => state.selected !== null)
  if (!available) {
    return null
  }
  return (
    <button
      type="button"
      className={styles.settings}
      aria-expanded={open}
      aria-controls={open ? 'plugin-panel-drawer' : undefined}
      onClick={() => {
        openPluginPanelDrawer()
        closeMobileSider()
      }}
    >
      <span className={styles.settingsIcon}><IconPanelLeftOutline16 /></span>
      <span className={styles.settingsLabel}>{t('pluginPanelList')}</span>
    </button>
  )
}

/** 展开的侧边栏：名称与收起按钮、开启新对话、按时间分组的会话列表、底部模型和设置；移动端放在抽屉里，收起按钮关闭抽屉 */
export const Sider = ({ mobile = false }: { mobile?: boolean }) => {
  const t = useTranslate()
  const sessions = useChatStore((state) => state.sessions)
  const activeId = useChatStore((state) => state.activeId)
  const [now, setNow] = useState(Date.now)
  const groups = useMemo(() => groupSessions(sessions, now, t), [sessions, now, t])
  const [deleting, setDeleting] = useState<SessionSummary | null>(null)
  const [deletePending, setDeletePending] = useState(false)

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    const refresh = () => {
      clearTimeout(timer)
      const time = Date.now()
      setNow(time)
      const midnight = new Date(time).setHours(24, 0, 0, 0)
      timer = setTimeout(refresh, midnight - time)
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        refresh()
      }
    }
    refresh()
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('focus', refresh)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('focus', refresh)
    }
  }, [])

  return (
    <div className={clsx(styles.sider, mobile && styles.mobile)} data-glass-surface="">
      <div className={styles.top}>
        <div className={styles.appName}>{t('appName')}</div>
        <IconButton
          size="m"
          icon={<IconPanelLeftOutline16 />}
          tooltip={t('collapseSiderbarButton')}
          tooltipPlacement="bottom"
          onClick={() => (mobile ? closeMobileSider() : setSiderCollapsed(true))}
        />
      </div>
      <div className={styles.newChatRow}>
        <button
          type="button"
          className={styles.newChat}
          onClick={() => {
            startNewChat(false)
            closeMobileSider()
          }}
        >
          <span className={styles.newChatIcon}>
            <NewChatIcon />
          </span>
          {t('newChat')}
        </button>
        <IconButton
          size="m"
          tone="primary"
          className={styles.newChatPrivate}
          icon={<NavIconIncognito />}
          tooltip={t('newIncognitoChat')}
          onClick={() => {
            startNewChat(true)
            closeMobileSider()
          }}
        />
      </div>
      <LegacyImport />
      <SessionSearch>
        <div className={styles.listWrap}>
          <div className={styles.list}>
            {groups.map((group) => (
              <div key={group.key} className={styles.section}>
                <div className={styles.sectionHeader}>{group.label}</div>
                {group.sessions.map((session) => (
                  <SessionItem
                    key={session.id}
                    session={session}
                    active={session.id === activeId}
                    onDelete={() => setDeleting(session)}
                  />
                ))}
              </div>
            ))}
          </div>
        </div>
      </SessionSearch>
      <PluginPanelEntry />
      <div className={clsx(styles.bottom, styles.modelBottom)}>
        <SupervisorEntry />
        <ModelEntry />
        <SettingsEntry />
      </div>
      {deleting ? (
        <Modal
          title={t('deleteSessionModalContentTitle')}
          onClose={() => {
            if (!deletePending) {
              setDeleting(null)
            }
          }}
          footer={
            <>
              <Button variant="outlined" disabled={deletePending} onClick={() => setDeleting(null)}>
                {t('cancel')}
              </Button>
              <Button
                variant="danger"
                disabled={deletePending}
                onClick={async () => {
                  setDeletePending(true)
                  try {
                    if (await removeSession(deleting.id)) {
                      setDeleting(null)
                    } else {
                      showToast({ key: 'sessionDeleteFailed', type: 'error' })
                    }
                  } finally {
                    setDeletePending(false)
                  }
                }}
              >
                {t('delete')}
              </Button>
            </>
          }
        >
          {t('deleteSessionWithFilesDescription')}
        </Modal>
      ) : null}
    </div>
  )
}

/** 移动端抽屉：浮在页面上方，点空白区域关闭。 */
export const MobileSider = () => {
  const open = useMobileSider((state) => state.open)
  if (!open) {
    return null
  }
  return (
    <>
      <div className={styles.drawerMask} onClick={closeMobileSider} />
      <div className={styles.drawer}>
        <Sider mobile />
      </div>
    </>
  )
}
