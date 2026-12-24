import clsx from 'clsx'
import { useEffect, useId, useRef, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import {
  fetchDraftModels,
  fetchRemoteSettings,
  firstChatModel,
  isLocalService,
  PROVIDER_PRESETS,
  testRemoteDraft,
  updateRemoteSettings,
  type RemoteSettings,
  type RemoteSettingsPatch,
  type RemoteSource,
} from '../../services/remote.js'
import { refreshTools } from '../../services/tools.js'
import { invalidateRouteInfo, refreshCurrentProfile } from '../../services/workbench.js'
import { Button } from '../base/Button.js'
import { ErrorDetail } from '../base/ErrorDetail.js'

/** 测试连接失败：message 是给人看的一句话，detail 是接口原话 */
class RemoteTestError extends Error {
  constructor(message: string, readonly detail: string) {
    super(message)
  }
}
import wizard from './SetupDialog.module.css'
import page from './SettingsPage.module.css'
import styles from './ToolsSetting.module.css'

const locked = (source: RemoteSource) => source === 'config' || source === 'env'

export const SetupRemote = ({
  onBack,
  onSaved,
}: {
  onBack: () => void
  onSaved: (settings: RemoteSettings) => void
}) => {
  const t = useTranslate()
  const id = useId()
  const [settings, setSettings] = useState<RemoteSettings | null>(null)
  const [baseUrl, setBaseUrl] = useState('')
  const [model, setModel] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [provider, setProvider] = useState('')
  const [busy, setBusy] = useState(false)
  const [testState, setTestState] = useState<'idle' | 'testing' | 'passed' | 'failed'>('idle')
  const [error, setError] = useState('')
  const [errorDetail, setErrorDetail] = useState('')
  const [models, setModels] = useState<string[]>([])
  const [modelsNote, setModelsNote] = useState('')
  // 换了服务商，上一家还没回来的模型列表就作废
  const modelsRequest = useRef(0)

  useEffect(() => {
    let active = true
    void fetchRemoteSettings().then((next) => {
      if (!active) { return }
      setSettings(next)
      setBaseUrl(next.baseUrl)
      setModel(next.model)
      setProvider(PROVIDER_PRESETS.find((item) => item.baseUrl && item.baseUrl === next.baseUrl)?.id ?? (next.baseUrl ? 'custom' : ''))
    }).catch(() => {
      if (active) { setError(t('setupLoadFailed')) }
    })
    return () => { active = false }
  }, [t])

  useEffect(() => {
    if (testState !== 'passed') {
      return
    }
    const timeout = window.setTimeout(() => setTestState('idle'), 1600)
    return () => window.clearTimeout(timeout)
  }, [testState])

  const clearFeedback = () => {
    setTestState('idle')
    setError('')
    setErrorDetail('')
  }
  const run = async (action: () => Promise<void>, testing = false) => {
    setBusy(true)
    clearFeedback()
    if (testing) {
      setTestState('testing')
    }
    try {
      await action()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
      setErrorDetail(failure instanceof RemoteTestError ? failure.detail : '')
      if (testing) {
        setTestState('failed')
      }
    } finally {
      setBusy(false)
    }
  }
  const loadModels = async (target: { baseUrl: string; apiKey?: string }, local: boolean) => {
    const request = ++modelsRequest.current
    if (local) { setModelsNote(t('remoteModelsLoading')) }
    const result = await fetchDraftModels(target).catch(() => null)
    if (request !== modelsRequest.current) { return }
    if (result?.ok) {
      setModels(result.models)
      setModel((current) => current || firstChatModel(result.models))
    }
    if (local) {
      setModelsNote(!result?.ok
        ? t('setupLocalServiceDown')
        : result.models.length ? t('remoteModelsFound', { count: result.models.length }) : t('remoteTestEmpty'))
    }
  }
  const back = (
    <Button size="m" variant="outlined" className={wizard.back} onClick={onBack} disabled={busy}>{t('setupBack')}</Button>
  )

  if (!settings) {
    return (
      <div className={wizard.form}>
        <div className={wizard.scroll}>
          <p className={error ? styles.error : styles.hint} role={error ? 'alert' : 'status'}>
            {error || t('remoteLoading')}
          </p>
        </div>
        <div className={wizard.actions}>{back}</div>
      </div>
    )
  }

  const urlLocked = locked(settings.sources.baseUrl)
  const modelLocked = locked(settings.sources.model)
  const keyLocked = locked(settings.keySource)
  const ready = baseUrl.trim() !== '' && model.trim() !== ''
  const save = () => run(async () => {
    const patch: RemoteSettingsPatch = {}
    if (!urlLocked) { patch.baseUrl = baseUrl }
    if (!modelLocked) { patch.model = model }
    if (settings.baseUrl && settings.keySet && patch.baseUrl !== undefined &&
        new URL(settings.baseUrl).origin !== new URL(baseUrl.trim()).origin) {
      if (keyLocked) { throw new Error(t('setupKeyLocked')) }
      patch.apiKey = ''
    }
    if (!keyLocked && apiKey.trim()) { patch.apiKey = apiKey }
    const next = await updateRemoteSettings(patch)
    invalidateRouteInfo()
    void refreshCurrentProfile()
    void refreshTools()
    onSaved(next)
  })
  const test = () => run(async () => {
    const result = await testRemoteDraft({ baseUrl, model, apiKey })
    if (!result.ok) {
      // 第一层一句话：鉴权失败说 Key，其余说连不通；接口原话收进详情
      const auth = /\b(401|403)\b/.test(result.message)
      throw new RemoteTestError(t(auth ? 'remoteTestKeyRejected' : 'remoteTestUnreachable'), result.message)
    }
    setTestState('passed')
  }, true)
  const testLabel = t(testState === 'testing' ? 'setupTesting' : testState === 'passed' ? 'setupTestPassed' : 'remoteTest')

  return (
    <form
      className={wizard.form}
      aria-busy={busy && testState !== 'testing'}
      onSubmit={(event) => {
        event.preventDefault()
        if (ready && !busy) { void save() }
      }}
    >
      <div className={wizard.scroll}>
        <div className={page.page}>
          <div className={page.presets} role="radiogroup" aria-label={t('setupProvider')}>
            {PROVIDER_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                role="radio"
                aria-checked={provider === preset.id}
                aria-pressed={provider === preset.id}
                className={page.preset}
                disabled={busy || urlLocked}
                onClick={() => {
                  setProvider(preset.id)
                  if (preset.baseUrl) {
                    setBaseUrl(preset.baseUrl)
                  }
                  setApiKey('')
                  setModels([])
                  setModelsNote('')
                  modelsRequest.current += 1
                  clearFeedback()
                  // 模型名是上一家的，换了地址就不能留着
                  if (preset.baseUrl && preset.baseUrl !== baseUrl && !modelLocked) { setModel('') }
                  if (isLocalService(preset.baseUrl)) { void loadModels({ baseUrl: preset.baseUrl }, true) }
                }}
              >
                {preset.id === 'custom' ? t('remotePresetCustom') : preset.name}
                <span className={page.sub}>{preset.id === 'custom' ? t('remotePresetCustomHint') : preset.hint}</span>
              </button>
            ))}
          </div>
          <div className={page.field}>
            <label className={page.fieldLabel} htmlFor={`${id}-key`}>{t('remoteKey')}</label>
            <input
              id={`${id}-key`} className={page.input} type="password" value={apiKey} disabled={busy}
              readOnly={keyLocked} autoComplete="new-password" spellCheck={false}
              placeholder={t(isLocalService(baseUrl) ? 'remoteKeyLocal' : 'remoteKeyPlaceholder')}
              onChange={(event) => { setApiKey(event.target.value); clearFeedback() }}
              onBlur={() => {
                // 粘完密钥自动拉一次模型列表
                if (apiKey.trim() && baseUrl.trim() && models.length === 0) {
                  void loadModels({ baseUrl, apiKey }, false)
                }
              }}
            />
          </div>
          <div className={page.field}>
            <label className={page.fieldLabel} htmlFor={`${id}-url`}>{t('remoteAddress')}</label>
            <input
              id={`${id}-url`} className={clsx(page.input, page.mono)} type="url" value={baseUrl} disabled={busy}
              readOnly={urlLocked} placeholder="https://api.example.com/v1"
              autoComplete="off" spellCheck={false}
              onChange={(event) => { setBaseUrl(event.target.value); setProvider('custom'); setModelsNote(''); modelsRequest.current += 1; clearFeedback() }}
            />
          </div>
          <div className={page.field}>
            <label className={page.fieldLabel} htmlFor={`${id}-model`}>{t('remoteModel')}</label>
            <input
              id={`${id}-model`} className={clsx(page.input, page.mono)} value={model} disabled={busy}
              list={`${id}-models`}
              readOnly={modelLocked} autoComplete="off" spellCheck={false}
              placeholder={t('remoteModelPlaceholder')}
              onChange={(event) => { setModel(event.target.value); clearFeedback() }}
            />
            <datalist id={`${id}-models`}>
              {models.map((item) => <option key={item} value={item} />)}
            </datalist>
          </div>
          {modelsNote ? <p className={clsx(page.subWrap, page.fieldNote)} role="status">{modelsNote}</p> : null}
          <p className={clsx(page.subWrap, page.footNote)}>{t('setupOptionalKey')}</p>
          {error && testState !== 'failed' && <p className={page.error} role="alert">{error}</p>}
        </div>
      </div>
      <div className={wizard.actions}>
        {back}
        <Button
          size="m" variant="outlined" className={wizard.testButton} data-test-state={testState}
          disabled={busy || !ready} aria-describedby={testState === 'failed' ? `${id}-test-error` : undefined}
          onClick={() => void test()}
        >
          {testState === 'testing' && <span className={wizard.spinner} aria-hidden="true" />}
          {testState === 'passed' && (
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
              <path d="m3.5 8 3 3 6-6" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          )}
          {testLabel}
        </Button>
        <Button size="m" type="submit" disabled={busy || !ready}>{t('remoteSave')}</Button>
      </div>
      <span className={wizard.visuallyHidden} role="status">
        {testState === 'testing' || testState === 'passed' ? testLabel : ''}
      </span>
      {error && testState === 'failed' && (
        <p id={`${id}-test-error`} className={wizard.testError} role="alert">
          {error}
          {errorDetail ? <ErrorDetail detail={errorDetail} /> : null}
        </p>
      )}
    </form>
  )
}
