import clsx from 'clsx'
import { useEffect, useMemo, useState } from 'react'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import { selectSession } from '../../services/chat/store.js'
import {
  MEMORY_KINDS,
  addMemory,
  deleteMemory,
  fetchMemories,
  updateMemory,
  type Memory,
  type MemoryKind,
} from '../../services/memories.js'
import { Select } from '../base/Select.js'
import { Switch } from '../base/Switch.js'
import { closeSettings } from './settingsDialogState.js'
import page from './SettingsPage.module.css'

const kindLabels: Record<MemoryKind, TranslationKey> = {
  preference: 'memoryKindPreference',
  fact: 'memoryKindFact',
  project: 'memoryKindProject',
  environment: 'memoryKindEnvironment',
  other: 'memoryKindOther',
}

const PAGE = 20

type Filter = 'all' | 'pinned' | MemoryKind

const day = (timestamp: number) => new Date(timestamp).toLocaleDateString()

/** 改了记忆会让当前对话的缓存失效：提醒去新对话里用 */
export const CacheNotice = ({ text }: { text: TranslationKey }) => {
  const t = useTranslate()
  return (
    <p className={page.notice} role="note">
      <span className={page.noticeIcon} aria-hidden="true">⚠</span>
      <span>{t(text)}</span>
    </p>
  )
}

