import clsx from 'clsx'
import { useRef, useState, type ReactNode } from 'react'
import {
  IconDownloadOutline16,
  IconUploadOutline14,
} from '../base/icons.js'
import {
  NavIconData,
  NavIconDiagnostics,
  NavIconGeneral,
  NavIconLocal,
  NavIconMcp,
  NavIconMemory,
  NavIconPlugins,
  NavIconRemote,
  NavIconSkills,
  NavIconTools,
} from '../base/navIcons.js'
import {
  BackupError,
  clearHistory,
  exportHistory,
  importHistory,
} from '../../services/chat/backup.js'
import { useChatStore } from '../../services/chat/store.js'
import { ErrorDetail } from '../base/ErrorDetail.js'
import { greetingText } from '../../services/greeting.js'
import {
  setLocale,
  setUserName,
  useSettings,
} from '../../services/settings.js'
import { useTranslate, type TranslationKey, type TranslationMessage } from '../../i18n/index.js'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { Select } from '../base/Select.js'
import { showToast } from '../base/toastState.js'
import { closeSettings, useSettingsDialog, type SettingsSection } from './settingsDialogState.js'
import { AppearanceSetting } from './AppearanceSetting.js'
import appearanceStyles from './AppearanceSetting.module.css'
import { ToolsSetting, UserInstructionsSetting } from './ToolsSetting.js'
import { McpSetting } from './McpSetting.js'
import { PluginSetting } from './PluginSetting.js'
import { MemorySetting } from './MemorySetting.js'
import { SkillSetting } from './SkillSetting.js'
import { RemoteSetting } from './RemoteSetting.js'
import { LocalModelsSetting } from './LocalModelsSetting.js'
import { DiagnosticsSetting } from './DiagnosticsSetting.js'
import { UpdateSetting } from './UpdateSetting.js'
import { useUpdate } from '../../services/update.js'
import styles from './Settings.module.css'

/**
 * 设置弹窗：分「通用设置」（主题、语言、朗读音色、位置）与「数据管理」（API Key、导入、导出、删除）。
 * 桌面端为居中弹窗、左侧导航；移动端为底部弹层、导航横排在内容上方
 */
export const SettingsDialog = ({ onRerunSetup }: { onRerunSetup: () => void }) => {
  const open = useSettingsDialog((state) => state.open)
  return open ? <SettingsContent onRerunSetup={onRerunSetup} /> : null
}

const sections: { value: SettingsSection; label: TranslationKey; icon: ReactNode }[] = [
  {
    value: 'general',
    label: 'settingDialogAsideGeneralOptionLabel',
    icon: <NavIconGeneral />,
  },
  { value: 'remote', label: 'settingsRemote', icon: <NavIconRemote /> },
  { value: 'local', label: 'setupLocalSettings', icon: <NavIconLocal /> },
  { value: 'tools', label: 'settingsTools', icon: <NavIconTools /> },
  { value: 'mcp', label: 'settingsMcp', icon: <NavIconMcp /> },
  { value: 'plugins', label: 'settingsPlugins', icon: <NavIconPlugins /> },
  { value: 'memory', label: 'settingsMemory', icon: <NavIconMemory /> },
  { value: 'skills', label: 'settingsSkills', icon: <NavIconSkills /> },
  { value: 'data', label: 'settingDialogAsideDataOptionLabel', icon: <NavIconData /> },
  { value: 'diagnostics', label: 'settingsDiagnostics', icon: <NavIconDiagnostics /> },
]

