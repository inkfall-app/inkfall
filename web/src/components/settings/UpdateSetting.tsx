import clsx from 'clsx'
import { useEffect, useState } from 'react'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import { useSettings } from '../../services/settings.js'
import { checkUpdateNow, markUpdateSeen, setUpdateEnabled, useUpdate } from '../../services/update.js'
import { Button } from '../base/Button.js'
import { Switch } from '../base/Switch.js'
import { Markdown } from '../markdown/Markdown.js'
import appearance from './AppearanceSetting.module.css'
import styles from './Settings.module.css'
import page from './SettingsPage.module.css'

/** 版本：现在是哪版、有没有新版、提醒开关。只给下载页链接，不自动下载。 */
export const UpdateSetting = () => {
  const t = useTranslate()
  const locale = useSettings((state) => state.locale)
  const info = useUpdate((state) => state.info)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<TranslationKey | null>(null)
  const latest = info?.available ? info.latest : undefined

  useEffect(() => {
    if (latest) {
      markUpdateSeen(latest)
    }
  }, [latest])

  if (!info) {
    return null
  }
  const run = async (action: () => Promise<void>, failed: TranslationKey) => {
    setBusy(true)
    setError(null)
    try {
      await action()
    } catch {
      setError(failed)
    } finally {
      setBusy(false)
    }
  }
  const status = error
    ? t(error)
    : latest
      ? t('updateCurrent', { version: info.current })
      : info.enabled && info.checkedAt
        ? t('updateNone', { time: new Date(info.checkedAt).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' }) })
        : null

  return (
    <>
      <h3 className={appearance.groupTitle}>{t('updateGroup')}</h3>
      <div className={appearance.group}>
        <div className={clsx(styles.cell, styles.row)}>
          <div className={styles.text}>
            <div className={styles.label}>
              {latest ? t('updateAvailable', { version: latest }) : `Inkfall ${info.current}`}
            </div>
            {status ? <div role="status" className={clsx(styles.description, error && styles.error)}>{status}</div> : null}
          </div>
          {latest ? (
            <Button variant="outlined" size="m" className={styles.cellButton}
              onClick={() => window.open(info.url, '_blank', 'noopener,noreferrer')}>
              {t('updateOpen')}
            </Button>
          ) : info.enabled ? (
            <Button variant="outlined" size="m" className={styles.cellButton} disabled={busy}
              onClick={() => void run(checkUpdateNow, 'updateCheckFailed')}>
              {t(busy ? 'updateChecking' : 'updateCheck')}
            </Button>
          ) : null}
        </div>
        {latest && info.notes ? (
          <details className={page.fold}>
            <summary>{t('updateNotes')}</summary>
            <Markdown className={page.notes} content={info.notes} loading={false} cacheKey={latest} disableLink={false} />
          </details>
        ) : null}
        <label className={clsx(styles.cell, styles.row)}>
          <div className={styles.text}>
            <div className={styles.label}>{t('updateSwitch')}</div>
            <div className={styles.description}>{t('updateSwitchHint')}</div>
          </div>
          <Switch checked={info.enabled} disabled={busy}
            onChange={(enabled) => void run(() => setUpdateEnabled(enabled), 'updateSaveFailed')} />
        </label>
      </div>
    </>
  )
}
