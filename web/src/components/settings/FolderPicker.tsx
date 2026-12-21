import { useEffect, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { Button } from '../base/Button.js'
import styles from './FolderPicker.module.css'

type Listing = {
  /** 当前所在的文件夹；空字符串表示起点（主目录 + 各盘符） */
  path: string
  parent: string | null
  home?: string
  roots?: string[]
  dirs: string[]
  truncated?: boolean
  total?: number
}

const join = (base: string, name: string) =>
  /[\\/]$/.test(base) ? `${base}${name}` : `${base}${base.includes('\\') ? '\\' : '/'}${name}`

/**
 * 选文件夹：一层一层点进去，只显示子文件夹的名字（后端不返回文件，也不读内容）。
 * 选定后把完整路径交给 onPick，由调用方提交给后端校验。
 */
export const FolderPicker = ({
  initial,
  disabled,
  onPick,
  onCancel,
}: {
  initial: string
  disabled: boolean
  onPick: (path: string) => void
  onCancel: () => void
}) => {
  const t = useTranslate()
  const [listing, setListing] = useState<Listing | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [target, setTarget] = useState(initial)

  useEffect(() => {
    let cancelled = false
    setError(null)
    fetch(`/api/fs/dirs?path=${encodeURIComponent(target)}`, { cache: 'no-store' })
      .then(async (response) => {
        const body = (await response.json()) as Listing & { error?: string }
        if (cancelled) {
          return
        }
        if (!response.ok) {
          setError(body.error ?? String(response.status))
          // 起始路径打不开（文件夹被删了）时退回起点
          if (listing === null && target !== '') {
            setTarget('')
          }
          return
        }
        setListing(body)
      })
      .catch(() => !cancelled && setError(t('toolsLoadFailed')))
    return () => {
      cancelled = true
    }
    // 只在目标路径变化时重新取
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target])

  if (!listing) {
    return <div className={styles.picker}>{error ?? t('toolsLoading')}</div>
  }
  const atStart = listing.path === ''
  const entries = atStart
    ? [...(listing.home ? [listing.home] : []), ...(listing.roots ?? [])].map((path) => ({
        label: path,
        path,
      }))
    : listing.dirs.map((name) => ({ label: name, path: join(listing.path, name) }))
  return (
    <div className={styles.picker}>
      <div className={styles.bar}>
        <Button
          variant="outlined"
          size="s"
          disabled={listing.parent === null}
          onClick={() => setTarget(listing.parent ?? '')}
        >
          {t('folderPickerUp')}
        </Button>
        {/* 路径太长时省略开头、保留末尾：外层从右往左排，内层保持正常方向 */}
        <span className={styles.path} title={listing.path}>
          <span className={styles.pathText}>
            {atStart ? t('folderPickerStart') : listing.path}
          </span>
        </span>
      </div>
      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}
      <ul className={styles.list} aria-label={t('folderPickerList')}>
        {entries.length === 0 ? (
          <li className={styles.empty}>{t('folderPickerEmpty')}</li>
        ) : (
          entries.map((entry) => (
            <li key={entry.path}>
              <button type="button" className={styles.entry} onClick={() => setTarget(entry.path)}>
                <svg
                  className={styles.folderIcon}
                  width="16"
                  height="16"
                  viewBox="0 0 16 16"
                  fill="none"
                  aria-hidden="true"
                >
                  <path
                    d="M1.75 4.25c0-.55.45-1 1-1h3.1l1.4 1.5h6c.55 0 1 .45 1 1v6c0 .55-.45 1-1 1H2.75c-.55 0-1-.45-1-1v-7.5Z"
                    stroke="currentColor"
                    strokeWidth="1.25"
                    strokeLinejoin="round"
                  />
                </svg>
                <span className={styles.entryName}>{entry.label}</span>
              </button>
            </li>
          ))
        )}
        {listing.truncated ? (
          <li className={styles.empty}>
            {t('folderPickerTruncated', { count: listing.dirs.length, total: listing.total ?? 0 })}
          </li>
        ) : null}
      </ul>
      <div className={styles.actions}>
        <Button variant="outlined" size="m" onClick={onCancel}>
          {t('cancel')}
        </Button>
        <Button
          variant="primary"
          size="m"
          disabled={disabled || atStart}
          onClick={() => onPick(listing.path)}
        >
          {t('folderPickerChoose')}
        </Button>
      </div>
    </div>
  )
}