const SettingsContent = ({ onRerunSetup }: { onRerunSetup: () => void }) => {
  const t = useTranslate()
  // 打开时按调用方指定的分组选中，之后在弹窗内切换
  const [section, setSection] = useState(() => useSettingsDialog.getState().section)
  // 切换分组不丢失正在输入的 API Key 与导入状态
  const historyImport = useHistoryImport()
  const historyDelete = useHistoryDelete()
  const replacingHistory = useChatStore((state) => state.importingHistory)
  // 有新版放最上面，没有就放最下面；打开时定好，免得关提醒时整块跳走
  const [updateAvailable] = useState(() => useUpdate.getState().info?.available === true)
  const historyBusy = historyImport.busy || historyDelete.busy || replacingHistory
  return (
    <>
      <Modal
        title={t('settings')}
        closable
        className={styles.dialog}
        mainClassName={styles.dialogMain}
        onClose={() => {
          if (!historyDelete.busy) {
            closeSettings()
          }
        }}
      >
        <div role="tablist" className={styles.navigation}>
          {sections.map((item) => (
            <button
              key={item.value}
              type="button"
              role="tab"
              aria-selected={section === item.value}
              className={clsx(styles.navItem, section === item.value && styles.navItemActive)}
              onClick={() => setSection(item.value)}
            >
              {item.icon}
              {t(item.label)}
            </button>
          ))}
        </div>
        <div role="tabpanel" className={styles.content}>
          {section === 'general' ? (
            <>
              {updateAvailable ? <UpdateSetting /> : null}
              <AppearanceSetting />
              <h3 className={appearanceStyles.groupTitle}>{t('settingsGroupPersonal')}</h3>
              <div className={appearanceStyles.group}>
                <NameSetting />
                <LocaleSetting />
                <UserInstructionsSetting />
              </div>
              {updateAvailable ? null : <UpdateSetting />}
            </>
          ) : section === 'remote' ? (
            <RemoteSetting />
          ) : section === 'local' ? (
            <LocalModelsSetting
              onRerunSetup={() => {
                closeSettings()
                onRerunSetup()
              }}
            />
          ) : section === 'tools' ? (
            <ToolsSetting />
          ) : section === 'mcp' ? (
            <McpSetting />
          ) : section === 'plugins' ? (
            <PluginSetting />
          ) : section === 'memory' ? (
            <MemorySetting />
          ) : section === 'skills' ? (
            <SkillSetting />
          ) : section === 'diagnostics' ? (
            <DiagnosticsSetting />
          ) : (
            <>
              <h3 className={appearanceStyles.groupTitle}>{t('settingsGroupHistory')}</h3>
              <div className={appearanceStyles.group}>
              <ImportHistory historyImport={historyImport} disabled={historyBusy} />
              <ExportHistory disabled={historyBusy} />
              <SettingCell
                label={t('deleteAllSessions')}
                status={null}
                action={
                  <Button
                    variant="dangerOutlined"
                    size="m"
                    className={styles.cellButton}
                    disabled={historyBusy}
                    onClick={historyDelete.open}
                  >
                    {t('delete')}
                  </Button>
                }
              />
              </div>
            </>
          )}
        </div>
      </Modal>
      {historyImport.file ? <ImportConfirm historyImport={historyImport} /> : null}
      {historyDelete.opened ? <DeleteAllConfirm historyDelete={historyDelete} /> : null}
    </>
  )
}

/** 删除确认保留在设置之上；失败可重试，成功只关闭确认弹窗。 */
const DeleteAllConfirm = ({
  historyDelete,
}: {
  historyDelete: ReturnType<typeof useHistoryDelete>
}) => {
  const t = useTranslate()
  return (
    <Modal
      title={t('deleteAllSessionsModalTitle')}
      className={styles.deleteConfirm}
      onClose={historyDelete.cancel}
      footer={
        <div className={styles.deleteActions} aria-busy={historyDelete.busy}>
          <Button
            variant="outlined"
            autoFocus
            disabled={historyDelete.busy}
            onClick={historyDelete.cancel}
          >
            {t('cancel')}
          </Button>
          <Button
            variant="danger"
            disabled={historyDelete.busy}
            onClick={() => void historyDelete.confirm()}
          >
            {t(historyDelete.busy ? 'historyDeleting' : 'deleteAllSessions')}
          </Button>
        </div>
      }
    >
      {t('deleteAllSessionsModalDescription')}
    </Modal>
  )
}

const useHistoryDelete = () => {
  const [opened, setOpened] = useState(false)
  const [busy, setBusy] = useState(false)
  const deleting = useRef(false)

  const confirm = async () => {
    if (deleting.current) {
      return
    }
    deleting.current = true
    setBusy(true)
    try {
      await clearHistory()
      setOpened(false)
      showToast({ key: 'historyDeleted' })
    } catch {
      showToast({ key: 'historyDeleteFailed', type: 'error' })
    } finally {
      deleting.current = false
      setBusy(false)
    }
  }

  return {
    opened,
    busy,
    open: () => setOpened(true),
    cancel: () => {
      if (!deleting.current) {
        setOpened(false)
      }
    },
    confirm,
  }
}

/** 问候语里的称呼：失焦或回车时保存，留空就不带称呼 */
const NameSetting = () => {
  const locale = useSettings((state) => state.locale)
  const userName = useSettings((state) => state.userName)
  const [draft, setDraft] = useState(userName)
  const strings = greetingText[locale]
  return (
    <SettingCell
      label={strings.settingsName}
      description={strings.settingsNameDescription}
      status={null}
      action={
        <div className={clsx(styles.apiKeyInput, styles.nameInput)}>
          <input
            aria-label={strings.settingsName}
            value={draft}
            maxLength={40}
            placeholder={strings.namePlaceholder}
            autoComplete="off"
            onChange={(event) => setDraft(event.target.value)}
            onBlur={() => setUserName(draft)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.currentTarget.blur()
              }
            }}
          />
        </div>
      }
    />
  )
}

const LocaleSetting = () => {
  const t = useTranslate()
  const locale = useSettings((state) => state.locale)
  return (
    <SettingCell
      label={t('settingsLocalePreference')}
      status={null}
      action={
        <Select
          ariaLabel={t('settingsLocalePreference')}
          value={locale}
          options={[
            { value: 'zh-CN', label: t('settingsLocaleZhCN'), lang: 'zh-CN' },
            { value: 'en-US', label: t('settingsLocaleEnUS'), lang: 'en' },
          ]}
          onChange={setLocale}
        />
      }
    />
  )
}

