import { randomBytes } from 'node:crypto'
import type { H3Event } from 'h3'
import { issuerFrom, OAUTH_ACCESS_PREFIX, OAUTH_REFRESH_PREFIX } from './oauth-rules'

/**
 * OAuth for MCP connectors (#413): the app is its own authorization server and
 * resource server. A grant is an `app.mcp_tokens` row with `oauth_client_id`
 * set; access and refresh tokens (`app.oauth_tokens`) are credentials *for* that
 * row, so scope, limits, rate limits, Telemetry and revocation all keep keying
 * on the token row as they do for minted `wamcp_` tokens.
 *
 * On by default whenever `NUXT_PUBLIC_APP_URL` is a usable issuer: its origin,
 * https, or http on loopback. Never derived from the request: `Host` is the
 * requester's choice, and an issuer it named would point a client's sign-in
 * wherever the requester liked. `NUXT_OAUTH=off` is the kill switch; it also
 * stops every access token already issued from authenticating (minted `wamcp_`
 * tokens keep working).
 *
 * `NUXT_OAUTH` empty or `on` = on; any other value = off. A misspelled kill
 * switch must not leave sign-in running, and a misspelled `on` costs only a
 * feature, so the unknown value lands on off, and says so in the log.
 */

/** Access token lifetime. Short, so a stolen one dies on its own; revoking the grant ends it sooner. */
export const OAUTH_ACCESS_TTL_MS = 60 * 60 * 1000
/** Refresh token lifetime, sliding: each refresh issues a new one, capped by the grant's own expiry. */
export const OAUTH_REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000
/** Authorization code lifetime. */
export const OAUTH_CODE_TTL_MS = 2 * 60 * 1000
/** A refresh token presented again within this window is a client retry, not theft. */
export const OAUTH_REFRESH_GRACE_MS = 60 * 1000

let warnedSwitch = false
let warnedUnusable = false

/** The issuer origin when OAuth is on, else undefined (every OAuth route then answers 404). */
export function oauthIssuer(): string | undefined {
  const config = useRuntimeConfig()
  const setting = String(config.oauth ?? '').trim().toLowerCase()
  if (setting !== '' && setting !== 'on') {
    if (setting !== 'off' && !warnedSwitch) {
      warnedSwitch = true
      console.error(`[oauth] NUXT_OAUTH=${JSON.stringify(setting.slice(0, 20))} is neither on nor off; OAuth sign-in is off`)
    }
    return undefined
  }
  const appUrl = String(config.public.appUrl ?? '').trim()
  const issuer = issuerFrom(appUrl)
  // Unset is the ordinary self-hosted case and stays quiet; a URL that is set
  // but can't be an issuer (plain http on a LAN address) is worth one line.
  if (!issuer && (appUrl || setting === 'on') && !warnedUnusable) {
    warnedUnusable = true
    console.error('[oauth] NUXT_PUBLIC_APP_URL is not an https origin (or http on localhost); OAuth sign-in is off')
  }
  return issuer
}

/** Mint an access or refresh token. The plaintext is returned once; store `hashMcpToken(token)`. */
export function mintOAuthToken(kind: 'access' | 'refresh'): string {
  return (kind === 'access' ? OAUTH_ACCESS_PREFIX : OAUTH_REFRESH_PREFIX) + randomBytes(32).toString('base64url')
}

/**
 * Daily housekeeping for OAuth state (`oauth:prune`). Idempotent, so safe on
 * several replicas: a second run finds nothing left to do.
 *
 * - Expired codes and access tokens go. Refresh tokens are kept 30 days past
 *   their expiry, then go too.
 * - A grant left with no live refresh token is **revoked**: nothing can ever
 *   use it again, and left "Active" it would read as a working token in the
 *   list and hold a `max_tokens` slot ahead of live tokens in
 *   `mcpLimitRefusal`'s oldest-first order. Its owner signs in again from the
 *   client, which makes a new grant. Only grants whose secret was issued — an
 *   approved request awaiting collection has none yet, by design.
 * - Revoked grants lose their remaining OAuth tokens (the grant row stays, like
 *   any revoked token).
 * - A dynamically registered client no grant ever named goes after 7 days.
 *   Registration is anonymous, so these are the only rows a stranger can make.
 */
