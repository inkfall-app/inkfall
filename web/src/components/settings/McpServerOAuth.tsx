import { useEffect, useRef, useState } from 'react'
import { useTranslate, type TranslationMessage } from '../../i18n/index.js'
import {
  fetchMcpServers,
  logoutMcpOAuth,
  mcpErrorMessage,
  startMcpOAuth,
  updateMcpServer,
  type McpOAuthPatch,
  type McpOAuthStart,
  type McpServer,
  type McpServerStatus,
} from '../../services/mcp.js'
import { useSettings } from '../../services/settings.js'
import { copyText } from '../../utils/clipboard.js'
import { Button } from '../base/Button.js'
import { ErrorDetail } from '../base/ErrorDetail.js'
import { Modal } from '../base/Modal.js'
import { McpOAuthClientForm } from './McpOAuthClientFields.js'
import { formatMcpExpiry, getMcpAuthStatus, isMcpLoginSettled } from './mcpOAuth.js'
import styles from './McpSetting.module.css'

type Registration = Extract<McpOAuthStart, { auth: 'needs_client' }>
type Wait = { url: URL; needsLink: boolean; deadline: number; initial: McpServerStatus }
export type McpServerPoll = (
  id: string,
  signal: AbortSignal
) => Promise<McpServer | null | undefined>

const pollInterval = 2000
const waitLimit = 5 * 60 * 1000

// Keep a handle to the blank tab for navigation, but detach its opener before any external page loads.
const openLoginTab = () => {
  let tab: Window | null = null
  try {
    tab = window.open('about:blank', '_blank')
    if (tab) {
      tab.opener = null
    }
    return tab
  } catch {
    tab?.close()
    return null
  }
}

const navigateLoginTab = (tab: Window | null, url: URL) => {
  if (!tab || tab.closed) {
    return false
  }
  try {
    const link = tab.document.createElement('a')
    link.href = url.href
    link.rel = 'noopener noreferrer'
    link.referrerPolicy = 'no-referrer'
    tab.document.body.append(link)
    link.click()
    return true
  } catch {
    return false
  }
}

const warningTone = {
  borderColor: 'var(--dsw-static-amber-600)',
  backgroundColor: 'var(--dsw-static-amber-100)',
  color: 'var(--dsw-static-amber-900)',
}

export const McpAuthBadge = ({ status }: { status: McpServerStatus }) => {
  const t = useTranslate()
  const locale = useSettings((state) => state.locale)
  const badge = getMcpAuthStatus(status.auth)
  if (!badge) {
    return null
  }
  const time = status.auth === 'logged_in' ? formatMcpExpiry(status.expiresAt, locale) : null
  return (
    <span className={styles.tag} style={badge.tone === 'warning' ? warningTone : undefined}>
      {time ? t('mcpLoggedInUntil', { time }) : t(badge.label)}
    </span>
  )
}

