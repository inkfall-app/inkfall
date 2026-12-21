import type {
  McpActiveTransport,
  McpAuth,
  McpOAuthClient,
  McpOAuthPatch,
  McpServer,
  McpServerStatus,
} from '../../services/mcp.js'

const oauthStatus = {
  needs_login: { label: 'mcpNeedsLogin', tone: 'warning' },
  needs_client: { label: 'mcpNeedsClient', tone: 'warning' },
  logged_in: { label: 'mcpLoggedIn', tone: 'normal' },
} as const

export const getMcpAuthStatus = (auth: McpAuth) => (auth === 'none' ? null : oauthStatus[auth])

type LoginStatus = Pick<McpServerStatus, 'auth' | 'authError' | 'state' | 'error'>

export const isMcpLoginSettled = (status: LoginStatus, initial: LoginStatus) =>
  status.auth === 'logged_in' ||
  status.auth === 'needs_client' ||
  Boolean(status.authError && status.authError !== initial.authError) ||
  (status.state === 'error' && status.error !== initial.error)

export const mcpTransportLabels = {
  stdio: 'mcpLocal',
  'streamable-http': 'mcpHttp',
  sse: 'mcpSse',
} as const satisfies Record<McpActiveTransport, string>

export const formatMcpExpiry = (expiresAt: number | undefined, locale: string) => {
  const date = new Date(expiresAt ?? NaN)
  return Number.isNaN(date.getTime())
    ? null
    : date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
}

export const parseMcpScopes = (value: string) => [...new Set(value.trim().split(/\s+/).filter(Boolean))]

export const emptyOAuthDraft = { clientId: '', clientSecret: '', scopes: '', clearSecret: false }
export type OAuthDraft = typeof emptyOAuthDraft

export const oauthForAdd = (draft: OAuthDraft): McpOAuthClient | undefined => {
  const clientId = draft.clientId.trim()
  const scopes = parseMcpScopes(draft.scopes)
  return clientId || scopes.length
    ? {
        ...(clientId && { clientId }),
        ...(draft.clientSecret && { clientSecret: draft.clientSecret }),
        ...(scopes.length > 0 && { scopes }),
      }
    : undefined
}

export const oauthForEdit = (
  draft: OAuthDraft,
  saved: McpServer['oauth']
): McpOAuthPatch => {
  const clientId = draft.clientId.trim() || null
  const savedClientId = saved?.clientId ?? null
  const scopes = parseMcpScopes(draft.scopes)
  const patch: McpOAuthPatch = {}
  if (clientId !== savedClientId) {
    patch.clientId = clientId
  }
  if (clientId && draft.clientSecret) {
    patch.clientSecret = draft.clientSecret
  } else if (clientId && draft.clearSecret && saved?.hasClientSecret) {
    patch.clientId = clientId
    patch.clientSecret = null
  }
  if (scopes.join(' ') !== (saved?.scopes ?? []).join(' ')) {
    patch.scopes = scopes
  }
  return patch
}
