import { useEffect, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { RELEASE_OFF, refreshRelease, stopRelease, trustRelease, useRelease } from '../../services/release.js'
import styles from './ReleaseBar.module.css'

/** 输入框上方的放手模式状态条：放手中 / 因外部资料暂停 / 确认本对话信任 */
export const ReleaseBar = ({ sessionId, streaming }: { sessionId: string; streaming: boolean }) => {
  const t = useTranslate()
  const state = useRelease((store) => store.bySession[sessionId]) ?? RELEASE_OFF
  const [confirming, setConfirming] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [, setTick] = useState(0)

  // 切换对话、回复结束时取一次；开着时每 30 秒刷新倒计时和到期
  useEffect(() => {
    if (!streaming) {
      void refreshRelease(sessionId).catch(() => undefined)
    }
  }, [sessionId, streaming])
  useEffect(() => {
    if (!state.active) {
      return
    }
    const timer = window.setInterval(() => {
      setTick((value) => value + 1)
      if (state.until !== null && Date.now() >= state.until) {
        void refreshRelease(sessionId).catch(() => undefined)
      }
    }, 30_000)
    return () => window.clearInterval(timer)
  }, [sessionId, state.active, state.until])

  if (!state.active) {
    return null
  }
  const run = (action: () => Promise<void>) => {
    setError(null)
    void action().catch((failure) => setError(failure instanceof Error ? failure.message : String(failure)))
  }
  const stop = (
    <button type="button" className={styles.action} onClick={() => run(() => stopRelease(sessionId))}>
      {t('releaseStop')}
    </button>
  )
  const minutes = state.until === null ? null : Math.max(1, Math.ceil((state.until - Date.now()) / 60_000))
  return (
    <div className={styles.bar} role="status">
      {state.paused && !state.trustOutside ? (
        confirming ? (
          <>
            <span className={styles.warning}>{t('releaseTrustWarning')}</span>
            <span className={styles.actions}>
              <button
                type="button"
                className={styles.action}
                onClick={() => run(async () => {
                  await trustRelease(sessionId)
                  setConfirming(false)
                })}
              >
                {t('releaseTrustConfirm')}
              </button>
              <button type="button" className={styles.action} onClick={() => setConfirming(false)}>
                {t('cancel')}
              </button>
            </span>
          </>
        ) : (
          <>
            <span className={styles.paused}>{t('releaseBarPaused', { sources: state.paused.slice(0, 2).join('、') })}</span>
            <span className={styles.actions}>
              <button type="button" className={styles.action} onClick={() => setConfirming(true)}>
                {t('releaseTrust')}
              </button>
              {stop}
            </span>
          </>
        )
      ) : (
        <>
          <span className={styles.on}>
            <span className={styles.dot} aria-hidden />
            {minutes === null ? t('releaseBarUnlimited') : t('releaseBarOn', { minutes })}
            {state.trustOutside ? <span className={styles.trusted}>{t('releaseBarTrusted')}</span> : null}
          </span>
          <span className={styles.actions}>{stop}</span>
        </>
      )}
      {error ? <span className={styles.error} role="alert">{error}</span> : null}
    </div>
  )
}
