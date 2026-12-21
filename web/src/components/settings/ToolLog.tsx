import clsx from 'clsx'
import { useCallback, useEffect, useState } from 'react'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import { selectSession } from '../../services/chat/store.js'
import { fetchToolLog, type ToolLogEntry } from '../../services/toolLog.js'
import { toolLabels } from '../../services/tools.js'
import { Button } from '../base/Button.js'
import { closeSettings } from './settingsDialogState.js'
import styles from './ToolLog.module.css'

const stopLabels: Record<string, TranslationKey> = {
  runaway: 'toolLogStopRunaway',
  stuck: 'toolLogStopStuck',
  budget: 'toolLogStopBudget',
}

const time = (at: number) => {
  const date = new Date(at)
  const today = new Date().toDateString() === date.toDateString()
  return today
    ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : date.toLocaleString([], {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      })
}

const argsSummary = (args: unknown) => {
  if (args === null || args === undefined) {
    return ''
  }
  if (typeof args === 'string') {
    return args
  }
  return JSON.stringify(args)
}

/** 设置 → 工具 最下面：最近的工具调用，一条一张卡片，点开看参数和结果（含出错原因）。 */
export const ToolLog = () => {
  const t = useTranslate()
  const [items, setItems] = useState<ToolLogEntry[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  const load = useCallback(() => {
    setLoading(true)
    setError(null)
    fetchToolLog(50)
      .then(setItems)
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setLoading(false))
  }, [])

  useEffect(load, [load])

  return (
    <section className={styles.log} aria-label={t('toolLogTitle')}>
      <div className={styles.head}>
        <span className={styles.title}>{t('toolLogTitle')}</span>
        <Button variant="outlined" size="s" disabled={loading} onClick={load}>
          {t('toolLogRefresh')}
        </Button>
      </div>
      <p className={styles.hint}>{t('toolLogHint')}</p>
      {error !== null ? (
        <p className={styles.error} role="alert">
          {t('toolLogLoadFailed')}: {error}
        </p>
      ) : null}
      {items !== null && items.length === 0 ? (
        <p className={styles.hint}>{t('toolLogEmpty')}</p>
      ) : null}
      <ul className={styles.list}>
        {(items ?? []).map((item) => (
          <ToolLogCard key={item.id} item={item} />
        ))}
      </ul>
    </section>
  )
}

const ToolLogCard = ({ item }: { item: ToolLogEntry }) => {
  const t = useTranslate()
  const [open, setOpen] = useState(false)
  const stop = item.kind === 'stop'
  const hook = item.kind === 'hook'
  const name = stop
    ? `${t('toolLogStop')} · ${stopLabels[item.name] ? t(stopLabels[item.name]) : item.name}`
    : hook ? `${t('toolLogHook')} · ${item.name}`
    : toolLabels[item.name]
      ? t(toolLabels[item.name])
      : item.name
  const status = stop ? null : hook ? item.result : item.kind === 'auto-approved' ? t('approvalAutoApproved')
    : item.isError ? t('toolLogFailed') : t('toolLogOk')
  const elapsed =
    item.elapsedMs === null
      ? null
      : item.elapsedMs < 1000
        ? `${Math.round(item.elapsedMs)} ms`
        : `${(item.elapsedMs / 1000).toFixed(1)} s`
  return (
    <li className={styles.card}>
      <button
        type="button"
        className={styles.summary}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className={styles.time}>{time(item.at)}</span>
        <span className={clsx(styles.name, (stop || item.isError) && styles.failed)}>{name}</span>
        <span className={styles.args}>{stop ? item.result : argsSummary(item.args)}</span>
        <span className={clsx(styles.status, item.isError && !stop && styles.failed)}>
          {[status, elapsed].filter(Boolean).join(' · ')}
        </span>
      </button>
      {open ? (
        <div className={styles.detail}>
          {stop ? null : (
            <>
              <span className={styles.label}>
                {t('toolLogArgs')} · {item.name}
              </span>
              <pre className={styles.pre}>
                {typeof item.args === 'string' ? item.args : JSON.stringify(item.args, null, 2)}
              </pre>
            </>
          )}
          <span className={styles.label}>{t('toolLogResult')}</span>
          <pre className={styles.pre}>{item.result}</pre>
          {item.sessionId ? (
            <button
              type="button"
              className={styles.link}
              onClick={() => {
                selectSession(item.sessionId ?? '')
                closeSettings()
              }}
            >
              {t('toolLogOpenSession')}
            </button>
          ) : null}
        </div>
      ) : null}
    </li>
  )
}
