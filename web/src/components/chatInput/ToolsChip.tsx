import clsx from 'clsx'
import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import {
  countUsableTools,
  fetchTools,
  refreshTools,
  setToolsInfo,
  toolLabels,
  updateToolSettings,
  useToolsInfo,
  type ToolSettings,
  type ToolSettingsPatch,
  type ToolsInfo,
} from '../../services/tools.js'
import { useAnchoredPosition, useDismiss } from '../base/anchored.js'
import { IconToolOutline16 } from '../base/icons.js'
import { Switch } from '../base/Switch.js'
import { openSettings } from '../settings/settingsDialogState.js'
import styles from './ChatInput.module.css'
import drawer from './ToolsDrawer.module.css'

/** 抽屉里的全局工具开关：和「设置 → 工具」是同一份设置 */
const switches: { key: 'execFiles' | 'execCommand'; label: TranslationKey; hint: TranslationKey }[] = [
  { key: 'execFiles', label: 'toolsExecFiles', hint: 'toolsDrawerExecFilesHint' },
  { key: 'execCommand', label: 'toolsDrawerExecCommand', hint: 'toolsDrawerExecCommandHint' },
]

const groupLabels: Record<string, TranslationKey> = {
  files: 'toolGroupFiles',
  web: 'toolGroupWeb',
  memory: 'toolGroupMemory',
  sessions: 'toolGroupSessions',
  skills: 'toolGroupSkills',
  mcp: 'toolGroupMcp',
  vision: 'toolGroupVision',
  meta: 'toolGroupMeta',
}

/**
 * 输入框里的工具按钮：显示模型现在能用几个工具，点一下从按钮往上拉出工具抽屉。
 * 抽屉里是本次对话的开关、常用工具开关和可用工具清单；更细的设置仍在「设置 → 工具」。
 * 后端连不上时不显示；所有工具都用不了时显示 0，悬停能看到原因。
 */
