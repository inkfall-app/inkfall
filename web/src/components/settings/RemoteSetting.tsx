import clsx from 'clsx'
import { useEffect, useId, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import {
  activateProvider,
  addProvider,
  fetchDraftModels,
  fetchProviders,
  fetchTopUp,
  firstChatModel,
  isLocalService,
  PROVIDER_PRESETS,
  removeProvider,
  updateProvider,
  type ProviderDraft,
  type RemoteProvider,
  type RemoteProviders,
  type TopUpPage,
} from '../../services/remote.js'
import { topUpField } from '../../services/topUpField.js'
import { refreshTools } from '../../services/tools.js'
import { refreshCurrentProfile } from '../../services/workbench.js'
import styles from './SettingsPage.module.css'

type Draft = { preset: string; name: string; baseUrl: string; model: string; apiKey: string; topUpUrl: string }

const emptyDraft: Draft = { preset: '', name: '', baseUrl: '', model: '', apiKey: '', topUpUrl: '' }

/** 接口名的缩写，放在左边的小方块里 */
const initials = (name: string) => {
  const latin = name.match(/[A-Za-z]+/g)
  if (latin && /^[A-Za-z]/.test(name)) {
    return (latin.length > 1 ? latin[0][0] + latin[1][0] : latin[0].slice(0, 2)).toUpperCase()
  }
  return name.slice(0, 1) || '?'
}

const errorText = (failure: unknown) => (failure instanceof Error ? failure.message : String(failure))

export const RemoteSetting = () => {
  const t = useTranslate()
  const formId = useId()
  const [data, setData] = useState<RemoteProviders | null>(null)
  const [loadError, setLoadError] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  // 正在编辑哪一家：已有的 id，或 'new' 表示添加
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState<Draft>(emptyDraft)
  // 编辑已有一家时，没填充值页的话显示内置或自动识别出的地址做参考
  const [topUpGuess, setTopUpGuess] = useState<TopUpPage | null>(null)
  const [models, setModels] = useState<string[]>([])
  const [modelsNote, setModelsNote] = useState('')
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    fetchProviders().then(
      (next) => {
        if (alive) {
          setData(next)
        }
      },
      (failure: unknown) => {
        if (alive) {
          setLoadError(errorText(failure))
        }
      },
    )
    return () => {
      alive = false
    }
  }, [])

  if (!data) {
    return loadError
      ? <p className={styles.error} role="alert">{loadError}</p>
      : <p className={styles.status} role="status">{t('remoteLoading')}</p>
  }

  const run = async (work: () => Promise<void>) => {
    if (busy) {
      return
    }
    setBusy(true)
    setError('')
    setStatus('')
    try {
      await work()
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setBusy(false)
    }
  }

  const changed = (next: RemoteProviders) => {
    setData(next)
    void refreshCurrentProfile()
    void refreshTools()
  }

  const startAdd = (presetId: string) => {
    const preset = PROVIDER_PRESETS.find((item) => item.id === presetId)
    setEditing('new')
    setDraft({ ...emptyDraft, preset: presetId, name: preset?.name ?? '', baseUrl: preset?.baseUrl ?? '' })
    setTopUpGuess(null)
    setModels([])
    setModelsNote('')
    setError('')
    // 本机服务没有密钥可填，选中就直接拉模型列表
    if (preset && isLocalService(preset.baseUrl)) {
      loadModels({ baseUrl: preset.baseUrl })
    }
  }

  const startEdit = (provider: RemoteProvider) => {
    setEditing(provider.id)
    setDraft({ preset: provider.preset, name: provider.name, baseUrl: provider.baseUrl, model: provider.model, apiKey: '', topUpUrl: provider.topUpUrl })
    setTopUpGuess(null)
    void fetchTopUp(provider.id).then((page) => setTopUpGuess(page.source === 'user' ? null : page), () => {})
    setModels([])
    setModelsNote('')
    setError('')
  }

  const cancel = () => {
    setEditing(null)
    setDraft(emptyDraft)
    setModels([])
    setModelsNote('')
  }

  const editingSaved = editing !== null && editing !== 'new'
    ? data.providers.find((item) => item.id === editing)
    : undefined
  const lockedField = (field: string) => Boolean(editingSaved?.active && data.locked.includes(field))

  function loadModels(target: { baseUrl: string; apiKey?: string; id?: string }) {
    void run(async () => {
      setModelsNote(t('remoteModelsLoading'))
      const result = await fetchDraftModels(target)
      if (!result.ok) {
        setModels([])
        setModelsNote(result.error)
        return
      }
      const list = [...new Set(result.models)]
      setModels(list)
      setModelsNote(list.length ? t('remoteModelsFound', { count: list.length }) : t('remoteTestEmpty'))
      if (list.length) {
        setDraft((current) => (current.model ? current : { ...current, model: firstChatModel(list) }))
      }
    })
  }

  const loadDraftModels = () =>
    loadModels({ baseUrl: draft.baseUrl, apiKey: draft.apiKey.trim() || undefined, id: editingSaved?.id })

  const save = () =>
    void run(async () => {
      // 当前那家被环境变量锁定的字段不发
      const body: ProviderDraft = {
        name: draft.name,
        preset: draft.preset || 'custom',
        ...(lockedField('baseUrl') ? {} : { baseUrl: draft.baseUrl }),
        ...(lockedField('model') ? {} : { model: draft.model }),
        ...(lockedField('apiKey') || !draft.apiKey.trim() ? {} : { apiKey: draft.apiKey }),
        ...topUpField(draft.topUpUrl, editingSaved),
      }
      changed(editingSaved ? await updateProvider(editingSaved.id, body) : await addProvider(body))
      cancel()
      setStatus(t('remoteSaved'))
    })

  const activate = (id: string) =>
    void run(async () => {
      changed(await activateProvider(id))
    })

  // 删除要点两次：第一次变成「确认删除」
  const remove = (provider: RemoteProvider) => {
    if (confirmRemove !== provider.id) {
      setConfirmRemove(provider.id)
      return
    }
    setConfirmRemove(null)
    void run(async () => {
      changed(await removeProvider(provider.id))
      if (editing === provider.id) {
        cancel()
      }
    })
  }

  const form = (
    <form
      className={styles.formBlock}
      onSubmit={(event) => {
        event.preventDefault()
        if (draft.baseUrl.trim()) {
          save()
        }
      }}
    >
      <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor={`${formId}-name`}>{t('remoteProviderName')}</label>
        <input
          id={`${formId}-name`}
          className={styles.input}
          value={draft.name}
          placeholder={t('remoteProviderNamePlaceholder')}
          maxLength={40}
          disabled={busy}
          onChange={(event) => setDraft({ ...draft, name: event.target.value })}
        />
      </div>
      <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor={`${formId}-key`}>{t('remoteKey')}</label>
        <input
          id={`${formId}-key`}
          className={styles.input}
          type="password"
          autoComplete="new-password"
          spellCheck={false}
          readOnly={lockedField('apiKey')}
          disabled={busy}
          value={draft.apiKey}
          placeholder={editingSaved?.keySet ? t('remoteKeyKeep') : t(isLocalService(draft.baseUrl) ? 'remoteKeyLocal' : 'remoteKeyPlaceholder')}
          onChange={(event) => setDraft({ ...draft, apiKey: event.target.value })}
          onBlur={() => {
            // 粘完密钥自动拉一次模型列表
            if (draft.apiKey.trim() && draft.baseUrl.trim() && models.length === 0) {
              loadDraftModels()
            }
          }}
        />
      </div>
      <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor={`${formId}-url`}>{t('remoteAddress')}</label>
        <input
          id={`${formId}-url`}
          className={clsx(styles.input, styles.mono)}
          value={draft.baseUrl}
          placeholder="https://api.example.com/v1"
          spellCheck={false}
          readOnly={lockedField('baseUrl')}
          disabled={busy}
          onChange={(event) => setDraft({ ...draft, baseUrl: event.target.value })}
        />
      </div>
      <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor={`${formId}-model`}>{t('remoteModel')}</label>
        <input
          id={`${formId}-model`}
          className={clsx(styles.input, styles.mono)}
          list={`${formId}-models`}
          value={draft.model}
          placeholder={t('remoteModelPlaceholder')}
          spellCheck={false}
          readOnly={lockedField('model')}
          disabled={busy}
          onChange={(event) => setDraft({ ...draft, model: event.target.value })}
        />
        <datalist id={`${formId}-models`}>
          {models.map((id) => <option key={id} value={id} />)}
        </datalist>
        <button type="button" className={styles.link} disabled={busy || !draft.baseUrl.trim()} onClick={loadDraftModels}>
          {t('remoteModelsFetch')}
        </button>
      </div>
      {modelsNote ? <p className={clsx(styles.subWrap, styles.fieldNote)} role="status">{modelsNote}</p> : null}
      <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor={`${formId}-topup`}>{t('remoteTopUp')}</label>
        <input
          id={`${formId}-topup`}
          className={clsx(styles.input, styles.mono)}
          type="url"
          value={draft.topUpUrl}
          placeholder={topUpGuess?.url ?? t('remoteTopUpPlaceholder')}
          spellCheck={false}
          maxLength={500}
          disabled={busy}
          onChange={(event) => setDraft({ ...draft, topUpUrl: event.target.value })}
        />
      </div>
      <p className={clsx(styles.subWrap, styles.fieldNote)}>
        {!draft.topUpUrl.trim() && topUpGuess?.source === 'known'
          ? t('remoteTopUpKnown', { name: topUpGuess.name })
          : !draft.topUpUrl.trim() && topUpGuess?.source === 'detected'
            ? t('remoteTopUpDetected')
            : t('remoteTopUpHint')}
      </p>
      {editingSaved?.active && data.locked.length ? <p className={styles.subWrap}>{t('remoteProviderLocked')}</p> : null}
      <div className={styles.actions}>
        <button type="button" className={styles.link} onClick={cancel}>{t('cancel')}</button>
        <button type="submit" className={clsx(styles.button, styles.primary)} disabled={busy || !draft.baseUrl.trim()}>
          {editingSaved ? t('remoteSave') : t('remoteProviderAdd')}
        </button>
      </div>
    </form>
  )

  return (
    <div className={styles.page} aria-busy={busy}>
      <h3 className={styles.groupTitle}>
        {t('remoteProvidersTitle')}
        <span className={styles.groupMeta}>{t('remoteProvidersHint')}</span>
      </h3>
      <div className={styles.group}>
        {data.providers.length === 0 ? <p className={styles.empty}>{t('remoteProvidersEmpty')}</p> : null}
        {data.providers.map((provider) => {
          const removeBlocked = provider.active && data.route === 'remote'
          return (
            <div key={provider.id} className={styles.rowGroup}>
              <div className={styles.row}>
                <span className={styles.ico} aria-hidden="true">{initials(provider.name)}</span>
                <span className={styles.main}>
                  <span className={styles.title}>
                    {provider.name}
                    {provider.active ? <span className={styles.tag} data-tone="on">{t('remoteProviderActive')}</span> : null}
                  </span>
                  <span className={clsx(styles.sub, styles.mono)}>
                    {!provider.keySet && !provider.keyOptional
                      ? t('remoteProviderNoKey')
                      : !provider.model
                        ? t('remoteProviderNoModel')
                        : `${provider.host} · ${provider.model}`}
                  </span>
                </span>
                <span className={styles.dot} data-tone={provider.configured ? 'ok' : undefined} aria-hidden="true" />
                {!provider.active && provider.configured ? (
                  <button type="button" className={styles.link} disabled={busy} onClick={() => activate(provider.id)}>
                    {t('remoteProviderActivate')}
                  </button>
                ) : null}
                <button
                  type="button"
                  className={styles.link}
                  disabled={busy}
                  aria-expanded={editing === provider.id}
                  onClick={() => (editing === provider.id ? cancel() : startEdit(provider))}
                >
                  {t('skillEdit')}
                </button>
                <button
                  type="button"
                  className={clsx(styles.link, styles.danger)}
                  disabled={busy || removeBlocked}
                  title={removeBlocked ? t('remoteProviderRemoveActive') : undefined}
                  onClick={() => remove(provider)}
                  onBlur={() => setConfirmRemove(null)}
                >
                  {confirmRemove === provider.id ? t('remoteProviderRemoveConfirm') : t('memoryDelete')}
                </button>
              </div>
              {editing === provider.id ? form : null}
            </div>
          )
        })}
      </div>

      <h3 className={styles.groupTitle}>{t('remoteProviderAddTitle')}</h3>
      <div className={styles.group}>
        <div className={styles.presets}>
          {PROVIDER_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className={styles.preset}
              aria-pressed={editing === 'new' && draft.preset === preset.id}
              onClick={() => startAdd(preset.id)}
            >
              {preset.id === 'custom' ? t('remotePresetCustom') : preset.name}
              <span className={styles.sub}>
                {preset.id === 'custom'
                  ? t('remotePresetCustomHint')
                  : data.providers.some((item) => item.preset === preset.id)
                    ? t('remotePresetAdded')
                    : preset.hint}
              </span>
            </button>
          ))}
        </div>
        {editing === 'new' ? form : null}
      </div>
      <p className={clsx(styles.subWrap, styles.footNote)}>{t('remoteProvidersNote')}</p>
      {status ? <p className={styles.status} role="status">{status}</p> : null}
      {error ? <p className={styles.error} role="alert">{error}</p> : null}
    </div>
  )
}
