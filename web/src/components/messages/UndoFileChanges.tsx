import { useEffect, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { Button } from '../base/Button.js'
import styles from './AssistantMessage.module.css'

const labels = {
  restore: 'execUndoRestore',
  delete: 'execUndoDelete',
  deleteDirectory: 'execUndoDeleteDirectory',
  conflict: 'execUndoConflict',
  undone: 'execUndoUndone',
  restored: 'execUndoRestored',
  deleted: 'execUndoDeleted',
} as const

type UndoResult = {
  entries: { path: string; action: keyof typeof labels; reason?: string }[]
  confirm?: string
  changed?: boolean
}

export const UndoFileChanges = ({ turn, sessionId }: { turn: string; sessionId: string }) => {
  const t = useTranslate()
  const [available, setAvailable] = useState(false)
  const [result, setResult] = useState<UndoResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const url = `/api/exec/rounds/${encodeURIComponent(turn)}/undo?session=${encodeURIComponent(sessionId)}`

  useEffect(() => {
    const controller = new AbortController()
    void fetch(`${url}&status`, { signal: controller.signal, cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) {
          return
        }
        const status = await response.json() as { available: boolean }
        if (!controller.signal.aborted) {
          setAvailable(status.available)
        }
      })
      .catch(() => {})
    return () => controller.abort()
  }, [url])

  const request = async (confirm?: string) => {
    setBusy(true)
    setError('')
    try {
      const response = await fetch(url, {
        cache: 'no-store',
        ...(confirm ? {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ confirm }),
        } : {}),
      })
      if (!response.ok) {
        const failure = await response.json() as { error?: string }
        throw new Error(failure.error ?? String(response.status))
      }
      setResult(await response.json() as UndoResult)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }

  if (!available) {
    return null
  }
  return (
    <div className={styles.execUndo}>
      {result ? (
        <>
          {result.changed ? <div role="status">{t('execUndoChanged')}</div> : null}
          {result.entries.length ? (
            <ul>
              {result.entries.map(({ path, action, reason }) => (
                <li key={path}>
                  <bdi>{path}</bdi> · {t(labels[action])}{reason ? ` · ${reason}` : ''}
                </li>
              ))}
            </ul>
          ) : <div role="status">{t('execUndoEmpty')}</div>}
          <div className={styles.execUndoActions}>
            {result.confirm && result.entries.some(({ action }) => ['restore', 'delete', 'deleteDirectory'].includes(action)) ? (
              <Button size="s" variant="dangerOutlined" disabled={busy} onClick={() => void request(result.confirm)}>
                {t('execUndoConfirm')}
              </Button>
            ) : null}
            <Button size="s" variant="outlined" disabled={busy} onClick={() => setResult(null)}>
              {t('mcpCollapse')}
            </Button>
          </div>
        </>
      ) : (
        <Button size="s" variant="outlined" disabled={busy} onClick={() => void request()}>{t('execUndo')}</Button>
      )}
      {error ? <div role="alert">{error}</div> : null}
    </div>
  )
}