export const McpServerOAuth = ({
  server,
  busy,
  run,
  onServerChange,
  pollServer,
}: {
  server: McpServer
  busy: boolean
  run: (operation: () => Promise<void>) => Promise<void>
  onServerChange: (server: McpServer) => void
  pollServer: McpServerPoll
}) => {
  const t = useTranslate()
  const { id, status, oauth } = server
  const [waiting, setWaiting] = useState<Wait | null>(null)
  const [registration, setRegistration] = useState<Registration | null>(null)
  const [copyResult, setCopyResult] = useState<'copied' | 'mcpOAuthCopyFailed' | null>(null)
  const [waitFailure, setWaitFailure] = useState<(TranslationMessage & { detail?: string }) | null>(null)
  const [logout, setLogout] = useState<{ forgetClient: boolean; error?: string } | null>(null)
  const cancelStart = useRef<(() => void) | null>(null)

  useEffect(() => () => cancelStart.current?.(), [])
  useEffect(() => {
    if (!waiting) {
      return
    }
    const controller = new AbortController()
    let pending = false
    const poll = async () => {
      if (pending || controller.signal.aborted || Date.now() >= waiting.deadline) {
        return
      }
      pending = true
      try {
        const next = await pollServer(id, controller.signal)
        if (controller.signal.aborted || next === undefined) {
          return
        }
        if (!next) {
          setWaitFailure({ key: 'mcpOAuthServerMissing' })
          setWaiting(null)
          return
        }
        if (isMcpLoginSettled(next.status, waiting.initial)) {
          setWaiting(null)
        }
      } catch (cause) {
        if (!controller.signal.aborted) {
          setWaitFailure({ key: 'mcpLoadFailed', detail: mcpErrorMessage(cause) })
          setWaiting(null)
        }
      } finally {
        pending = false
      }
    }
    const refresh = () => void poll()
    const interval = window.setInterval(refresh, pollInterval)
    const timeout = window.setTimeout(() => {
      controller.abort()
      setWaitFailure({ key: 'mcpOAuthTimedOut' })
      setWaiting(null)
    }, Math.max(0, waiting.deadline - Date.now()))
    window.addEventListener('focus', refresh)
    return () => {
      controller.abort()
      window.clearInterval(interval)
      window.clearTimeout(timeout)
      window.removeEventListener('focus', refresh)
    }
  }, [id, pollServer, waiting])

  const saveClient = async (oauth: McpOAuthPatch) => {
    const next = await updateMcpServer(id, { oauth })
    onServerChange(next)
    // The public client can also be an automatic registration. PATCH clears the manual entry.
    if (oauth.clientId === null && next.oauth?.clientId) {
      onServerChange(await logoutMcpOAuth(id, true))
      if (!server.ownerPlugin && next.oauth.scopes.length) {
        onServerChange(await updateMcpServer(id, { oauth: { scopes: next.oauth.scopes } }))
      }
    }
  }

  const login = (save?: { patch: McpOAuthPatch; onSaved: () => void }) =>
    void run(async () => {
      const tab = openLoginTab()
      const controller = new AbortController()
      cancelStart.current = () => {
        controller.abort()
        tab?.close()
      }
      let opened = false
      setWaitFailure(null)
      try {
        if (save) {
          await saveClient(save.patch)
          save.onSaved()
        }
        controller.signal.throwIfAborted()
        const result = await startMcpOAuth(id, controller.signal)
        if ('redirectUri' in result) {
          setCopyResult(null)
          setRegistration(result)
          tab?.close()
        }
        // Read the status after start sets its pending-login message, before the tab can return.
        const current = (await fetchMcpServers(controller.signal)).find((item) => item.id === id)
        controller.signal.throwIfAborted()
        if (!current) {
          setWaitFailure({ key: 'mcpOAuthServerMissing' })
          return
        }
        onServerChange(current)
        if ('authorizationUrl' in result) {
          const url = URL.parse(result.authorizationUrl)
          if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
            setWaitFailure({ key: 'mcpOAuthInvalidUrl' })
            return
          }
          opened = navigateLoginTab(tab, url)
          setRegistration(null)
          setWaiting({
            url,
            needsLink: !opened,
            deadline: Date.now() + waitLimit,
            initial: current.status,
          })
        }
      } catch (cause) {
        if (!controller.signal.aborted) {
          throw cause
        }
      } finally {
        cancelStart.current = null
        if (!opened) {
          tab?.close()
        }
      }
    })

  const loggedIn = status.auth === 'logged_in'
  const authError = status.authError || registration?.authError || registration?.error
  const oauthDisabled = busy || waiting !== null
  const clientKey = JSON.stringify(oauth)
  const canConnect = !server.ownerPlugin || server.enabled
  const showLogin = canConnect && (loggedIn || (!registration && ['needs_login', 'needs_client'].includes(status.auth)))

  return (
    <div className={styles.section}>
      {status.authScopes?.length ? (
        <p className={styles.hint}>{t('mcpOAuthScopesValue', { scopes: status.authScopes.join(', ') })}</p>
      ) : null}
      {authError ? <p className={styles.hint}>{authError}</p> : null}
      {showLogin ? (
        <div className={styles.actions}>
          <Button variant="outlined" size="s" disabled={oauthDisabled} onClick={() => login()}>
            {t(loggedIn ? 'mcpOAuthRelogin' : status.auth === 'needs_client' ? 'mcpOAuthRegister' : 'mcpOAuthLogin')}
          </Button>
          {loggedIn || (server.fixedOAuthClient && status.auth === 'needs_client') ? (
            <Button
              variant="outlined"
              size="s"
              disabled={oauthDisabled}
              onClick={() => setLogout({ forgetClient: false })}
            >
              {t('mcpOAuthLogout')}
            </Button>
          ) : null}
        </div>
      ) : null}
      {!canConnect && loggedIn ? (
        <Button variant="outlined" size="s" disabled={oauthDisabled} onClick={() => setLogout({ forgetClient: false })}>
          {t('mcpOAuthLogout')}
        </Button>
      ) : null}
      {waiting && canConnect ? (
        <div className={styles.section}>
          <p className={styles.hint}>{t('mcpOAuthLoginHost', { host: waiting.url.host })}</p>
          {waiting.needsLink ? (
            <a className={styles.link} href={waiting.url.href} target="_blank" rel="noopener noreferrer">
              {t('mcpOAuthOpenPage')}
            </a>
          ) : null}
          <div className={styles.actions}>
            <p className={styles.hint} role="status">{t('mcpOAuthWaiting')}</p>
            <button className={styles.link} type="button" onClick={() => setWaiting(null)}>
              {t('mcpOAuthCancelWaiting')}
            </button>
          </div>
        </div>
      ) : null}
      {waitFailure ? (
        <p className={styles.error} role="alert">
          {t(waitFailure.key, waitFailure.params)}
          {waitFailure.detail ? <ErrorDetail detail={waitFailure.detail} /> : null}
        </p>
      ) : null}
      {registration && canConnect ? (
        <div className={styles.panel}>
          <p className={styles.hint}>{t('mcpOAuthRegistrationHint')}</p>
          <p className={styles.hint}>{t('mcpOAuthRedirectHint')}</p>
          <div className={styles.actions}>
            <code className={styles.mono}>{registration.redirectUri}</code>
            <Button
              variant="outlined"
              size="s"
              onClick={async () =>
                setCopyResult(await copyText(registration.redirectUri) ? 'copied' : 'mcpOAuthCopyFailed')
              }
            >
              {t('copy')}
            </Button>
            {copyResult ? <span className={styles.hint} role="status">{t(copyResult)}</span> : null}
          </div>
          <McpOAuthClientForm
            key={clientKey}
            saved={oauth}
            required
            readOnlyClient={server.fixedOAuthClient}
            readOnlyScopes={Boolean(server.ownerPlugin)}
            disabled={oauthDisabled}
            onSave={(patch, onSaved) => login({ patch, onSaved })}
          />
        </div>
      ) : null}
      <details>
        <summary className={styles.disclosure}>{t('mcpOAuthClientSettings')}</summary>
        <div className={styles.panel}>
          <McpOAuthClientForm
            key={clientKey}
            saved={oauth}
            readOnlyClient={server.fixedOAuthClient}
            readOnlyScopes={Boolean(server.ownerPlugin)}
            disabled={oauthDisabled}
            onSave={(patch, onSaved) =>
              void run(async () => {
                await saveClient(patch)
                onSaved()
              })
            }
          />
        </div>
      </details>
      {logout ? (
        <Modal
          title={t('mcpOAuthLogoutConfirm')}
          trapFocus
          onClose={() => {
            if (!busy) {
              setLogout(null)
            }
          }}
          footer={
            <div className={styles.actions}>
              <Button variant="outlined" size="s" data-modal-initial-focus disabled={busy} onClick={() => setLogout(null)}>
                {t('cancel')}
              </Button>
              <Button
                variant="danger"
                size="s"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    try {
                      onServerChange(await logoutMcpOAuth(id, logout.forgetClient))
                      setRegistration(null)
                      setWaitFailure(null)
                      setLogout(null)
                    } catch (cause) {
                      setLogout({ ...logout, error: mcpErrorMessage(cause) })
                    }
                  })
                }
              >
                {t('mcpOAuthLogout')}
              </Button>
            </div>
          }
        >
          <label className={styles.radio}>
            <input
              type="checkbox"
              checked={logout.forgetClient}
              disabled={busy}
              onChange={(event) => setLogout({ ...logout, forgetClient: event.target.checked })}
            />
            {t('mcpOAuthForgetClient')}
          </label>
          {logout.error ? <p className={styles.error} role="alert">{logout.error}</p> : null}
        </Modal>
      ) : null}
    </div>
  )
}
