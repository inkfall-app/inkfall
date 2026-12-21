import { useEffect, useId, useState } from 'react'
import { askNameGreeting, greetingText, pickGreeting } from '../../services/greeting.js'
import { dismissNamePrompt, setUserName, useSettings } from '../../services/settings.js'
import styles from './Welcome.module.css'

const TYPE_MS = 55

/** 逐字打出来；减少动效或省电时直接显示全文 */
const useTyped = (text: string, instant: boolean) => {
  const [count, setCount] = useState(0)
  const chars = Array.from(text)
  useEffect(() => {
    setCount(0)
    if (instant) {
      return
    }
    let shown = 0
    const timer = window.setInterval(() => {
      shown += 1
      setCount(shown)
      if (shown >= chars.length) {
        window.clearInterval(timer)
      }
    }, TYPE_MS)
    return () => window.clearInterval(timer)
    // chars 由 text 决定
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text, instant])
  const done = instant || count >= chars.length
  return { shown: done ? text : chars.slice(0, count).join(''), done }
}

const prefersReducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true

/** 新对话页的问候：按时段换着说、逐字打出；还没设称呼时问一句，可以当场填 */
export const Greeting = () => {
  const id = useId()
  const locale = useSettings((state) => state.locale)
  const userName = useSettings((state) => state.userName)
  const dismissed = useSettings((state) => state.namePromptDismissed)
  const powerSaver = useSettings((state) => state.powerSaver)
  const asking = !userName && !dismissed
  // 语言或称呼变了就换一句（填完称呼会马上用上）；同一组条件下只挑一次
  const key = `${locale}
${userName}
${dismissed}`
  const [picked, setPicked] = useState(() => ({ key, text: asking ? askNameGreeting(locale) : pickGreeting(locale, userName) }))
  if (picked.key !== key) {
    setPicked({ key, text: asking ? askNameGreeting(locale) : pickGreeting(locale, userName) })
  }
  const current = picked.text
  const [draft, setDraft] = useState('')
  const strings = greetingText[locale]

  const { shown, done } = useTyped(current, powerSaver || prefersReducedMotion())
  const save = () => {
    if (draft.trim()) {
      setUserName(draft)
    }
  }

  return (
    <div className={styles.greetingBlock}>
      <div className={styles.greeting} aria-label={current} role="heading" aria-level={1}>
        <span aria-hidden="true">{shown}</span>
        {!done ? <span className={styles.caret} aria-hidden="true" /> : null}
      </div>
      {asking && done ? (
        <form
          className={styles.nameForm}
          onSubmit={(event) => {
            event.preventDefault()
            save()
          }}
        >
          <label className={styles.visuallyHidden} htmlFor={`${id}-name`}>{strings.namePlaceholder}</label>
          <input
            id={`${id}-name`}
            className={styles.nameInput}
            value={draft}
            maxLength={40}
            placeholder={strings.namePlaceholder}
            autoComplete="off"
            onChange={(event) => setDraft(event.target.value)}
          />
          <button type="submit" className={styles.nameSave} disabled={!draft.trim()}>{strings.nameSave}</button>
          <button type="button" className={styles.nameSkip} onClick={dismissNamePrompt}>{strings.nameSkip}</button>
        </form>
      ) : null}
    </div>
  )
}
