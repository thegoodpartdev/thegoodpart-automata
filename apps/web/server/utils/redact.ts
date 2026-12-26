/**
 * The MCP surface carries bearer tokens in two places: the `Authorization`
 * header and — for clients that cannot set headers — the URL itself
 * (`/mcp/<token>`). Neither may reach a log line, an error report, or a trace.
 *
 * Used by server/plugins/redact-mcp.ts. Reach for these in any logging or
 * error-reporting code you add later.
 */

const REDACTED = '[redacted]'

const SENSITIVE_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'apikey',
  'x-api-key',
  'x-webhook-secret',
])

/** OAuth metadata for `/mcp/<segment>`: a client may put a token in the segment it copied. */
const PROTECTED_RESOURCE_MCP_PREFIX = '/.well-known/oauth-protected-resource/mcp/'

/**
 * `/mcp/wamcp_abc123?foo=1` -> `/mcp/[redacted]`. Every other path loses its
 * query, and the protected-resource metadata path its last segment.
 */
export function redactPath(path: string | undefined): string {
  if (!path) return ''
  const [pathname] = path.split('?')

  if (pathname!.startsWith(PROTECTED_RESOURCE_MCP_PREFIX)) {
    return `${PROTECTED_RESOURCE_MCP_PREFIX}${REDACTED}`
  }

  if (pathname === '/mcp' || !pathname!.startsWith('/mcp')) {
    return pathname!
  }

  return `/mcp/${REDACTED}`
}

export function redactHeaders(headers: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!headers) return {}
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(headers)) {
    out[key] = SENSITIVE_HEADERS.has(key.toLowerCase()) ? REDACTED : value
  }
  return out
}

/**
 * OAuth's endpoints. Their query strings (authorize's `state`, `redirect_uri`,
 * a misbehaving client's `code`) are dropped from logs and error reports; the
 * path itself carries nothing — except the protected-resource metadata for
 * `/mcp/<segment>`, whose segment is redacted like `/mcp/<token>`.
 */
export function isOAuthPath(path: string | undefined): boolean {
  if (!path) return false
  const [pathname] = path.split('?')
  return pathname === '/oauth' || pathname!.startsWith('/oauth/') || pathname!.startsWith(PROTECTED_RESOURCE_MCP_PREFIX)
}

/**
 * OAuth paths no cookie may authenticate: the token, registration and
 * revocation endpoints, and every `/.well-known/` document.
 */
export function isOAuthMachinePath(path: string | undefined): boolean {
  if (!path) return false
  const [pathname = ''] = path.split('?')
  return pathname.startsWith('/.well-known/')
    || /^\/oauth\/(?:token|register|revoke)\/?$/.test(pathname)
}

/** True for any request on the MCP surface, including the path-token form. */
export function isMcpPath(path: string | undefined): boolean {
  if (!path) return false
  const [pathname] = path.split('?')
  return pathname === '/mcp' || pathname!.startsWith('/mcp/') || pathname!.startsWith(MEDIA_ROUTE_PREFIX)
    || pathname!.startsWith(UPLOAD_ROUTE_PREFIX)
}

/**
 * Signed media downloads (`server/routes/mcp-media/[blob].get.ts`). On the MCP
 * side of the auth split: bearer token only, never a cookie, and the path
 * carries a signature, so it is redacted like `/mcp/<token>`.
 */
export const MEDIA_ROUTE_PREFIX = '/mcp-media/'

/**
 * Upload links (`server/routes/mcp-upload/`, send-uploads.ts). On the MCP side
 * of the auth split so no session cookie is ever read there, its body capped by
 * the route itself rather than the API middleware, and the path, which holds
 * the link's secret, redacted like `/mcp/<token>`.
 */
export const UPLOAD_ROUTE_PREFIX = '/mcp-upload/'
