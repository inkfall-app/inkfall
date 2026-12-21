import { useEffect, useState } from 'react'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import { fetchEmbedStatus, startEmbed, stopEmbed, type EmbedStatus } from '../../services/embed.js'
import type { LlamaState } from '../../services/workbench.js'
import { Button } from '../base/Button.js'
import styles from './ModelDialog.module.css'

const POLL_MS = 3000

const stateLabels: Record<LlamaState, TranslationKey> = {
  stopped: 'embedStateStopped',
  starting: 'embedStateStarting',
  running: 'embedStateRunning',
  stopping: 'embedStateStopping',
  external: 'embedStateExternal',
  error: 'embedStateError',
}

/** 模型面板里的「语义检索」：嵌入模型的启停和向量补算进度。面板打开时才轮询。 */
export const EmbedSection = () => {
  const t = useTranslate()
  const [status, setStatus] = useState<EmbedStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    const poll = async () => {
      try {
        const next = await fetchEmbedStatus()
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

  const run = async (operation: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    try {
      await operation()
      setStatus(await fetchEmbedStatus())
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const state = status?.embed.state ?? null
  const index = status?.index
  const problem = error ?? status?.embed.lastError ?? index?.lastError ?? null

  return (
    <fieldset className={styles.routeSection} disabled={busy} aria-busy={busy}>
      <legend className={styles.legend}>{t('embedTitle')}</legend>
      <p className={styles.hint}>{t('embedHint')}</p>
      {state !== null ? (
        <p className={styles.hint} role="status">
          {t(status?.embed.configured === false ? 'setupEmbedOff' : stateLabels[state])}
          {index !== undefined && index.total > 0
            ? ` · ${t('embedProgress', { done: String(index.done), total: String(index.total) })}${
                index.indexing ? ` · ${t('embedIndexing')}` : ''
              }`
            : ''}
        </p>
      ) : null}
      <div className={styles.actions}>
        {state === 'stopped' || state === 'error' ? (
          <Button size="s" disabled={status?.embed.configured === false} onClick={() => void run(startEmbed)}>
            {t('embedStart')}
          </Button>
        ) : state === 'running' && status?.embed.ownedByUs ? (
          <Button size="s" variant="dangerOutlined" onClick={() => void run(stopEmbed)}>
            {t('embedStop')}
          </Button>
        ) : null}
      </div>
      {problem !== null ? (
        <p className={styles.error} role="alert">
          {t('embedRequestFailed')}: {problem}
        </p>
      ) : null}
    </fieldset>
  )
}
