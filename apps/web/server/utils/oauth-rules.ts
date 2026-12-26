import { createHash, timingSafeEqual } from 'node:crypto'

/**
 * The pure rules behind OAuth for MCP connectors (#413): which resource URLs,
 * redirect URIs and PKCE verifiers are acceptable. No Nuxt imports, so
 * `pnpm test:oauth` loads this file into plain Node.
 *
 * What the spike showed real clients send (comment on #413): every client
 * sends `resource` equal to the connector URL (`<issuer>/mcp/<connection id>`),
 * PKCE S256 and `state`, and no `scope`. Redirect URIs seen: fixed https
 * callbacks (ChatGPT, Claude.ai, Cursor) and `http://localhost:<random
 * port>/callback` (Claude Code, whose metadata document registers the URI
 * without a port), which is why loopback ports are not compared.
 */

/** Every OAuth credential (access, refresh, authorization code) starts with this. */
export const OAUTH_FAMILY_PREFIX = 'amcp_'
/** Prefix of an OAuth access token. Accepted only in the `Authorization` header. */
export const OAUTH_ACCESS_PREFIX = 'amcp_at_'
/** Prefix of an OAuth refresh token. Never accepted at /mcp. */
export const OAUTH_REFRESH_PREFIX = 'amcp_rt_'
/** Prefix of an authorization code. Spent only at the token endpoint. */
export const OAUTH_CODE_PREFIX = 'amcp_ac_'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** Rows imported from PocketBase keep its 15-character ids. */
const POCKETBASE_ID = /^[a-z0-9]{15}$/

/**
 * Whether a path segment has the shape of a connection id. Only such a
 * segment is ever echoed back (metadata URLs, `resource`), so a token pasted
 * into the path, or anything else, never is.
 */
export function looksLikeConnectionId(segment: string | undefined): segment is string {
  return typeof segment === 'string' && (UUID.test(segment) || POCKETBASE_ID.test(segment))
}

/** A path segment carrying one of our credentials (`wamcp_…`, `amcp_…`). */
export function isTokenShaped(segment: string | undefined): boolean {
  return typeof segment === 'string' && (segment.startsWith('wamcp_') || segment.startsWith(OAUTH_FAMILY_PREFIX))
}

/** The issuer origin, or undefined when `appUrl` cannot be one. https, or http on loopback only. */
export function issuerFrom(appUrl: string | undefined): string | undefined {
  const raw = (appUrl ?? '').trim()
  if (!raw) return undefined
  let url: URL
  try {
    url = new URL(raw)
  }
  catch {
    return undefined
  }
  if (url.username || url.password) return undefined
  if (url.protocol === 'https:') return url.origin
  if (url.protocol === 'http:' && isLoopbackHost(url.hostname)) return url.origin
  return undefined
}

/**
 * The connector a `resource` value (RFC 8707) names, or undefined when it is
 * not one of ours. `<issuer>/mcp` names no connection (`instance` undefined);
 * `<issuer>/mcp/<connection id>` names that one.
 *
 * Normalised before comparing: host case and the default port come off through
 * the URL parser, a trailing slash is dropped. A query or fragment is refused
 * rather than ignored: no client sends one, and ignoring it would make two
 * different strings mean the same audience.
 */
export function parseResource(issuer: string, value: unknown): { resource: string, instance?: string } | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return undefined
  let url: URL
  try {
    url = new URL(value)
  }
  catch {
    return undefined
  }
  if (url.origin !== issuer || url.username || url.password || url.search || url.hash) return undefined
  const path = url.pathname.replace(/\/+$/, '')
  if (path === '/mcp') return { resource: `${issuer}/mcp` }
  const match = /^\/mcp\/([^/]+)$/.exec(path)
  if (!match || !looksLikeConnectionId(match[1])) return undefined
  return { resource: `${issuer}/mcp/${match[1]}`, instance: match[1] }
}

/** The protected-resource metadata URL for a connector URL (RFC 9728 §3.1: path appended to the well-known prefix). */
export function protectedResourceMetadataUrl(issuer: string, instance: string | undefined): string {
  return `${issuer}/.well-known/oauth-protected-resource/mcp${instance ? `/${instance}` : ''}`
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
}

/**
 * Schemes a redirect may never use: they run code, read local files, or are
 * not a redirect target at all. Anything else that is not http(s) is a
 * private-use scheme (RFC 8252 §7.1), which a native client claims.
 */
