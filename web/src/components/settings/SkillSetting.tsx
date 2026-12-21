import clsx from 'clsx'
import { useCallback, useEffect, useState } from 'react'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import { selectSession } from '../../services/chat/store.js'
import {
  archiveSkill,
  createSkill,
  curateSkills,
  fetchArchivedSkills,
  fetchSkillText,
  fetchSkillVersions,
  fetchSkills,
  mergeSkills,
  restoreSkill,
  revertSkillVersion,
  saveSkill,
  setSkillMeta,
  type ArchivedSkill,
  type Skill,
  type SkillLibrary,
  type SkillOverlap,
  type SkillVersion,
} from '../../services/skills.js'
import { Button } from '../base/Button.js'
import { Switch } from '../base/Switch.js'
import { closeSettings } from './settingsDialogState.js'
import { CacheNotice } from './MemorySetting.js'
import page from './SettingsPage.module.css'
import own from './SkillSetting.module.css'

const time = (timestamp: number) => new Date(timestamp).toLocaleString()
const DAY = 24 * 60 * 60 * 1000

const template = (name: string) =>
  `---\nname: ${name}\ndescription: "一句话：什么任务该用这个技能"\nowner: user\npinned: false\n---\n\n## 步骤\n1. \n\n## 坑\n- \n`

type Filter = 'all' | 'user' | 'model' | 'pinned' | 'cold' | 'archived'

/** 「3 天前」这样的相对时间 */
const ago = (timestamp: number, t: ReturnType<typeof useTranslate>) => {
  const days = Math.floor((Date.now() - timestamp) / DAY)
  if (days <= 0) {
    return t('skillToday')
  }
  return t('skillDaysAgo', { days })
}

