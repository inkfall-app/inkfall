import { useEffect, useId, useRef, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { fetchSetupStatus, finishSetup, saveSetupWorkspace, type SetupStatus } from '../../services/setup.js'
import { refreshTools } from '../../services/tools.js'
import { setRoute } from '../../services/workbench.js'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { FolderPicker } from './FolderPicker.js'
import { LocalSetting } from './LocalSetting.js'
import { SetupRemote } from './SetupRemote.js'
import styles from './SetupDialog.module.css'
import toolsStyles from './ToolsSetting.module.css'
import { InkfallLogo } from '../base/InkfallLogo.js'

type Page = 'welcome' | 'remote' | 'local' | 'workspace' | 'done'
const choices = ['remote', 'local'] as const
type Choice = (typeof choices)[number]

const Check = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
    <path d="m3.5 8 3 3 6-6" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)

export const SetupDialog = ({ rerun, onClose }: { rerun: boolean; onClose: () => void }) => {
  const t = useTranslate()
  const id = useId()
  const titleRef = useRef<HTMLHeadingElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const [status, setStatus] = useState<SetupStatus | null>(null)
  const [page, setPage] = useState<Page>('welcome')
  const [opening, setOpening] = useState<{ left: number; top: number; width: number; height: number } | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [workspace, setWorkspace] = useState('')
  const [picking, setPicking] = useState(false)
  const [skippedConnection, setSkippedConnection] = useState(false)
  const visible = rerun || status !== null

  useEffect(() => {
    let active = true
    void fetchSetupStatus().then((next) => {
      if (active && (rerun || (!next.done && !next.remoteConfigured && !next.localEngineReady))) {
        setStatus(next)
        setWorkspace(next.workspace)
      }
    }).catch(() => {
      if (active && rerun) { setError(t('setupLoadFailed')) }
    })
    return () => { active = false }
  }, [rerun, attempt, t])

  useEffect(() => {
    if (visible) { titleRef.current?.focus({ preventScroll: true }) }
  }, [visible, page])

  if (!visible) { return null }

  const go = (next: Page) => {
    setError('')
    setOpening(null)
    setPicking(false)
    setPage(next)
  }
  const openChoice = (choice: Choice, button: HTMLButtonElement) => {
    go(choice)
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches || button.closest('[data-power-saver]')) {
      return
    }
    const card = button.getBoundingClientRect()
    const stage = stageRef.current?.getBoundingClientRect()
    if (stage) {
      setOpening({ left: card.left - stage.left, top: card.top - stage.top, width: card.width, height: card.height })
    }
  }
  const back = () => go('welcome')
  const localReady = status?.localEngineReady && status.modelsDirReady
  const hasConnection = localReady || status?.remoteConfigured
  const close = () => {
    setStatus(null)
    onClose()
  }
  const openWorkspace = (skipped: boolean) => {
    setSkippedConnection(skipped)
    go('workspace')
  }
  const saveWorkspace = async () => {
    setBusy(true)
    setError('')
    try {
      const saved = await saveSetupWorkspace(workspace)
      setWorkspace(saved.workspace)
      void refreshTools()
      go('done')
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }
  const finish = async (skipped: boolean) => {
    setBusy(true)
    setError('')
    try {
      if (!rerun && !skipped && status?.remoteConfigured && !localReady) {
        await setRoute({ route: 'remote' })
        void refreshTools()
      }
      await finishSetup(skipped)
      close()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }

  const title = {
    welcome: 'Inkfall',
    remote: t('setupCloud'),
    local: t('setupLocal'),
    workspace: t('setupStepWorkspace'),
    done: t('setupComplete'),
  }[page]

  const steps = [t('setupStepWelcome'), t('setupStepConnect'), t('setupStepWorkspace'), t('setupStepDone')]
  const step = page === 'welcome' ? 1 : page === 'done' ? 4 : page === 'workspace' ? 3 : 2
  const choiceContent = (choice: Choice, choiceId?: string) => {
    const remote = choice === 'remote'
    const configured = remote ? status?.remoteConfigured : localReady
    return (
      <>
        <svg className={styles.choiceIcon} width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          {remote ? (
            <path d="M7 18h11a4 4 0 0 0 .4-8 6 6 0 0 0-11.6 1A3.5 3.5 0 0 0 7 18Z" />
          ) : (
            <path d="M6 7h12a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1Zm2 4h.01M8 14h.01M12 11h4m-4 3h4" />
          )}
        </svg>
        <strong id={choiceId && `${choiceId}-title`}>{t(remote ? 'setupCloud' : 'setupLocal')}</strong>
        <span id={choiceId && `${choiceId}-description`} className={styles.choiceDescription}>
          {!remote && localReady && status
            ? t('setupModelCount', { count: status.modelCount })
            : t(remote ? 'setupCloudDescription' : 'setupLocalDescription')}
          {configured && choiceId && <span className={styles.visuallyHidden}>{' '}{t('setupConnected')}</span>}
        </span>
        {configured && (
          <span className={styles.badge}>
            <Check />
          </span>
        )}
      </>
    )
  }

  return (
    <Modal
      title={(
        <div className={styles.heading}>
          {page === 'welcome' && <InkfallLogo size={44} />}
          <h1 ref={titleRef} tabIndex={-1} data-modal-initial-focus>{title}</h1>
        </div>
      )}
      trapFocus
      className={styles.panel}
      mainClassName={styles.main}
      onClose={() => {}}
    >
      <ol className={styles.progress} data-step={step} aria-label={t('setupStepProgress', { step, total: steps.length })}>
        {steps.map((label, index) => (
          <li key={label} data-complete={index + 1 < step || undefined} aria-current={index + 1 === step ? 'step' : undefined}>
            <span className={styles.stepDot} aria-hidden="true">{index + 1 < step ? <Check /> : index + 1}</span>
            <span>{label}</span>
          </li>
        ))}
      </ol>
      <div className={styles.stage} ref={stageRef} data-choice={page === 'remote' || page === 'local' ? page : undefined}>
        {status === null ? (
          <>
            <div className={styles.scroll}>
              <p role={error ? 'alert' : 'status'}>{error || t('toolsLoading')}</p>
            </div>
            <div className={styles.actions}>
              <Button size="m" variant="outlined" onClick={close}>{t('cancel')}</Button>
              {error && <Button size="m" onClick={() => { setError(''); setAttempt(attempt + 1) }}>{t('retry')}</Button>}
            </div>
          </>
        ) : page === 'welcome' ? (
          <>
            <div className={styles.scroll}>
              <p className={styles.intro}>{t('setupIntro')}</p>
              <div className={styles.choices}>
                {choices.map((choice) => {
                  const choiceId = `${id}-${choice}`
                  return (
                    <button
                      key={choice}
                      type="button"
                      className={styles.choice}
                      aria-labelledby={`${choiceId}-title`}
                      aria-describedby={`${choiceId}-description`}
                      onClick={(event) => openChoice(choice, event.currentTarget)}
                      disabled={busy}
                    >
                      {choiceContent(choice, choiceId)}
                    </button>
                  )
                })}
              </div>
              {error && <p className={styles.error} role="alert">{error}</p>}
            </div>
            <div className={styles.actions}>
              {rerun && <Button size="m" variant="outlined" onClick={close} disabled={busy}>{t('cancel')}</Button>}
              {hasConnection && <Button size="m" onClick={() => openWorkspace(false)} disabled={busy}>{t('setupContinue')}</Button>}
              {!hasConnection && (
                <Button size="m" variant="outlined" onClick={() => openWorkspace(true)} disabled={busy}>
                  {t('setupSkip')}
                </Button>
              )}
            </div>
          </>
        ) : page === 'workspace' ? (
          <form className={styles.form} onSubmit={(event) => {
            event.preventDefault()
            if (!busy && workspace.trim()) { void saveWorkspace() }
          }}>
            <div className={styles.scroll}>
              <p className={styles.intro}>{t('setupWorkspaceCloud')}</p>
              <p className={styles.intro}>{t('setupWorkspaceLocal')}</p>
              <p className={styles.intro}>{t('setupWorkspaceUndo')}</p>
              <div className={toolsStyles.workspace}>
                <label htmlFor={`${id}-workspace`}>{t('setupStepWorkspace')}</label>
                <div className={toolsStyles.workspaceRow}>
                  <input
                    id={`${id}-workspace`}
                    className={toolsStyles.input}
                    value={workspace}
                    disabled={busy}
                    spellCheck={false}
                    autoComplete="off"
                    onChange={(event) => setWorkspace(event.target.value)}
                  />
                  <Button size="m" variant="outlined" aria-expanded={picking} disabled={busy}
                    onClick={() => setPicking((value) => !value)}>{t('toolsWorkspaceBrowse')}</Button>
                </div>
                {picking && (
                  <div className={styles.folderPicker}>
                    <FolderPicker initial={workspace}
                      disabled={busy} onCancel={() => setPicking(false)} onPick={(path) => {
                        setWorkspace(path)
                        setPicking(false)
                      }} />
                  </div>
                )}
              </div>
              {error && <p className={styles.error} role="alert">{error}</p>}
            </div>
            <div className={styles.actions}>
              <Button size="m" variant="outlined" className={styles.back} onClick={back} disabled={busy}>{t('setupBack')}</Button>
              <Button type="submit" size="m" disabled={busy || !workspace.trim()}>{t('setupContinue')}</Button>
            </div>
          </form>
        ) : page === 'done' ? (
          <>
            <div className={styles.scroll}>
              <ul className={styles.summary}>
                {status.remoteConfigured && <li>{t('setupCloudReady')}</li>}
                {localReady && <li>{t('setupLocalReady', { count: status.modelCount })}</li>}
              </ul>
              {error && <p className={styles.error} role="alert">{error}</p>}
            </div>
            <div className={styles.actions}>
              <Button size="m" variant="outlined" className={styles.back} onClick={() => go('workspace')} disabled={busy}>{t('setupBack')}</Button>
              <Button size="m" onClick={() => void finish(skippedConnection)} disabled={busy}>{t('setupStart')}</Button>
            </div>
          </>
        ) : (
          <>
            {page === 'remote' ? (
              <SetupRemote
                onBack={back}
                onSaved={(remote) => {
                  setStatus({ ...status, remoteConfigured: remote.configured })
                  openWorkspace(false)
                }}
              />
            ) : (
              <LocalSetting
                onBack={back}
                onSaved={({ localEngineReady, modelsDirReady, modelCount }) => {
                  setStatus({ ...status, localEngineReady, modelsDirReady, modelCount })
                  openWorkspace(false)
                }}
              />
            )}
            {opening && (
              <div className={`${styles.choice} ${styles.cardExit}`} style={opening} aria-hidden="true" onAnimationEnd={() => setOpening(null)}>
                {choiceContent(page)}
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  )
}
