import clsx from 'clsx'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { useSettings } from '../../services/settings.js'
import { requestJson } from '../../services/workbench.js'
import styles from './DiagnosticsSetting.module.css'
import page from './SettingsPage.module.css'

type Level = 'ok' | 'info' | 'warn' | 'error'
type Diagnostic = {
  id: string
  title: string
  level: Level
  summary: string
  details?: string[]
  fix?: { id: string; label: string }
}

const indicators = {
  ok: { glyph: '✓', label: 'diagnosticsOk' },
  info: { glyph: 'i', label: 'diagnosticsInfo' },
  warn: { glyph: '!', label: 'diagnosticsWarn' },
  error: { glyph: '×', label: 'diagnosticsError' },
} as const

export const DiagnosticsSetting = () => {
  const t = useTranslate()
  const locale = useSettings((state) => state.locale)
  const [items, setItems] = useState<Diagnostic[]>([])
  const [loading, setLoading] = useState(true)
  const [fixing, setFixing] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const request = useRef<AbortController | null>(null)

  const refresh = useCallback(async () => {
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    setLoading(true)
    setFixing(null)
    setNotice('')
    setError('')
    try {
      const result = await requestJson<Diagnostic[]>(`/api/diagnostics?lang=${locale}`, { signal: controller.signal })
      if (!controller.signal.aborted) { setItems(result) }
    } catch {
      if (!controller.signal.aborted) { setError(t('diagnosticsLoadFailed')) }
    } finally {
      if (!controller.signal.aborted) { setLoading(false) }
    }
  }, [locale, t])

  useEffect(() => {
    void refresh()
    return () => request.current?.abort()
  }, [refresh])

  const fix = async (item: Diagnostic) => {
    if (!item.fix) { return }
    const controller = new AbortController()
    request.current = controller
    const { signal } = controller
    setFixing(item.id)
    setNotice('')
    setError('')
    try {
      const result = await requestJson<{ message: string }>(
        `/api/diagnostics/fix/${encodeURIComponent(item.fix.id)}?lang=${locale}`, { method: 'POST', signal },
      )
      if (signal.aborted) { return }
      setNotice(result.message)
      try {
        const [next] = await requestJson<Diagnostic[]>(
          `/api/diagnostics?lang=${locale}&check=${encodeURIComponent(item.id)}`, { signal },
        )
        if (!signal.aborted && next) { setItems((current) => current.map((row) => row.id === item.id ? next : row)) }
      } catch {
        if (!signal.aborted) { setError(t('diagnosticsLoadFailed')) }
      }
    } catch (failure) {
      if (!signal.aborted) { setError(failure instanceof Error ? failure.message : t('diagnosticsFixFailed')) }
    } finally {
      if (!signal.aborted) { setFixing(null) }
    }
  }

  const counts = { ok: 0, info: 0, warn: 0, error: 0 }
  for (const item of items) { counts[item.level]++ }
  const busy = loading || fixing !== null
  const tone = { ok: 'ok', info: undefined, warn: 'warn', error: 'bad' } as const
  return (
    <section className={page.page} aria-label={t('settingsDiagnostics')}>
      <div className={page.toolbar}>
        <span className={clsx(page.intro, page.grow)} role="status">
          {loading ? t('diagnosticsChecking') : items.length > 0 && t('diagnosticsSummary', { total: items.length, ...counts })}
        </span>
        <button type="button" className={page.button} disabled={busy} onClick={() => void refresh()}>
          {t('diagnosticsRecheck')}
        </button>
      </div>
      {notice && <p className={page.status} role="status">{notice}</p>}
      {error && <p className={page.error} role="alert">{error}</p>}
      <div className={clsx(page.group, page.spaced)} aria-busy={busy}>
        {items.map((item) => {
          const indicator = indicators[item.level]
          const label = (
            <span className={page.main}>
              <span className={page.title}>{item.title}</span>
              <span className={page.subWrap}>{item.summary}</span>
            </span>
          )
          return (
            <div className={page.rowGroup} key={item.id}>
              <div className={page.row}>
                <span className={page.dot} data-tone={tone[item.level]} role="img" aria-label={t(indicator.label)} />
                {item.details?.length ? (
                  <details className={clsx(page.fold, page.grow)}>
                    <summary className={styles.expand}>{label}</summary>
                    <ul className={styles.details}>
                      {item.details.map((line, index) => <li key={index}>{line}</li>)}
                    </ul>
                  </details>
                ) : label}
                {item.fix && (
                  <button type="button" className={page.button} disabled={busy}
                    aria-busy={fixing === item.id} onClick={() => void fix(item)}>
                    {fixing === item.id ? t('diagnosticsFixing') : item.fix.label}
                  </button>
                )}
              </div>
            </div>
          )
        })}
      </div>
    </section>
  )
}
