import clsx from 'clsx'
import { Fragment, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { IconCloseOutline16, IconSearchOutline16 } from '../base/icons.js'
import { searchSessions, type SessionSearchResult } from '../../services/chat/db.js'
import { moveResult, searchTerms } from '../../services/chat/find.js'
import { selectSession, useChatStore } from '../../services/chat/store.js'
import { closeMobileSider } from './mobileSiderState.js'
import styles from './SessionSearch.module.css'

const DEBOUNCE_MS = 200

/** 把命中的词加粗；不区分英文大小写，与后端匹配规则一致。 */
const highlight = (text: string, terms: string[]): ReactNode => {
  if (terms.length === 0 || !text) {
    return text
  }
  const escaped = terms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const pattern = new RegExp(`(${escaped.join('|')})`, 'gi')
  return text.split(pattern).map((part, index) =>
    index % 2 === 1 ? <mark key={index}>{part}</mark> : <Fragment key={index}>{part}</Fragment>
  )
}

/** 搜索框；输入非空时用结果列表替换按时间分组的会话列表（由 children 提供）。 */
export const SessionSearch = ({ children }: { children: ReactNode }) => {
  const t = useTranslate()
  const sessions = useChatStore((state) => state.sessions)
  const activeId = useChatStore((state) => state.activeId)
  const revision = useChatStore((state) => state.searchRevision)
  const input = useRef<HTMLInputElement>(null)
  const listId = useId()
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<SessionSearchResult[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [cursor, setCursor] = useState(-1)
  const [retry, setRetry] = useState(0)
  const terms = searchTerms(query)
  const searching = terms.length > 0
  const invalid = terms.some((term) => term.length > 100) || query.trim().split(/\s+/).length > 5
  const optionId = (index: number) => `${listId}-${index}`
  const activeOption = cursor >= 0 && results?.[cursor] ? optionId(cursor) : undefined

  const change = (value: string) => {
    setQuery(value)
    setCursor(-1)
    setResults(null)
    setFailed(false)
  }
  const open = (id: string) => {
    selectSession(id, query)
    closeMobileSider()
  }

  useEffect(() => {
    if (!searching || invalid) {
      return
    }
    const controller = new AbortController()
    const timer = setTimeout(() => {
      searchSessions(query, controller.signal).then((found) => {
        if (controller.signal.aborted) {
          return
        }
        setResults(found)
        setFailed(false)
        setCursor(-1)
      }).catch(() => {
        if (!controller.signal.aborted) {
          setResults(null)
          setFailed(true)
        }
      })
    }, DEBOUNCE_MS)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [query, searching, invalid, sessions, revision, retry])

  useEffect(() => {
    if (activeOption) {
      document.getElementById(activeOption)?.scrollIntoView({ block: 'nearest' })
    }
  }, [activeOption])

  return (
    <>
      <div className={styles.box}>
        <span className={styles.icon}>
          <IconSearchOutline16 />
        </span>
        <input
          ref={input}
          className={styles.input}
          data-session-search=""
          type="search"
          role="combobox"
          aria-keyshortcuts="Control+k Meta+k"
          aria-expanded={searching}
          aria-autocomplete="list"
          aria-controls={searching ? listId : undefined}
          aria-activedescendant={activeOption}
          aria-invalid={invalid || undefined}
          value={query}
          placeholder={t('searchSessionsPlaceholder')}
          aria-label={t('searchSessionsPlaceholder')}
          onChange={(event) => change(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) {
              return
            }
            if (event.key === 'Escape') {
              event.preventDefault()
              change('')
            } else if (results?.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
              event.preventDefault()
              setCursor(moveResult(cursor, results.length, event.key === 'ArrowDown' ? 1 : -1))
            } else if (event.key === 'Enter' && results?.length) {
              event.preventDefault()
              open(results[Math.max(0, cursor)].id)
            }
          }}
        />
        {query ? (
          <button
            type="button"
            className={styles.clear}
            aria-label={t('searchSessionsClear')}
            onClick={() => {
              change('')
              input.current?.focus()
            }}
          >
            <IconCloseOutline16 />
          </button>
        ) : <kbd className={styles.shortcut} aria-hidden="true">{/Macintosh/.test(navigator.userAgent) ? '⌘K' : 'Ctrl K'}</kbd>}
      </div>
      {searching ? (
        <>
          <div role="status" className={styles.status}>
            {invalid ? t('searchLimits') : failed ? t('searchSessionsFailed')
              : results === null ? t('searchSessionsLoading')
              : !results.length ? t('searchSessionsEmpty')
              : t('searchSessionsFound', { count: results.length })}
            {failed && (
              <button className={styles.retry} type="button" onClick={() => {
                setFailed(false)
                setRetry((attempt) => attempt + 1)
              }}>{t('retry')}</button>
            )}
          </div>
          <div id={listId} className={styles.results} role="listbox" aria-label={t('searchSessionsPlaceholder')}>
            {results?.map((result, index) => (
              <button
                key={result.id}
                type="button"
                id={optionId(index)}
                role="option"
                aria-selected={index === cursor}
                aria-current={result.id === activeId ? 'page' : undefined}
                className={clsx(styles.result, result.id === activeId && styles.active)}
                onClick={() => open(result.id)}
              >
                <span className={styles.title}>
                  {highlight(result.title || t('untitledChat'), terms)}
                </span>
                {result.snippet ? (
                  <span className={styles.snippet}>{highlight(result.snippet, terms)}</span>
                ) : null}
              </button>
            ))}
          </div>
        </>
      ) : (
        children
      )}
    </>
  )
}
