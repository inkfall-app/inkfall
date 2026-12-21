import clsx from 'clsx'
import { useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import { RELEASE_OFF, useRelease } from '../../services/release.js'
import { setSearch, updateSessionExecRemote, useSettings } from '../../services/settings.js'
import { useToolsInfo } from '../../services/tools.js'
import { useAnchoredPosition, useDismiss } from '../base/anchored.js'
import { IconSlidersOutline16 } from '../base/icons.js'
import { Switch } from '../base/Switch.js'
import { showToast } from '../base/toastState.js'
import { ReleaseDialog } from './ReleaseDialog.js'
import { useApplyToolSettings } from './ToolsChip.js'
import styles from './ChatInput.module.css'
import drawer from './ToolsDrawer.module.css'

/** 联网相关的工具开关：改的是全局设置，菜单里写明对所有对话生效 */
const webSwitches: { key: 'web' | 'webSearch'; label: TranslationKey; hint: TranslationKey }[] = [
  { key: 'web', label: 'toolsWeb', hint: 'toolsDrawerWebHint' },
  { key: 'webSearch', label: 'toolsWebSearch', hint: 'toolsWebSearchHint' },
]

/**
 * 输入框里的「对话」按钮：这段对话怎么跑——放手模式、联网、外部模型改文件。
 * 按钮文字随放手状态变化，不打开也能看出来。
 */
export const SessionChip = ({
  sessionId,
  incognito,
  canSearch,
  canExecRemote,
  execRemote,
  disabled,
}: {
  sessionId: string | null
  incognito: boolean
  /** 模型档案声明了自带搜索能力 */
  canSearch: boolean
  /** 走外部接口、且设置里允许外部模型申请改文件和跑命令 */
  canExecRemote: boolean
  /** 本会话是否允许外部模型申请改文件和跑命令 */
  execRemote: boolean
  disabled: boolean
}) => {
  const t = useTranslate()
  const info = useToolsInfo((state) => state.info)
  const search = useSettings((state) => state.search)
  const release = useRelease((state) => (sessionId === null ? undefined : state.bySession[sessionId])) ?? RELEASE_OFF
  const { busy, error, apply } = useApplyToolSettings()
  const [open, setOpen] = useState(false)
  // 放手弹窗放在菜单外面：点弹窗时菜单会关掉
  const [releasing, setReleasing] = useState(false)
  const [changingMode, setChangingMode] = useState(false)
  const { anchorRef, floatingRef, position } = useAnchoredPosition<HTMLSpanElement, HTMLDivElement>(open, {
    side: 'top',
    align: 'start',
    offset: 8,
    maxHeight: 560,
  })
  useDismiss(open, [anchorRef, floatingRef], () => setOpen(false))

  if (!info) {
    return null
  }
  const { settings, locked } = info
  // 放手模式：这段对话能改文件或跑命令时才提供（设计 2026-12-18-放手模式）
  const canRelease = !incognito && sessionId !== null && Boolean(settings.workspace) &&
    (settings.execFiles || settings.execCommand) &&
    (info.route === 'direct' ? settings.execLocal : canExecRemote && execRemote)
  const paused = release.active && release.paused !== null && !release.trustOutside
  const label = !release.active ? t('sessionChip') : paused ? t('sessionChipPaused') : t('sessionChipRelease')

  return (
    <>
      <span ref={anchorRef} className={drawer.anchor}>
        <button
          type="button"
          className={clsx(styles.toggle, (open || release.active) && styles.selected, paused && styles.toggleWarning)}
          aria-label={label}
          aria-haspopup="dialog"
          aria-expanded={open}
          disabled={disabled}
          onClick={() => setOpen((value) => !value)}
        >
          <IconSlidersOutline16 />
          <span className={styles.toggleLabel}>{label}</span>
        </button>
      </span>
      {open
        ? createPortal(
            <div
              ref={floatingRef}
              className={drawer.drawer}
              style={position ?? { visibility: 'hidden' }}
              role="dialog"
              aria-label={t('sessionMenuTitle')}
            >
              {canRelease || canSearch || (canExecRemote && !incognito) ? (
                <section className={drawer.section}>
                  <div className={drawer.heading}>{t('toolsDrawerSession')}</div>
                  {canRelease ? (
                    <button
                      type="button"
                      className={clsx(drawer.row, drawer.rowButton)}
                      disabled={release.active}
                      onClick={() => {
                        setOpen(false)
                        setReleasing(true)
                      }}
                    >
                      <span className={drawer.text}>
                        <span>{t('releaseRow')}</span>
                        <span className={drawer.hint}>
                          {t(release.active ? 'releaseRowActiveHint' : 'releaseRowHint')}
                        </span>
                      </span>
                      <span className={drawer.hint}>
                        {t(!release.active ? 'releaseRowOff' : paused ? 'releaseRowPaused' : 'releaseRowOn')}
                      </span>
                    </button>
                  ) : null}
                  {canSearch ? (
                    <label className={drawer.row}>
                      <span className={drawer.text}>
                        <span>{t('search')}</span>
                        <span className={drawer.hint}>{t('toolsDrawerSearchHint')}</span>
                      </span>
                      <Switch checked={search} onChange={setSearch} />
                    </label>
                  ) : null}
                  {canExecRemote && !incognito ? (
                    <label className={drawer.row}>
                      <span className={drawer.text}>
                        <span>{t('execRemoteSwitch')}</span>
                        <span className={drawer.hint}>{t('toolsDrawerExecRemoteHint')}</span>
                      </span>
                      <Switch
                        checked={execRemote}
                        disabled={changingMode}
                        onChange={(checked) => {
                          setChangingMode(true)
                          void updateSessionExecRemote(sessionId, checked)
                            .catch(() => showToast({ key: 'execRemoteUpdateFailed' }))
                            .finally(() => setChangingMode(false))
                        }}
                      />
                    </label>
                  ) : null}
                </section>
              ) : null}
              <section className={drawer.section}>
                <div className={drawer.heading}>{t('sessionMenuWeb')}</div>
                {webSwitches.map(({ key, label: name, hint }) => (
                  <label key={key} className={drawer.row}>
                    <span className={drawer.text}>
                      <span>{t(name)}</span>
                      <span className={drawer.hint}>{t(locked.includes(key) ? 'toolsLocked' : hint)}</span>
                    </span>
                    <Switch
                      checked={key === 'webSearch' ? settings.webSearch === 'deepseek' : settings.web}
                      disabled={busy || locked.includes(key)}
                      onChange={(checked) =>
                        void apply(key === 'webSearch' ? { webSearch: checked ? 'deepseek' : 'off' } : { web: checked })
                      }
                    />
                  </label>
                ))}
                {error ? (
                  <p className={drawer.error} role="alert">
                    {error}
                  </p>
                ) : null}
              </section>
            </div>,
            document.body
          )
        : null}
      {releasing && sessionId !== null ? <ReleaseDialog sessionId={sessionId} onClose={() => setReleasing(false)} /> : null}
    </>
  )
}