/** 覆盖导入的二次确认，叠在设置弹窗上 */
const ImportConfirm = ({
  historyImport,
}: {
  historyImport: ReturnType<typeof useHistoryImport>
}) => {
  const t = useTranslate()
  return (
    <Modal
      title={t('historyImportConfirmTitle')}
      className={styles.importConfirm}
      onClose={historyImport.cancel}
      footer={
        <>
          <Button variant="outlined" size="m" autoFocus onClick={historyImport.cancel}>
            {t('cancel')}
          </Button>
          <Button variant="dangerOutlined" size="m" onClick={() => void historyImport.confirm()}>
            {t('historyImportConfirm')}
          </Button>
        </>
      }
    >
      <div className={styles.importConfirmText}>{t('historyImportConfirmDescription')}</div>
    </Modal>
  )
}

/** `reason` 为失败原因的文案 key，展示时按当前语言翻译后填入 `message` 参数。 */
type Status = (TranslationMessage & { error?: boolean; reason?: TranslationKey; detail?: string }) | null

/** 导出失败附带原因：预期的错误用对应文案作原因，其他错误用错误信息。 */
const errorStatus = (key: TranslationKey, error: unknown): Status => ({
  key,
  ...(error instanceof BackupError
    ? { reason: error.key }
    : { detail: error instanceof Error ? error.message : String(error) }),
  error: true,
})

const SettingCell = ({
  label,
  description,
  status,
  action,
  className,
}: {
  label: string
  description?: string
  status: Status
  action: ReactNode
  className?: string
}) => {
  const t = useTranslate()
  return (
    <div className={clsx(styles.cell, styles.row, className)}>
      <div className={styles.text}>
        <div className={styles.label}>{label}</div>
        {status || description ? (
          <div className={clsx(styles.description, status?.error && styles.error)}>
            {status
              ? t(status.key, status.reason ? { message: t(status.reason) } : status.params)
              : description}
            {status?.detail ? <ErrorDetail detail={status.detail} /> : null}
          </div>
        ) : null}
      </div>
      {action}
    </div>
  )
}

/** 选文件后先提示覆盖；确认后才检查文件并执行导入，任何错误都提示导入失败。 */
const useHistoryImport = () => {
  const [file, setFile] = useState<File | null>(null)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<Status>(null)
  const importing = useRef(false)

  const confirm = async () => {
    if (!file || importing.current) {
      return
    }
    importing.current = true
    setFile(null)
    setBusy(true)
    setStatus(null)
    try {
      const count = await importHistory(file)
      setStatus({ key: count === 1 ? 'historyImportedOne' : 'historyImported', params: { count } })
    } catch {
      setStatus({ key: 'historyImportFailed', error: true })
    } finally {
      importing.current = false
      setBusy(false)
    }
  }

  return { file, busy, status, select: setFile, cancel: () => setFile(null), confirm }
}

/** 导入 = 覆盖：用选中文件替换本地全部会话与附件。 */
const ImportHistory = ({
  historyImport,
  disabled,
}: {
  historyImport: ReturnType<typeof useHistoryImport>
  disabled: boolean
}) => {
  const t = useTranslate()
  const inputRef = useRef<HTMLInputElement>(null)

  return (
    <SettingCell
      label={t('historyImport')}
      description={t('historyImportDescription')}
      status={historyImport.status}
      action={
        <>
          <Button
            variant="outlined"
            size="m"
            className={clsx(styles.cellButton, styles.uploadButton)}
            disabled={disabled}
            onClick={() => inputRef.current?.click()}
          >
            <IconUploadOutline14 />
            {t('upload')}
          </Button>
          <input
            ref={inputRef}
            type="file"
            accept=".zip,application/zip,application/x-zip-compressed"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file) {
                historyImport.select(file)
              }
            }}
          />
        </>
      }
    />
  )
}

/** 将全部会话及图片导出为 ZIP 文件并下载 */
const ExportHistory = ({ disabled }: { disabled: boolean }) => {
  const t = useTranslate()
  const empty = useChatStore((state) => state.sessions.length === 0)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<Status>(null)

  const onExport = async () => {
    setBusy(true)
    setStatus(null)
    try {
      const { name, blob } = await exportHistory()
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = name
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 10_000)
    } catch (error) {
      setStatus(errorStatus('historyExportFailed', error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <SettingCell
      label={t('exportAllLabel')}
      description={t('historyExportDescription')}
      status={status}
      action={
        <Button
          variant="outlined"
          size="m"
          className={styles.cellButton}
          disabled={disabled || busy || empty}
          onClick={() => void onExport()}
        >
          <IconDownloadOutline16 />
          {t('exportAllDownload')}
        </Button>
      }
    />
  )
}