export const ToolsChip = ({
  incognito,
  canExecRemote,
  execRemote,
  disabled,
}: {
  /** 隐私模式：后端按只读模式只给读的工具 */
  incognito: boolean
  /** 走外部接口、且设置里允许外部模型申请改文件和跑命令 */
  canExecRemote: boolean
  /** 本会话是否允许外部模型申请改文件和跑命令 */
  execRemote: boolean
  disabled: boolean
}) => {
  const t = useTranslate()
  const normalInfo = useToolsInfo((state) => state.info)
  const remoteBlocked = canExecRemote && !execRemote
  const mode = incognito ? 'readOnly' : normalInfo?.route === 'remote' && remoteBlocked ? 'noExecRemote' : null
  const [modeInfo, setModeInfo] = useState<{ mode: string; info: ToolsInfo | null } | null>(null)
  const info = mode ? (modeInfo?.mode === mode ? modeInfo.info : null) : normalInfo
  const [open, setOpen] = useState(false)
  const { anchorRef, floatingRef, position } = useAnchoredPosition<HTMLSpanElement, HTMLDivElement>(open, {
    side: 'top',
    align: 'start',
    offset: 8,
    maxHeight: 560,
  })
  useDismiss(open, [anchorRef, floatingRef], () => setOpen(false))

  useEffect(() => {
    void refreshTools()
    // 切回窗口时再取一次：可能在别处换了路由或模型
    const onFocus = () => void refreshTools()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [])

  useEffect(() => {
    if (!mode) {
      return
    }
    let active = true
    const show = (value: ToolsInfo | null) => {
      if (active) {
        setModeInfo({ mode, info: value })
      }
    }
    void fetchTools(mode === 'readOnly', false).then(show, () => show(null))
    return () => {
      active = false
    }
  }, [mode, normalInfo])

  if (!info) {
    return null
  }
  const count = countUsableTools(info)
  return (
    <>
      <span ref={anchorRef} className={drawer.anchor}>
        <button
          type="button"
          className={clsx(styles.toggle, count === 0 && styles.toggleMuted, open && styles.selected)}
          aria-label={t('toolsChipLabel', { count })}
          aria-haspopup="dialog"
          aria-expanded={open}
          title={info.blocked ?? undefined}
          disabled={disabled}
          onClick={() => setOpen((value) => !value)}
        >
          <IconToolOutline16 />
          <span className={styles.toggleLabel}>{t('toolsChip', { count })}</span>
        </button>
      </span>
      {open
        ? createPortal(
            <div
              ref={floatingRef}
              className={drawer.drawer}
              style={position ?? { visibility: 'hidden' }}
              role="dialog"
              aria-label={t('toolsDrawerTitle')}
            >
              <Drawer
                info={info}
                incognito={incognito}
                onMore={() => {
                  setOpen(false)
                  openSettings('tools')
                }}
              />
            </div>,
            document.body
          )
        : null}
    </>
  )
}

/** 工具设置开关：点了立刻变，后端拒绝时弹回原样并给出原因。「对话」菜单也用它。 */
export const useApplyToolSettings = () => {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const apply = async (patch: ToolSettingsPatch) => {
    const before = useToolsInfo.getState().info
    setBusy(true)
    setError(null)
    if (before) {
      setToolsInfo({ ...before, settings: { ...before.settings, ...patch } as ToolSettings })
    }
    try {
      setToolsInfo(await updateToolSettings(patch))
    } catch (failure) {
      if (before) {
        setToolsInfo(before)
      }
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }
  return { busy, error, apply }
}

const Drawer = ({ info, incognito, onMore }: { info: ToolsInfo; incognito: boolean; onMore: () => void }) => {
  const t = useTranslate()
  // 开关改的是全局设置，以 store 里的为准（模式请求拿到的 info 可能是另一份快照）
  const settings = useToolsInfo((state) => state.info?.settings) ?? info.settings
  const locked = useToolsInfo((state) => state.info?.locked) ?? info.locked
  const { busy, error, apply } = useApplyToolSettings()
  // 说明要和命令实际在哪儿跑一致：本机模式没有隔离副本，也没有「批准后才写回」
  const commandHint: TranslationKey = settings.workspace && settings.execTrustedWorkspace === settings.workspace
    ? 'toolsDrawerExecHostHint'
    : info.execBackend.supported === false ? 'toolsExecCommandHostHint' : 'toolsDrawerExecCommandHint'

  const groups = new Map<string, string[]>()
  const groupNames = new Map<string, string>()
  for (const tool of info.available) {
    const names = groups.get(tool.group) ?? []
    if (tool.groupLabel) { groupNames.set(tool.group, tool.groupLabel) }
    names.push(toolLabels[tool.name] ? t(toolLabels[tool.name]) : tool.label ?? tool.name)
    groups.set(tool.group, names)
  }

  return (
    <>
      {incognito ? <p className={drawer.notice}>{t('incognitoToolsNotice')}</p> : null}
      <section className={drawer.section}>
        <div className={drawer.heading}>{t('toolsDrawerSwitches')}</div>
        {switches.map(({ key, label, hint }) => (
          <label key={key} className={drawer.row}>
            <span className={drawer.text}>
              <span>{t(label)}</span>
              <span className={drawer.hint}>{t(locked.includes(key) ? 'toolsLocked' : key === 'execCommand' ? commandHint : hint)}</span>
            </span>
            <Switch
              checked={settings[key]}
              disabled={busy || locked.includes(key)}
              onChange={(checked) => void apply({ [key]: checked })}
            />
          </label>
        ))}
        {error ? (
          <p className={drawer.error} role="alert">
            {error}
          </p>
        ) : null}
      </section>
      <section className={drawer.section}>
        <div className={drawer.heading}>{t('toolsDrawerAvailable', { count: countUsableTools(info) })}</div>
        {info.blocked ? <p className={drawer.hint}>{info.blocked}</p> : null}
        <div className={drawer.groups}>
          {[...groups].map(([group, names]) => (
            <details key={group} className={drawer.group}>
              <summary>
                {groupLabels[group] ? t(groupLabels[group]) : groupNames.get(group) ?? group}
                <span className={drawer.count}>{names.length}</span>
              </summary>
              <p>{names.join('、')}</p>
            </details>
          ))}
        </div>
      </section>
      <button type="button" className={drawer.more} onClick={onMore}>
        {t('toolsDrawerMore')}
      </button>
    </>
  )
}