const REFUSED_SCHEMES = new Set([
  'javascript:', 'data:', 'file:', 'vbscript:', 'blob:', 'about:', 'filesystem:',
  'view-source:', 'ws:', 'wss:', 'ftp:', 'mailto:', 'tel:', 'sms:',
])

/**
 * Whether a client may register this redirect URI: https; http on a loopback
 * host (RFC 8252 §7.3); or a private-use scheme. Never a fragment, never
 * credentials, never one of `REFUSED_SCHEMES`.
 */
export function validRedirectUri(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return false
  let url: URL
  try {
    url = new URL(value)
  }
  catch {
    return false
  }
  if (url.hash || value.includes('#') || url.username || url.password) return false
  if (url.protocol === 'https:') return url.hostname.length > 0
  if (url.protocol === 'http:') return isLoopbackHost(url.hostname)
  if (REFUSED_SCHEMES.has(url.protocol)) return false
  return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol)
}

/**
 * Whether a redirect URI presented at authorize (or the token endpoint)
 * matches one the client registered. Exact string match, with one exception
 * (RFC 8252 §7.3): on a loopback http URI the port is not compared, since a
 * native client picks a free port per sign-in. Host, path and query still
 * must match exactly.
 */
export function redirectMatches(registered: readonly string[], presented: unknown): presented is string {
  if (!validRedirectUri(presented)) return false
  if (registered.includes(presented)) return true
  const url = new URL(presented)
  if (url.protocol !== 'http:' || !isLoopbackHost(url.hostname)) return false
  return registered.some((candidate) => {
    let reg: URL
    try {
      reg = new URL(candidate)
    }
    catch {
      return false
    }
    return reg.protocol === 'http:'
      && reg.hostname === url.hostname
      && reg.pathname === url.pathname
      && reg.search === url.search
  })
}

const PKCE_VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/
const PKCE_CHALLENGE = /^[A-Za-z0-9\-_]{43}$/

/** Whether a stored S256 challenge has the shape SHA-256 base64url gives (43 characters). */
export function validPkceChallenge(value: unknown): value is string {
  return typeof value === 'string' && PKCE_CHALLENGE.test(value)
}

/** RFC 7636 S256: BASE64URL(SHA256(verifier)) === challenge, compared in constant time. */
export function verifyPkceS256(verifier: unknown, challenge: string): boolean {
  if (typeof verifier !== 'string' || !PKCE_VERIFIER.test(verifier) || !validPkceChallenge(challenge)) return false
  const computed = Buffer.from(createHash('sha256').update(verifier).digest('base64url'))
  const expected = Buffer.from(challenge)
  return computed.length === expected.length && timingSafeEqual(computed, expected)
}

/** How many redirect URIs one client may register. Real clients register one or two. */
export const MAX_REDIRECT_URIS = 10
/** A client's display name, as stored and shown. Never trusted as identity: the host is. */
export const MAX_CLIENT_NAME = 100

/** Control characters out, whitespace collapsed, clipped by code point. Empty = absent. */
export function cleanClientName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const clean = value.replace(/[\u0000-\u001F\u007F-\u009F​-‏‪-‮⁦-⁩]/g, ' ').replace(/\s+/g, ' ').trim()
  const points = Array.from(clean)
  const clipped = points.length > MAX_CLIENT_NAME ? points.slice(0, MAX_CLIENT_NAME).join('') : clean
  return clipped || undefined
}

/**
 * Whether a `client_id` is a Client ID Metadata Document URL we will fetch:
 * https, a path beyond `/`, no query, fragment or credentials, no IP literal
 * (a client identifies itself by a name it controls), at most 512 characters
 * (the column).
 */
export function validCimdUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 512 || !value.startsWith('https://')) return false
  let url: URL
  try {
    url = new URL(value)
  }
  catch {
    return false
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || value.includes('#')) return false
  if (url.pathname === '/' || url.pathname === '') return false
  if (/^\[|^\d+\.\d+\.\d+\.\d+$/.test(url.hostname)) return false
  return url.href === value
}

