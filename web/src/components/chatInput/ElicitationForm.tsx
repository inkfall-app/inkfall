import { useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { decideApproval, type FormElicitation } from '../../services/approvals.js'
import {
  buildFormFields,
  getInitialValues,
  prepareFormContent,
  type DraftValue,
  type FormField,
} from '../../services/elicitation.js'
import styles from './ApprovalCards.module.css'
import inputStyles from './McpInput.module.css'

const Field = ({
  model,
  id,
  value,
  busy,
  error,
  onChange,
}: {
  model: FormField
  id: string
  value: DraftValue | undefined
  busy: boolean
  error?: string
  onChange: (value: DraftValue | undefined) => void
}) => {
  const t = useTranslate()
  const { label, field, inputType, zone, options, required } = model
  const title = required ? t('mcpPromptRequired', { name: label }) : label
  const hintId = `${id}-hint`
  const hasHint = !!(field.description || zone)
  const hint = hasHint ? (
    <div id={hintId} className={styles.fieldHint}>
      {field.description ? <div>{field.description}</div> : null}
      {zone ? <div>{t('approvalTimeZone', { zone: zone === 'Z' ? 'UTC' : zone })}</div> : null}
    </div>
  ) : null
  const errorId = `${id}-error`
  const feedback = error ? <div id={errorId} className={styles.error} role="alert">{error}</div> : null
  const describedBy = [hasHint ? hintId : '', error ? errorId : ''].filter(Boolean).join(' ') || undefined
  const controlProps = {
    id,
    disabled: busy,
    'aria-describedby': describedBy,
    'aria-invalid': error ? true : undefined,
  }

  if (field.type === 'array') {
    const selected = Array.isArray(value) ? value : []
    return (
      <fieldset {...controlProps} tabIndex={-1} className={styles.fieldset}>
        <legend>{title}</legend>
        {hint}
        {options.map(({ const: option, title: optionTitle }) => (
          <label key={option} className={styles.check}>
            <input
              type="checkbox"
              checked={selected.includes(option)}
              onChange={(event) => onChange(event.target.checked
                ? [...selected, option] : selected.filter((item) => item !== option))}
            />
            {optionTitle}
          </label>
        ))}
        {feedback}
      </fieldset>
    )
  }
  if (field.type === 'boolean') {
    return (
      <div className={inputStyles.field}>
        <label className={styles.check}>
          <input
            {...controlProps}
            type="checkbox"
            checked={value === true}
            onChange={(event) => onChange(event.target.checked)}
          />
          {title}
        </label>
        {hint}
        {feedback}
      </div>
    )
  }
  const text = typeof value === 'string' ? value : ''
  const selected = options.findIndex((option) => option.const === value)
  const numeric = field.type === 'number' || field.type === 'integer'
  return (
    <div className={inputStyles.field}>
      <label htmlFor={id}>{title}</label>
      {hint}
      {options.length ? (
        <select
          {...controlProps}
          className={inputStyles.control}
          required={required}
          value={selected === -1 ? '' : String(selected)}
          onChange={(event) => {
            const index = event.target.selectedIndex - 1
            onChange(options[index]?.const)
          }}
        >
          <option value="">{t('approvalChooseOption')}</option>
          {options.map(({ const: option, title: optionTitle }, index) => (
            <option key={option} value={index}>{optionTitle}</option>
          ))}
        </select>
      ) : (
        <input
          {...controlProps}
          className={inputStyles.control}
          type={inputType}
          required={required}
          min={numeric ? field.minimum : undefined}
          max={numeric ? field.maximum : undefined}
          step={field.type === 'integer' ? 1 : numeric ? 'any' : zone ? 0.001 : undefined}
          autoComplete={inputType === 'password' ? 'new-password' : 'off'}
          value={text}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
      {feedback}
    </div>
  )
}

export const ElicitationForm = ({
  id,
  item,
  busy,
}: {
  id: string
  item: FormElicitation
  busy: boolean
}) => {
  const t = useTranslate()
  const [fields] = useState(() => buildFormFields(item.schema))
  const [values, setValues] = useState(() => getInitialValues(fields))
  const [error, setError] = useState<ReturnType<typeof prepareFormContent>['error']>()
  return (
    <form
      id={id}
      className={styles.form}
      noValidate
      onSubmit={(event) => {
        event.preventDefault()
        if (busy) {
          return
        }
        const result = prepareFormContent(fields, values)
        setError(result.error)
        if (result.error) {
          document.getElementById(`${id}-${fields.indexOf(result.error.field)}`)?.focus()
        } else {
          void decideApproval(item.id, 'accept', result.content)
        }
      }}
    >
      {fields.map((field, index) => (
        <Field
          key={field.name}
          id={`${id}-${index}`}
          model={field}
          value={values.get(field.name)}
          busy={busy}
          error={error?.field === field ? t(error.key) : undefined}
          onChange={(value) => {
            setValues((previous) => {
              const next = new Map(previous)
              if (value === undefined) {
                next.delete(field.name)
              } else {
                next.set(field.name, value)
              }
              return next
            })
            if (error?.field === field) {
              setError(undefined)
            }
          }}
        />
      ))}
    </form>
  )
}
