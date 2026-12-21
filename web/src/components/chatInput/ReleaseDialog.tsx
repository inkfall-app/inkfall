import { useState } from 'react'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import { RELEASE_MAX_MINUTES, RELEASE_MIN_MINUTES, startRelease } from '../../services/release.js'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import styles from './ReleaseDialog.module.css'

type Choice = '30' | '60' | '120' | 'unlimited' | 'custom'
const CHOICES: [Choice, TranslationKey][] = [
  ['30', 'release30'], ['60', 'release60'], ['120', 'release120'], ['unlimited', 'releaseUnlimited'], ['custom', 'releaseCustom'],
]

/** 开启放手模式：说清会自动做什么、仍然会问什么、怎么撤销，再选时长 */
export const ReleaseDialog = ({ sessionId, onClose }: { sessionId: string; onClose: () => void }) => {
  const t = useTranslate()
  const [choice, setChoice] = useState<Choice>('60')
  const [custom, setCustom] = useState('45')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const customMinutes = Number(custom)
  const customValid = Number.isInteger(customMinutes) && customMinutes >= RELEASE_MIN_MINUTES &&
    customMinutes <= RELEASE_MAX_MINUTES
  const minutes = choice === 'unlimited' ? null : choice === 'custom' ? customMinutes : Number(choice)
  const valid = choice !== 'custom' || customValid

  const start = async () => {
    setBusy(true)
    setError(null)
    try {
      await startRelease(sessionId, minutes)
      onClose()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title={t('releaseDialogTitle')}
      closable
      trapFocus
      onClose={onClose}
      footer={
        <>
          <Button variant="outlined" size="s" onClick={onClose}>{t('cancel')}</Button>
          <Button size="s" disabled={busy || !valid} onClick={() => void start()}>{t('releaseStart')}</Button>
        </>
      }
    >
      <ul className={styles.points}>
        <li>{t('releaseDialogAuto')}</li>
        <li>{t('releaseDialogAsk')}</li>
        <li>{t('releaseDialogOutside')}</li>
        <li>{t('releaseDialogUndo')}</li>
        <li>{t('releaseDialogScope')}</li>
      </ul>
      <fieldset className={styles.durations}>
        <legend>{t('releaseDuration')}</legend>
        {CHOICES.map(([value, label]) => (
          <label key={value} className={styles.choice}>
            <input type="radio" name="release-duration" checked={choice === value} onChange={() => setChoice(value)} />
            {t(label)}
            {value === 'custom' ? (
              <input
                className={styles.custom}
                type="number"
                min={RELEASE_MIN_MINUTES}
                max={RELEASE_MAX_MINUTES}
                step={1}
                value={custom}
                aria-label={t('releaseCustomUnit')}
                aria-invalid={choice === 'custom' && !customValid}
                onFocus={() => setChoice('custom')}
                onChange={(event) => setCustom(event.target.value)}
              />
            ) : null}
            {value === 'custom' ? <span className={styles.unit}>{t('releaseCustomUnit')}</span> : null}
          </label>
        ))}
      </fieldset>
      {error ? <p className={styles.error} role="alert">{error}</p> : null}
    </Modal>
  )
}