/**
 * The parts of a Client ID Metadata Document we use, or the reason it is
 * refused. `client_id` must equal the URL it was fetched from (else any
 * document could claim any identity); every redirect URI must pass
 * `validRedirectUri`. Fields we do not use (`token_endpoint_auth_method`,
 * `grant_types`, `jwks_uri`) are ignored, not refused: ChatGPT's document
 * prefers `private_key_jwt`, and we treat every client as public.
 */
export function validateClientMetadata(
  doc: unknown,
  url: string,
): { ok: true, clientName?: string, redirectUris: string[] } | { ok: false, reason: string } {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { ok: false, reason: 'not a JSON object' }
  const record = doc as Record<string, unknown>
  if (record.client_id !== url) return { ok: false, reason: 'client_id does not match the document URL' }
  const uris = record.redirect_uris
  if (!Array.isArray(uris) || uris.length === 0) return { ok: false, reason: 'no redirect_uris' }
  if (uris.length > MAX_REDIRECT_URIS) return { ok: false, reason: 'too many redirect_uris' }
  if (!uris.every(validRedirectUri)) return { ok: false, reason: 'a redirect_uri is not allowed' }
  return { ok: true, clientName: cleanClientName(record.client_name), redirectUris: [...new Set(uris as string[])] }
}

/**
 * The redirect URIs of a dynamic registration (RFC 7591), or undefined when
 * they are unusable. Same rules as a metadata document's.
 */
export function validRegistrationRedirects(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_REDIRECT_URIS) return undefined
  if (!value.every(validRedirectUri)) return undefined
  return [...new Set(value as string[])]
}

/**
 * Where a redirect URI sends the user, for display and for a dynamic client's
 * key: an https origin, `http://localhost`-style for loopback (no port — it
 * changes per sign-in), or `scheme:` for a private-use scheme (the app that
 * claims it). Undefined for anything `validRedirectUri` refuses.
 */
export function redirectTarget(uri: string): string | undefined {
  if (!validRedirectUri(uri)) return undefined
  const url = new URL(uri)
  if (url.protocol === 'https:') return url.origin
  if (url.protocol === 'http:') return `http://${url.hostname}`
  return url.protocol
}

/**
 * What a grant is for across sign-ins (`mcp_tokens.oauth_client_key`), so the
 * next sign-in from the same client finds it again. A metadata document's URL
 * is stable; a dynamic registration is not (Cursor registers on every
 * connect), so for one of those it is where the redirect goes.
 */
export function clientKeyFor(client: { id: string, kind: 'cimd' | 'dcr' }, redirectUri: string): string | undefined {
  return client.kind === 'cimd' ? client.id : redirectTarget(redirectUri)
}

/**
 * Who is asking, as shown on the consent screen: a host, never the client's
 * own name. A metadata document's host is verified by fetching it over https;
 * a dynamic registration's redirect host is only what the registrant typed —
 * though the code goes nowhere else, so it is still where the access ends up.
 */
export function clientHost(client: { id: string, kind: 'cimd' | 'dcr' }, redirectUri: string): { host: string, verified: boolean } {
  if (client.kind === 'cimd') return { host: new URL(client.id).hostname, verified: true }
  return { host: redirectHost(redirectUri), verified: false }
}

/** The host a redirect URI sends the user to (`redirectTarget`'s host, or its `scheme:`); '' when refused. */
export function redirectHost(redirectUri: string): string {
  const target = redirectTarget(redirectUri) ?? ''
  return target.startsWith('https://') || target.startsWith('http://') ? new URL(target).hostname : target
}

/**
 * The host a stored `oauth_client_key` names, for the token list: a metadata
 * document URL's host, a redirect origin's host, or a private-use scheme.
 */
export function hostOfClientKey(key: string): string {
  try {
    const url = new URL(key)
    return url.hostname || url.protocol
  }
  catch {
    return key
  }
}

/**
 * Whether a metadata document sends its codes somewhere other than its own
 * host, which the consent screen warns about. Loopback and private-use
 * redirects are a native app on this machine (Claude Code), not another site,
 * so only an https redirect on an unrelated host counts.
 */
export function redirectLeavesClientHost(clientId: string, redirectUri: string): boolean {
  const target = redirectTarget(redirectUri)
  if (!target?.startsWith('https://')) return false
  const idHost = new URL(clientId).hostname
  const host = new URL(target).hostname
  return host !== idHost && !host.endsWith(`.${idHost}`) && !idHost.endsWith(`.${host}`)
}
