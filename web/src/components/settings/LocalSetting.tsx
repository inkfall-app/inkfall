import { useEffect, useId, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { fetchLocalSettings, updateLocalSettings, type LocalSettings } from '../../services/setup.js'
import { Button } from '../base/Button.js'
import { FolderPicker } from './FolderPicker.js'
import wizard from './SetupDialog.module.css'
import styles from './ToolsSetting.module.css'

export const LocalSetting = ({
  onSaved,
  onBack,
}: {
  onSaved?: (settings: LocalSettings) => void
  onBack?: () => void
}) => {
  const t = useTranslate()
  const id = useId()
  const [settings, setSettings] = useState<LocalSettings | null>(null)
  const [llamaExe, setLlamaExe] = useState('')
  const [modelsDir, setModelsDir] = useState('')
  const [picking, setPicking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    void fetchLocalSettings().then((next) => {
      if (!active) { return }
      setSettings(next)
      setLlamaExe(next.llamaExe)
      setModelsDir(next.modelsDir)
    }).catch(() => {
      if (active) { setError(t('setupLoadFailed')) }
    })
    return () => { active = false }
  }, [t])

  const save = async () => {
    setBusy(true)
    setError('')
    try {
      const next = await updateLocalSettings({ llamaExe, modelsDir })
      setSettings(next)
      setLlamaExe(next.llamaExe)
      setModelsDir(next.modelsDir)
      setSaved(true)
      onSaved?.(next)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }

  const back = onBack && (
    <Button size="m" variant="outlined" className={wizard.back} onClick={onBack} disabled={busy}>
      {t('setupBack')}
    </Button>
  )
  if (!settings) {
    const message = (
      <p className={error ? styles.error : styles.hint} role={error ? 'alert' : 'status'}>
        {error || t('toolsLoading')}
      </p>
    )
    if (onBack) {
      return (
        <div className={wizard.form}>
          <div className={wizard.scroll}>{message}</div>
          <div className={wizard.actions}>{back}</div>
        </div>
      )
    }
    return (
      <div className={styles.tools}>{message}</div>
    )
  }

  const changed = llamaExe !== settings.llamaExe || modelsDir !== settings.modelsDir
  const picker = picking && (
    <FolderPicker
      initial={modelsDir}
      disabled={busy}
      onPick={(path) => {
        setModelsDir(path)
        setSaved(false)
        setError('')
        setPicking(false)
      }}
      onCancel={() => setPicking(false)}
    />
  )
  const fields = (
    <>
      <label className={styles.label} id={`${id}-exe-label`} htmlFor={`${id}-exe`}>{t('setupEnginePath')}</label>
      <div className={styles.workspaceRow}>
        <input
          id={`${id}-exe`}
          aria-labelledby={`${id}-exe-label`}
          aria-describedby={onBack ? `${id}-exe-help` : undefined}
          className={styles.input}
          value={llamaExe}
          placeholder={/Windows/.test(navigator.userAgent) ? 'C:\\llama.cpp\\llama-server.exe' : /Macintosh/.test(navigator.userAgent) ? '/Users/me/llama.cpp/llama-server' : '/home/me/llama.cpp/llama-server'}
          disabled={busy}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => { setLlamaExe(event.target.value); setSaved(false); setError('') }}
        />
      </div>
      <p className={styles.hint} id={onBack ? `${id}-exe-help` : undefined}>
        <a href="https://github.com/ggml-org/llama.cpp/releases" target="_blank" rel="noreferrer">
          {t('setupLlamaReleases')}
        </a>{' · '}{t('setupEngineHelp')}
      </p>
      <label className={styles.label} id={`${id}-models-label`} htmlFor={`${id}-models`}>{t('setupModelsDir')}</label>
      <div className={styles.workspaceRow}>
        <input
          id={`${id}-models`}
          aria-labelledby={`${id}-models-label`}
          className={styles.input}
          value={modelsDir}
          disabled={busy}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => { setModelsDir(event.target.value); setSaved(false); setError('') }}
        />
        <Button size="m" variant="outlined" disabled={busy} onClick={() => setPicking(!picking)}>
          {t('setupBrowse')}
        </Button>
      </div>
      {picker && (onBack ? <div className={wizard.folderPicker}>{picker}</div> : picker)}
      {saved && <p className={styles.hint} role="status">{t('setupLocalSaved', { count: settings.modelCount })}</p>}
      {!saved && !changed && settings.modelsDirReady && (
        <p className={styles.hint} role="status">{t('setupModelCount', { count: settings.modelCount })}</p>
      )}
      {error && <p className={styles.error} role="alert">{error}</p>}
    </>
  )
  return (
    <form
      className={onBack ? wizard.form : styles.workspace}
      aria-busy={busy}
      onSubmit={(event) => {
        event.preventDefault()
        if (!busy && !picking && llamaExe.trim() && modelsDir.trim()) { void save() }
      }}
    >
      {onBack ? <div className={wizard.scroll}><div className={styles.workspace}>{fields}</div></div> : fields}
      <div className={onBack ? wizard.actions : styles.workspaceRow}>
        {back}
        <Button size="m" type="submit" disabled={busy || picking || !llamaExe.trim() || !modelsDir.trim()}>
          {t('remoteSave')}
        </Button>
      </div>
    </form>
  )
}