/** 设置 → 技能（设计 16）：看、搜、改、锁定、归档技能，看版本记录、撤销改动。 */
export const SkillSetting = () => {
  const t = useTranslate()
  const [library, setLibrary] = useState<SkillLibrary | null>(null)
  const [archived, setArchived] = useState<ArchivedSkill[]>([])
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [open, setOpen] = useState<string | null>(null)
  const [showOverlaps, setShowOverlaps] = useState(false)
  const skills = library?.skills ?? null

  const load = useCallback(() => {
    Promise.all([fetchSkills(), fetchArchivedSkills()])
      .then(([next, archive]) => {
        setLibrary(next)
        setArchived(archive)
      })
      .catch((cause: unknown) => setError(`${t('skillLoadFailed')}: ${cause instanceof Error ? cause.message : String(cause)}`))
  }, [t])
  useEffect(load, [load])

  const run = async (operation: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await operation()
      load()
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const all = skills ?? []
  const counts: Record<Filter, number> = {
    all: all.length,
    user: all.filter((skill) => skill.owner === 'user').length,
    model: all.filter((skill) => skill.owner === 'model').length,
    pinned: all.filter((skill) => skill.pinned).length,
    cold: all.filter((skill) => skill.state === 'cold').length,
    archived: archived.length,
  }
  const filterLabels: Record<Filter, TranslationKey> = {
    all: 'memoryFilterAll',
    user: 'skillOwnerUser',
    model: 'skillOwnerModel',
    pinned: 'skillPinned',
    cold: 'skillCold',
    archived: 'skillFilterArchived',
  }
  const needle = query.trim().toLowerCase()
  const match = (name: string, description: string) =>
    !needle || name.toLowerCase().includes(needle) || description.toLowerCase().includes(needle)
  const shown = all.filter((skill) =>
    (filter === 'all' || (filter === 'user' && skill.owner === 'user') || (filter === 'model' && skill.owner === 'model') ||
      (filter === 'pinned' && skill.pinned) || (filter === 'cold' && skill.state === 'cold')) &&
    match(skill.name, skill.description))
  const shownArchived = archived.filter((item) => match(item.name, item.description))

  return (
    <div className={page.page}>
      <p className={page.intro}>{t('skillIntro')}</p>
      <CacheNotice text="skillCacheNotice" />

      <div className={page.toolbar}>
        <input
          type="search"
          className={page.search}
          value={query}
          placeholder={t('skillSearch')}
          aria-label={t('skillSearch')}
          onChange={(event) => setQuery(event.target.value)}
        />
        <button
          type="button"
          className={page.button}
          disabled={busy}
          title={t('skillCuratorHint')}
          onClick={() =>
            void run(async () => {
              const result = await curateSkills()
              setNotice(t('skillCurateDone', { archived: result.archived.length, cold: result.cold.length }))
            })
          }
        >
          {t('skillCurateShort')}
        </button>
        <button
          type="button"
          className={clsx(page.button, page.primary)}
          aria-expanded={creating}
          onClick={() => setCreating(!creating)}
        >
          {t('skillNewButton')}
        </button>
      </div>

      {creating ? (
        <form
          className={clsx(page.group, page.addForm)}
          onSubmit={(event) => {
            event.preventDefault()
            const name = newName.trim()
            void run(async () => {
              await createSkill(name, template(name))
              setNewName('')
              setCreating(false)
              setOpen(name)
            })
          }}
        >
          <div className={page.field}>
            <input
              className={page.input}
              value={newName}
              placeholder={t('skillNewPlaceholder')}
              aria-label={t('skillNewPlaceholder')}
              disabled={busy}
              onChange={(event) => setNewName(event.target.value)}
            />
            <button type="button" className={page.link} onClick={() => setCreating(false)}>{t('memoryCancel')}</button>
            <button type="submit" className={clsx(page.button, page.primary)} disabled={busy || newName.trim() === ''}>
              {t('skillNew')}
            </button>
          </div>
        </form>
      ) : null}

      <div className={page.chips} role="group" aria-label={t('memoryFilterLabel')}>
        {(Object.keys(filterLabels) as Filter[]).filter((key) => key === 'all' || counts[key]).map((key) => (
          <button key={key} type="button" className={page.chip} aria-pressed={filter === key} onClick={() => setFilter(key)}>
            {t(filterLabels[key])} {counts[key]}
          </button>
        ))}
      </div>

      {notice !== null ? <p className={page.status} role="status">{notice}</p> : null}
      {error !== null ? <p className={page.error} role="alert">{error}</p> : null}

      <div className={page.group}>
        {skills === null ? <p className={page.empty}>{t('toolsLoading')}</p> : null}
        {filter === 'archived' ? (
          shownArchived.map((item) => (
            <div key={item.id} className={page.row}>
              <span className={page.main}>
                <span className={page.title}>{item.name}</span>
                <span className={page.sub}>{item.description}</span>
              </span>
              <span className={page.sub}>{t('skillArchivedAt', { time: time(item.archivedAt) })}</span>
              <button type="button" className={page.link} disabled={busy} onClick={() => void run(() => restoreSkill(item.id))}>
                {t('skillRestore')}
              </button>
            </div>
          ))
        ) : (
          <>
            {skills !== null && shown.length === 0 ? (
              <p className={page.empty}>{all.length === 0 ? t('skillEmpty') : t('skillNoMatch')}</p>
            ) : null}
            {shown.map((skill) => (
              <SkillItem
                key={skill.name}
                skill={skill}
                busy={busy}
                run={run}
                open={open === skill.name}
                onToggle={() => setOpen(open === skill.name ? null : skill.name)}
              />
            ))}
          </>
        )}
      </div>

      <p className={clsx(page.subWrap, page.footNote)} title={t('skillCuratorHint')}>
        {library?.curator.lastRunAt
          ? t('skillCuratorLast', { time: time(library.curator.lastRunAt) })
          : t('skillCuratorNever')}
        {library?.curator.archived.length
          ? t('skillCuratorArchived', {
              names: library.curator.archived.slice(0, 3).map((item) => `「${item.name}」`).join(''),
            })
          : ''}
        {library?.overlaps.length ? (
          <>
            {t('skillOverlapsShort', { count: library.overlaps.length })}
            <button type="button" className={page.link} aria-expanded={showOverlaps} onClick={() => setShowOverlaps(!showOverlaps)}>
              {t(showOverlaps ? 'localShowLess' : 'skillOverlapsLook')}
            </button>
          </>
        ) : null}
      </p>
      {showOverlaps && library?.overlaps.length ? (
        <div className={clsx(page.group, page.addForm)}>
          {library.overlaps.map((pair) => (
            <OverlapRow key={`${pair.a}|${pair.b}`} pair={pair} busy={busy} run={run} />
          ))}
        </div>
      ) : null}
    </div>
  )
}

/** 可能重叠的两个技能：合并要用户点，并且再确认一次 */
const OverlapRow = ({
  pair,
  busy,
  run,
}: {
  pair: SkillOverlap
  busy: boolean
  run: (operation: () => Promise<void>) => Promise<void>
}) => {
  const t = useTranslate()
  const [confirm, setConfirm] = useState<{ from: string; into: string } | null>(null)
  return (
    <div className={own.overlap}>
      <span>
        <strong>{pair.a}</strong>、<strong>{pair.b}</strong>
      </span>
      {confirm ? (
        <>
          <Button
            variant="primary"
            size="s"
            disabled={busy}
            onClick={() => void run(() => mergeSkills(confirm.from, confirm.into))}
          >
            {t('skillMergeConfirm', confirm)}
          </Button>
          <Button variant="outlined" size="s" disabled={busy} onClick={() => setConfirm(null)}>
            {t('memoryCancel')}
          </Button>
        </>
      ) : (
        [
          { from: pair.b, into: pair.a },
          { from: pair.a, into: pair.b },
        ].map((option) => (
          <Button key={option.from} variant="outlined" size="s" disabled={busy} onClick={() => setConfirm(option)}>
            {t('skillMergeInto', option)}
          </Button>
        ))
      )}
    </div>
  )
}

const SkillItem = ({
  skill,
  busy,
  run,
  open: expanded,
  onToggle,
}: {
  skill: Skill
  busy: boolean
  run: (operation: () => Promise<void>) => Promise<void>
  open: boolean
  onToggle: () => void
}) => {
  const t = useTranslate()
  const [open, setOpen] = useState<'none' | 'view' | 'edit' | 'versions'>('none')
  const [text, setText] = useState('')
  const [file, setFile] = useState('SKILL.md')
  const [versions, setVersions] = useState<SkillVersion[]>([])
  const [confirming, setConfirming] = useState(false)

  const show = (mode: 'view' | 'edit', target = 'SKILL.md') =>
    void run(async () => {
      setText(await fetchSkillText(skill.name, target))
      setFile(target)
      setOpen(mode)
    })

  const coldDays = Math.floor((Date.now() - skill.lastUsedAt) / DAY)

  return (
    <div className={page.rowGroup}>
      <button type="button" className={clsx(page.row, page.rowButton)} aria-expanded={expanded} onClick={onToggle}>
        <span className={page.main}>
          <span className={page.title}>
            {skill.name}
            {skill.pinned ? <span className={page.tag}>{t('skillPinned')}</span> : null}
            {skill.state === 'cold' ? (
              <span className={page.tag} data-tone="warn" title={t('skillColdHint', { days: coldDays, left: Math.max(0, 90 - coldDays) })}>
                {t('skillCold')}
              </span>
            ) : null}
          </span>
          <span className={page.sub} title={skill.description}>{skill.description}</span>
        </span>
        <span className={clsx(page.sub, page.rowMeta)}>
          {ago(skill.lastUsedAt, t)} · {t('skillViews', { count: skill.usage?.views ?? 0 })}
        </span>
        <span className={page.chevron} aria-hidden="true">{expanded ? '−' : '···'}</span>
      </button>
      {expanded ? (
        <div className={page.detail}>
          <p className={page.subWrap}>
            {t(skill.owner === 'user' ? 'skillOwnerUser' : 'skillOwnerModel')}
            {' · '}{t('skillChars', { count: skill.chars })}
            {skill.files.length ? ` · ${t('skillFiles', { count: skill.files.length })}` : ''}
            {' · '}{t('skillLastUsed', { time: time(skill.lastUsedAt) })}
          </p>
          <div className={page.detailRow}>
            <label className={page.inline} title={t('skillPinHint')}>
              <Switch checked={skill.pinned} disabled={busy} onChange={(pinned) => void run(() => setSkillMeta(skill.name, { pinned }))} />
              {t('skillPinned')}
            </label>
            <label className={page.inline} title={t('skillModelEditableHint')}>
              <Switch
                checked={skill.owner === 'model'}
                disabled={busy}
                onChange={(on) => void run(() => setSkillMeta(skill.name, { owner: on ? 'model' : 'user' }))}
              />
              {t('skillModelEditable')}
            </label>
            <span className={page.spacer} />
            <button type="button" className={page.link} disabled={busy} onClick={() => (open === 'view' ? setOpen('none') : show('view'))}>
              {t('skillView')}
            </button>
            <button type="button" className={page.link} disabled={busy} onClick={() => show('edit')}>
              {t('skillEdit')}
            </button>
            <button
              type="button"
              className={page.link}
              disabled={busy}
              onClick={() =>
                open === 'versions'
                  ? setOpen('none')
                  : void run(async () => {
                      setVersions(await fetchSkillVersions(skill.name))
                      setOpen('versions')
                    })
              }
            >
              {t('skillVersions')}
            </button>
            <button
              type="button"
              className={clsx(page.link, page.danger)}
              disabled={busy}
              onBlur={() => setConfirming(false)}
              onClick={() => (confirming ? void run(() => archiveSkill(skill.name)) : setConfirming(true))}
            >
              {t(confirming ? 'skillArchiveConfirm' : 'skillArchive')}
            </button>
          </div>
          {open === 'view' || open === 'edit' ? (
            <div className={own.panel}>
              {skill.files.length ? (
                <div className={own.files}>
                  {['SKILL.md', ...skill.files].map((name) => (
                    <button
                      key={name}
                      type="button"
                      className={name === file ? own.fileActive : own.file}
                      disabled={busy}
                      onClick={() => show(open, name)}
                    >
                      {name}
                    </button>
                  ))}
                </div>
              ) : null}
              <textarea
                className={own.content}
                rows={16}
                value={text}
                readOnly={open === 'view' || file !== 'SKILL.md'}
                disabled={busy}
                onChange={(event) => setText(event.target.value)}
              />
              {open === 'edit' && file === 'SKILL.md' ? (
                <div className={page.actions}>
                  <button type="button" className={page.link} disabled={busy} onClick={() => setOpen('none')}>
                    {t('memoryCancel')}
                  </button>
                  <button
                    type="button"
                    className={clsx(page.button, page.primary)}
                    disabled={busy}
                    onClick={() => void run(async () => {
                      await saveSkill(skill.name, text)
                      setOpen('none')
                    })}
                  >
                    {t('memorySave')}
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}
          {open === 'versions' ? (
            <ul className={own.versions}>
              {versions.length === 0 ? <li className={page.subWrap}>{t('skillNoVersions')}</li> : null}
              {versions.map((version) => (
                <li key={version.id} className={own.version}>
                  <span>{time(version.at)}</span>
                  <span>{version.file}</span>
                  <span>
                    {t(version.revertOf ? 'skillVersionRevert' : version.before === null ? 'skillVersionCreate'
                      : version.after === null ? 'skillVersionRemove' : 'skillVersionChange')}
                    {' · '}
                    {t(version.by === 'model' ? 'skillOwnerModel' : 'skillOwnerUser')}
                  </span>
                  {version.sessionId ? (
                    <button
                      type="button"
                      className={page.link}
                      onClick={() => {
                        selectSession(version.sessionId ?? '')
                        closeSettings()
                      }}
                    >
                      {t('memoryOpenSource')}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className={page.link}
                    disabled={busy}
                    onClick={() => void run(async () => {
                      await revertSkillVersion(version.id)
                      setVersions(await fetchSkillVersions(skill.name))
                    })}
                  >
                    {t('skillRevert')}
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