/** 设置 → 记忆：看、搜、加、改、删、设为常驻（设计 08）。模型那边只能新增。 */
export const MemorySetting = () => {
  const t = useTranslate()
  const [memories, setMemories] = useState<Memory[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [adding, setAdding] = useState(false)
  const [draft, setDraft] = useState('')
  const [draftKind, setDraftKind] = useState<MemoryKind>('preference')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [limit, setLimit] = useState(PAGE)
  const [open, setOpen] = useState<string | null>(null)

  const kindOptions = MEMORY_KINDS.map((kind) => ({ value: kind, label: t(kindLabels[kind]) }))

  useEffect(() => {
    fetchMemories()
      .then(setMemories)
      .catch((cause: unknown) =>
        setError(`${t('memoryLoadFailed')}: ${cause instanceof Error ? cause.message : String(cause)}`)
      )
  }, [t])

  // 常驻的排前面，其余新的在前
  const sorted = useMemo(
    () => [...(memories ?? [])].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.createdAt - a.createdAt),
    [memories],
  )
  const counts = useMemo(() => {
    const result: Record<string, number> = { all: sorted.length, pinned: 0 }
    for (const memory of sorted) {
      result[memory.kind] = (result[memory.kind] ?? 0) + 1
      if (memory.pinned) {
        result.pinned++
      }
    }
    return result
  }, [sorted])

  const needle = query.trim().toLowerCase()
  const shown = sorted.filter((memory) =>
    (filter === 'all' || (filter === 'pinned' ? memory.pinned : memory.kind === filter)) &&
    (!needle || memory.text.toLowerCase().includes(needle)))

  const run = async (operation: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    try {
      await operation()
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const replace = (next: Memory) =>
    setMemories((list) => list?.map((item) => (item.id === next.id ? next : item)) ?? null)

  const filters: { value: Filter; label: string }[] = [
    { value: 'all', label: t('memoryFilterAll') },
    { value: 'pinned', label: t('memoryPinned') },
    ...MEMORY_KINDS.map((kind) => ({ value: kind, label: t(kindLabels[kind]) })),
  ]

  return (
    <div className={page.page}>
      <p className={page.intro}>{t('memoryIntro')}</p>
      <CacheNotice text="memoryCacheNotice" />

      <div className={page.toolbar}>
        <input
          type="search"
          className={page.search}
          value={query}
          placeholder={t('memorySearch')}
          aria-label={t('memorySearch')}
          onChange={(event) => {
            setQuery(event.target.value)
            setLimit(PAGE)
          }}
        />
        <button
          type="button"
          className={clsx(page.button, page.primary)}
          aria-expanded={adding}
          onClick={() => setAdding(!adding)}
        >
          {t('memoryAddButton')}
        </button>
      </div>

      {adding ? (
        <form
          className={clsx(page.group, page.addForm)}
          onSubmit={(event) => {
            event.preventDefault()
            void run(async () => {
              const memory = await addMemory(draft, draftKind)
              setMemories((list) => [...(list ?? []), memory])
              setDraft('')
              setAdding(false)
            })
          }}
        >
          <textarea
            className={clsx(page.input, page.textarea)}
            rows={2}
            value={draft}
            placeholder={t('memoryAddPlaceholder')}
            aria-label={t('memoryAddPlaceholder')}
            disabled={busy}
            onChange={(event) => setDraft(event.target.value)}
          />
          <div className={page.actions}>
            <Select value={draftKind} options={kindOptions} disabled={busy} onChange={setDraftKind} />
            <span className={page.spacer} />
            <button type="button" className={page.link} onClick={() => setAdding(false)}>{t('memoryCancel')}</button>
            <button type="submit" className={clsx(page.button, page.primary)} disabled={busy || draft.trim() === ''}>
              {t('memoryAdd')}
            </button>
          </div>
        </form>
      ) : null}

      <div className={page.chips} role="group" aria-label={t('memoryFilterLabel')}>
        {filters.filter((item) => item.value === 'all' || counts[item.value]).map((item) => (
          <button
            key={item.value}
            type="button"
            className={page.chip}
            aria-pressed={filter === item.value}
            onClick={() => {
              setFilter(item.value)
              setLimit(PAGE)
            }}
          >
            {item.label} {counts[item.value] ?? 0}
          </button>
        ))}
      </div>

      {error !== null ? <p className={page.error} role="alert">{error}</p> : null}

      <div className={page.group}>
        {memories === null ? <p className={page.empty}>{t('toolsLoading')}</p> : null}
        {memories !== null && shown.length === 0 ? (
          <p className={page.empty}>{memories.length === 0 ? t('memoryEmpty') : t('memoryNoMatch')}</p>
        ) : null}
        {shown.slice(0, limit).map((memory) => (
          <MemoryItem
            key={memory.id}
            memory={memory}
            open={open === memory.id}
            busy={busy}
            kindOptions={kindOptions}
            onToggle={() => setOpen(open === memory.id ? null : memory.id)}
            onUpdate={(patch) => run(async () => replace(await updateMemory(memory.id, patch)))}
            onDelete={() =>
              run(async () => {
                await deleteMemory(memory.id)
                setMemories((list) => list?.filter((item) => item.id !== memory.id) ?? null)
              })
            }
          />
        ))}
        {shown.length > limit ? (
          <button type="button" className={page.more} onClick={() => setLimit(limit + PAGE * 2)}>
            {t('memoryShowMore', { count: shown.length - limit })}
          </button>
        ) : null}
      </div>
    </div>
  )
}

const MemoryItem = ({
  memory,
  open,
  busy,
  kindOptions,
  onToggle,
  onUpdate,
  onDelete,
}: {
  memory: Memory
  open: boolean
  busy: boolean
  kindOptions: { value: MemoryKind; label: string }[]
  onToggle: () => void
  onUpdate: (patch: Partial<Pick<Memory, 'text' | 'kind' | 'pinned'>>) => Promise<void>
  onDelete: () => Promise<void>
}) => {
  const t = useTranslate()
  const [editing, setEditing] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [text, setText] = useState(memory.text)

  return (
    <div className={page.rowGroup}>
      <button type="button" className={clsx(page.row, page.rowButton)} aria-expanded={open} onClick={onToggle}>
        <span className={page.main}>
          <span className={clsx(page.title, !open && page.clamp)}>{memory.text}</span>
          <span className={page.sub}>
            {t(kindLabels[memory.kind])} · {day(memory.createdAt)} · {t(memory.createdBy === 'model' ? 'memoryByModel' : 'memoryByUser')}
          </span>
        </span>
        {memory.pinned ? <span className={page.tag} data-tone="on">{t('memoryPinned')}</span> : null}
        <span className={page.chevron} aria-hidden="true">{open ? '−' : '···'}</span>
      </button>
      {open ? (
        <div className={page.detail}>
          {editing ? (
            <>
              <textarea
                className={clsx(page.input, page.textarea)}
                rows={3}
                value={text}
                aria-label={t('memoryEdit')}
                disabled={busy}
                onChange={(event) => setText(event.target.value)}
              />
              <div className={page.actions}>
                <button
                  type="button"
                  className={page.link}
                  disabled={busy}
                  onClick={() => {
                    setText(memory.text)
                    setEditing(false)
                  }}
                >
                  {t('memoryCancel')}
                </button>
                <button
                  type="button"
                  className={clsx(page.button, page.primary)}
                  disabled={busy || text.trim() === ''}
                  onClick={() => void onUpdate({ text }).then(() => setEditing(false))}
                >
                  {t('memorySave')}
                </button>
              </div>
            </>
          ) : (
            <div className={page.detailRow}>
              <label className={page.inline}>
                <Switch checked={memory.pinned} disabled={busy} onChange={(pinned) => void onUpdate({ pinned })} />
                {t('memoryPinned')}
              </label>
              <Select value={memory.kind} options={kindOptions} disabled={busy} onChange={(kind) => void onUpdate({ kind })} />
              <span className={page.spacer} />
              {memory.sourceSession ? (
                <button
                  type="button"
                  className={page.link}
                  onClick={() => {
                    selectSession(memory.sourceSession ?? '')
                    closeSettings()
                  }}
                >
                  {t('memoryOpenSource')}
                </button>
              ) : null}
              <button type="button" className={page.link} disabled={busy} onClick={() => setEditing(true)}>
                {t('memoryEdit')}
              </button>
              <button
                type="button"
                className={clsx(page.link, page.danger)}
                disabled={busy}
                onBlur={() => setConfirming(false)}
                onClick={() => (confirming ? void onDelete() : setConfirming(true))}
              >
                {t(confirming ? 'memoryDeleteConfirm' : 'memoryDelete')}
              </button>
            </div>
          )}
        </div>
      ) : null}
    </div>
  )
}
