import { useEffect, useState } from 'react'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import {
  fetchVisionStatus,
  setVisionKey,
  setVisionSettings,
  stopVision,
  type VisionProvider,
  type VisionStatus,
} from '../../services/vision.js'
import type { LlamaState } from '../../services/workbench.js'
import { Button } from '../base/Button.js'
import styles from './ModelDialog.module.css'

const POLL_MS = 3000

const stateLabels: Record<LlamaState, TranslationKey> = {
  stopped: 'visionStateStopped',
  starting: 'visionStateStarting',
  running: 'visionStateRunning',
  stopping: 'embedStateStopping',
  external: 'embedStateExternal',
  error: 'embedStateError',
}

const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

/** 模型面板里的「看图」：看图模型是按需启动的，这里只显示状态、提供手动卸载。面板打开时才轮询。 */
export const VisionSection = () => {
  const t = useTranslate()
  const [status, setStatus] = useState<VisionStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [keyDraft, setKeyDraft] = useState('')

  useEffect(() => {
    let cancelled = false
    const poll = async () => {
      try {
        const next = await fetchVisionStatus()
        if (!cancelled) {
          setStatus(next)
        }
      } catch (cause: unknown) {
        if (!cancelled) {
          setError(cause instanceof Error ? cause.message : String(cause))
        }
      }
    }
    void poll()
    const timer = setInterval(() => void poll(), POLL_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [])

  const run = async (operation: () => Promise<VisionStatus | undefined>) => {
    setBusy(true)
    setError(null)
    try {
      const next = await operation()
      setStatus(next ?? (await fetchVisionStatus()))
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const vision = status?.vision ?? null
  const remote = vision?.remote ?? null
  const choose = (provider: VisionProvider) => {
    if (vision?.provider !== provider) {
      void run(() => setVisionSettings({ provider }))
    }
  }
  const saveKey = (value: string) => {
    void run(async () => {
      const next = await setVisionKey(value)
      setKeyDraft('')
      return next
    })
  }
  const keyEditable = remote !== null && (remote.keySource === '' || remote.keySource === 'ui')
  const problem = error ?? vision?.lastError ?? null

  let detail = ''
  if (vision?.state === 'running') {
    if (vision.busy > 0) {
      detail = t('visionBusy')
    } else if (vision.stopsAt !== null) {
      detail = t('visionStopsAt', { time: clock(vision.stopsAt) })
    }
  }

  return (
    <fieldset className={styles.routeSection} disabled={busy} aria-busy={busy}>
      <legend className={styles.legend}>{t('visionTitle')}</legend>
      <p className={styles.hint}>
        {t('visionHint', { minutes: String(vision?.idleMinutes ?? 5) })}
      </p>
      <div className={styles.routeChoices} role="group" aria-label={t('visionProvider')}>
        <Button
          className={styles.routeButton}
          size="s"
          variant={vision?.provider !== 'remote' ? 'primary' : 'outlined'}
          aria-pressed={vision?.provider !== 'remote'}
          onClick={() => choose('local')}
        >
          {t('visionProviderLocal')}
        </Button>
        <Button
          className={styles.routeButton}
          size="s"
          variant={vision?.provider === 'remote' ? 'primary' : 'outlined'}
          aria-pressed={vision?.provider === 'remote'}
          disabled={!remote?.configured}
          onClick={() => choose('remote')}
        >
          {t('visionProviderRemote')}
        </Button>
      </div>
      {vision?.provider === 'local' ? (
        <label>
          <input
            type="checkbox"
            checked={vision.fallbackToRemote}
            onChange={(event) => {
              const fallbackToRemote = event.target.checked
              void run(() => setVisionSettings({ fallbackToRemote }))
            }}
          />
          {t('visionFallbackToRemote')}
        </label>
      ) : null}
      {remote !== null && remote.host !== '' ? (
        <>
          <p className={styles.hint}>
            {remote.keySource === 'env'
              ? t('visionKeyFromEnv')
              : remote.keySource === 'config'
                ? t('visionKeyFromConfig')
                : remote.keySource === 'ui'
                  ? t('visionKeySaved', { host: remote.host })
                  : t('visionKeyMissing', { host: remote.host })}
          </p>
          {keyEditable ? (
            <form
              className={styles.keyRow}
              onSubmit={(event) => {
                event.preventDefault()
                if (keyDraft.trim() !== '') {
                  saveKey(keyDraft)
                }
              }}
            >
              <input
                className={styles.keyInput}
                type="password"
                value={keyDraft}
                onChange={(event) => setKeyDraft(event.target.value)}
                placeholder={t('visionKeyPlaceholder')}
                aria-label={t('visionKeyPlaceholder')}
                autoComplete="off"
                spellCheck={false}
              />
              <Button size="s" type="submit" disabled={keyDraft.trim() === ''}>
                {t('visionKeySave')}
              </Button>
              {remote.keySource === 'ui' ? (
                <Button size="s" variant="dangerOutlined" onClick={() => saveKey('')}>
                  {t('visionKeyClear')}
                </Button>
              ) : null}
            </form>
          ) : null}
        </>
      ) : null}
      {vision?.provider === 'remote' && remote !== null ? (
        <p className={styles.routeWarning}>
          {t('visionRemoteWarning', { host: remote.host, model: remote.model })}
        </p>
      ) : null}
      {vision?.provider === 'local' &&
      vision.state === 'stopped' &&
      vision.vram != null &&
      vision.vram.freeMiB < vision.vram.needMiB ? (
        <p className={styles.routeWarning}>
          {t('visionVramLow', {
            free: String(vision.vram.freeMiB),
            need: String(vision.vram.needMiB),
          })}
        </p>
      ) : null}
      {vision !== null ? (
        <p className={styles.hint} role="status">
          {t(vision.provider === 'local' && !vision.localConfigured ? 'setupVisionOff' : stateLabels[vision.state])}
          {detail ? ` · ${detail}` : ''}
        </p>
      ) : null}
      {vision?.state === 'running' && vision.ownedByUs ? (
        <div className={styles.actions}>
          <Button
            size="s"
            variant="dangerOutlined"
            onClick={() =>
              void run(async () => {
                await stopVision()
                return undefined
              })
            }
          >
            {t('visionUnload')}
          </Button>
        </div>
      ) : null}
      {problem !== null ? (
        <p className={styles.error} role="alert">
          {t('visionRequestFailed')}: {problem}
        </p>
      ) : null}
    </fieldset>
  )
}