export async function pruneOAuth(): Promise<{ codes: number, tokens: number, grants: number, clients: number }> {
  const sql = await appDb()
  const codes = await sql`DELETE FROM app.oauth_codes WHERE expires_at < now()`
  const expired = await sql`
    DELETE FROM app.oauth_tokens
    WHERE (kind = 'access' AND expires_at < now())
       OR (kind = 'refresh' AND expires_at < now() - interval '30 days')
  `
  const grants = await sql.begin(async (tx) => {
    const revoked = await tx<{ id: string, assigned_to: string, instance: string, org: string }[]>`
      UPDATE app.mcp_tokens t SET revoked = true
      FROM app.instances i
      WHERE i.id = t.instance
        AND t.oauth_client_id IS NOT NULL
        AND NOT t.revoked
        AND t.secret_issued
        AND NOT EXISTS (
          SELECT 1 FROM app.oauth_tokens ot
          WHERE ot.token_id = t.id AND ot.kind = 'refresh'
            AND ot.used_at IS NULL AND ot.expires_at > now()
        )
      RETURNING t.id, t.assigned_to, t.instance, i.org
    `
    for (const grant of revoked) {
      await recordHostedEvent(tx, {
        type: 'token.revoked',
        org: grant.org,
        userId: grant.assigned_to,
        payload: { id: grant.id, connection: grant.instance },
      })
    }
    return revoked.length
  })
  const orphaned = await sql`
    DELETE FROM app.oauth_tokens ot
    USING app.mcp_tokens t
    WHERE ot.token_id = t.id AND t.revoked
  `
  const clients = await sql`
    DELETE FROM app.oauth_clients c
    WHERE c.kind = 'dcr'
      AND c.created < now() - interval '7 days'
      AND NOT EXISTS (SELECT 1 FROM app.mcp_tokens t WHERE t.oauth_client_id = c.id)
  `
  return { codes: codes.count, tokens: expired.count + orphaned.count, grants, clients: clients.count }
}

/**
 * CORS for OAuth's public documents and, later, its machine endpoints: any
 * origin, never credentials. Browser-based clients read metadata cross-origin;
 * nothing here may depend on a cookie, so `*` grants nothing.
 */
export function setOAuthCors(event: H3Event): void {
  setResponseHeaders(event, {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version',
    'access-control-max-age': 600,
  })
}

/**
 * Answer a metadata request: 404 while OAuth is off (exactly what the MCP
 * toolkit's own stub answered before), else the document with CORS and a
 * five-minute cache.
 */
export function serveOAuthMetadata(event: H3Event, build: (issuer: string) => Record<string, unknown> | undefined) {
  const issuer = oauthIssuer()
  const body = issuer ? build(issuer) : undefined
  if (!body) throw createError({ statusCode: 404, statusMessage: 'Not Found' })
  setOAuthCors(event)
  setResponseHeader(event, 'cache-control', 'public, max-age=300')
  return body
}

/** RFC 9728 protected-resource metadata for `<issuer>/mcp` or `<issuer>/mcp/<connection id>`. */
export function protectedResourceMetadata(issuer: string, instance?: string): Record<string, unknown> {
  return {
    resource: `${issuer}/mcp${instance ? `/${instance}` : ''}`,
    authorization_servers: [issuer],
    bearer_methods_supported: ['header'],
    scopes_supported: [],
    resource_name: 'Automata',
  }
}

/**
 * RFC 8414 authorization-server metadata. Public clients only (`none`, PKCE
 * S256 required); registration by Client ID Metadata Document or RFC 7591.
 * Served under the OpenID path as well because ChatGPT asks there first.
 */
export function authorizationServerMetadata(issuer: string): Record<string, unknown> {
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  }
}
