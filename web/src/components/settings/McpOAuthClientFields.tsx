import { useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import type { McpOAuthPatch, McpServer } from '../../services/mcp.js'
import { Button } from '../base/Button.js'
import { emptyOAuthDraft, oauthForEdit, type OAuthDraft } from './mcpOAuth.js'
import styles from './McpSetting.module.css'

export const McpOAuthClientFields = ({
  draft,
  saved,
  required = false,
  disabled,
  readOnlyClient = false,
  readOnlyScopes = false,
  onChange,
}: {
  draft: OAuthDraft
  saved?: McpServer['oauth']
  required?: boolean
  disabled: boolean
  readOnlyClient?: boolean
  readOnlyScopes?: boolean
  onChange: (draft: OAuthDraft) => void
}) => {
  const t = useTranslate()
  const clientChanged = Boolean(saved?.clientId && draft.clientId.trim() !== saved.clientId)
  return (
    <>
      <label className={styles.field}>
        <span>{t(required ? 'mcpOAuthClientIdRequired' : 'mcpOAuthClientId')}</span>
        <input
          className={styles.input}
          value={draft.clientId}
          required={required || Boolean(draft.clientSecret)}
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
          readOnly={readOnlyClient}
          onChange={(event) => onChange({ ...draft, clientId: event.target.value })}
        />
        {clientChanged ? (
          <span className={styles.hint}>{t('mcpOAuthClientChangeHint')}</span>
        ) : null}
      </label>
      <label className={styles.field}>
        <span>{t('mcpOAuthClientSecret')}</span>
        <input
          className={styles.input}
          type="password"
          autoComplete="new-password"
          value={draft.clientSecret}
          disabled={disabled}
          onChange={(event) =>
            onChange({ ...draft, clientSecret: event.target.value, clearSecret: false })
          }
        />
      </label>
      {saved?.hasClientSecret ? (
        <div className={styles.actions}>
          <span className={styles.hint}>
            {t(draft.clearSecret ? 'mcpOAuthSecretWillClear' : 'mcpOAuthSecretSaved')}
          </span>
          <Button
            variant="outlined"
            size="s"
            disabled={disabled || clientChanged}
            onClick={() =>
              onChange({ ...draft, clientSecret: '', clearSecret: !draft.clearSecret })
            }
          >
            {t(draft.clearSecret ? 'cancel' : 'mcpOAuthClearSecret')}
          </Button>
        </div>
      ) : null}
      <label className={styles.field}>
        <span>{t('mcpOAuthScopes')}</span>
        <span className={styles.hint}>{t('mcpOAuthScopesHint')}</span>
        <input
          className={styles.input}
          value={draft.scopes}
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
          readOnly={readOnlyScopes}
          onChange={(event) => onChange({ ...draft, scopes: event.target.value })}
        />
      </label>
    </>
  )
}

export const McpOAuthClientForm = ({
  saved,
  required = false,
  disabled,
  readOnlyClient = false,
  readOnlyScopes = false,
  onSave,
}: {
  saved: McpServer['oauth']
  required?: boolean
  disabled: boolean
  readOnlyClient?: boolean
  readOnlyScopes?: boolean
  onSave: (patch: McpOAuthPatch, onSaved: () => void) => void
}) => {
  const t = useTranslate()
  const [draft, setDraft] = useState(() => ({
    ...emptyOAuthDraft,
    clientId: saved?.clientId ?? '',
    scopes: saved?.scopes.join(' ') ?? '',
  }))
  const patch = oauthForEdit(draft, saved)
  if (readOnlyClient) {
    delete patch.clientId
  }
  if (readOnlyScopes) {
    delete patch.scopes
  }
  const id = draft.clientId.trim()
  const canSave = required
    ? Boolean(id)
    : Object.keys(patch).length > 0 && (Boolean(id) || !draft.clientSecret)

  return (
    <form
      className={styles.section}
      onSubmit={(event) => {
        event.preventDefault()
        if (!disabled && canSave) {
          onSave(required && !readOnlyClient ? { ...patch, clientId: id } : patch, () =>
            setDraft((current) => ({ ...current, clientSecret: '', clearSecret: false }))
          )
        }
      }}
    >
      <McpOAuthClientFields
        draft={draft}
        saved={saved}
        required={required}
        disabled={disabled}
        readOnlyClient={readOnlyClient}
        readOnlyScopes={readOnlyScopes}
        onChange={setDraft}
      />
      <div className={styles.actions}>
        <Button type="submit" size="s" disabled={disabled || !canSave}>
          {t(required ? 'mcpOAuthSaveAndLogin' : 'mcpSaveSecrets')}
        </Button>
      </div>
    </form>
  )
}
