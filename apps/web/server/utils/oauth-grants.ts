import { randomBytes } from 'node:crypto'
import type { AppInstance, AppMcpToken, AppUser, Db, OrgRole } from './app-db'
import type { Actor } from './org'
import { appConnectedEmail } from '../emails/account'
import { hostOfClientKey, OAUTH_CODE_PREFIX, parseResource, validCimdUrl, verifyPkceS256 } from './oauth-rules'
import { scopeSchema, type ExpiryPreset } from './scope-schema'
import {
  mintOAuthToken,
  OAUTH_ACCESS_TTL_MS,
  OAUTH_CODE_TTL_MS,
  OAUTH_REFRESH_GRACE_MS,
  OAUTH_REFRESH_TTL_MS,
} from './oauth'

/**
 * The OAuth token endpoint's work (#413): spending authorization codes,
 * rotating refresh tokens, revoking. Routes in `server/routes/oauth/` only
 * parse and answer.
 *
 * **Every single-use thing is spent by a conditional write in the
 * transaction that uses it.** A code by `DELETE … RETURNING` as the first
 * statement; a refresh token by `used_at` under a row lock. A refusal after
 * the spend *commits* it (a wrong verifier burns the code), while an outage
 * rolls it back (503, and the client's retry still works).
 *
 * **Re-checked at every exchange and refresh**, never trusted from consent
 * time: the grant is live (not revoked, expired or pending), its holder still
 * reaches the connection, and for a new grant still manages it — the same
 * facts `resolveMcpAuth` checks on every call, so a client is told
 * `invalid_grant` (sign in again) rather than handed tokens that answer 401.
 */

/** A refusal the token endpoint answers with RFC 6749 §5.2's body. */
export interface OAuthFailure {
  ok: false
  error: 'invalid_grant' | 'invalid_request' | 'invalid_client' | 'invalid_target'
  description: string
}

export interface TokenPair {
  access_token: string
  token_type: 'Bearer'
  expires_in: number
  refresh_token: string
}

/** What the consent screen approved for a new grant, carried on the code row. */
export interface NewGrantPlan {
  instance: string
  label: string
  expiry: ExpiryPreset
  scope: unknown
  sendDisclaimer?: string | null
}

/** One minted, not-yet-exchanged code (`app.oauth_codes`). */
interface CodeRow {
  code_hash: string
  client_id: string
  user_id: string
  redirect_uri: string
  code_challenge: string
  resource: string
  token_id?: string
  new_grant?: NewGrantPlan
  expires_at: string
}

function fail(error: OAuthFailure['error'], description: string): OAuthFailure {
  return { ok: false, error, description }
}

/**
 * Mint an authorization code for an approved consent and store its hash. The
 * code itself goes into the redirect and nowhere else.
 */
export async function mintAuthorizationCode(values: {
  clientId: string
  userId: string
  redirectUri: string
  codeChallenge: string
  resource: string
  tokenId?: string
  newGrant?: NewGrantPlan
}): Promise<string> {
  const code = `${OAUTH_CODE_PREFIX}${randomBytes(32).toString('base64url')}`
  const sql = await appDb()
  await sql`
    INSERT INTO app.oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, resource, token_id, new_grant, expires_at)
    VALUES (
      ${hashMcpToken(code)}, ${values.clientId}, ${values.userId}, ${values.redirectUri}, ${values.codeChallenge},
      ${values.resource}, ${values.tokenId ?? null}, ${values.newGrant ? sql.json(values.newGrant as never) : null},
      ${new Date(Date.now() + OAUTH_CODE_TTL_MS)}
    )
  `
  return code
}

/** Issue an access and refresh token for a grant, both capped by the grant's own expiry. */
async function issuePair(tx: Db, grant: AppMcpToken, family: string): Promise<{ pair: TokenPair, refreshHash: string }> {
  const now = Date.now()
  const grantEnds = grant.expires_at ? new Date(grant.expires_at).getTime() : Number.POSITIVE_INFINITY
  const accessEnds = Math.min(now + OAUTH_ACCESS_TTL_MS, grantEnds)
  const refreshEnds = Math.min(now + OAUTH_REFRESH_TTL_MS, grantEnds)
  const access = mintOAuthToken('access')
  const refresh = mintOAuthToken('refresh')
  const refreshHash = hashMcpToken(refresh)
  await tx`
    INSERT INTO app.oauth_tokens (hash, token_id, kind, family, expires_at) VALUES
      (${hashMcpToken(access)}, ${grant.id}, 'access', ${family}, ${new Date(accessEnds)}),
      (${refreshHash}, ${grant.id}, 'refresh', ${family}, ${new Date(refreshEnds)})
  `
  return {
    pair: {
      access_token: access,
      token_type: 'Bearer',
      expires_in: Math.max(1, Math.floor((accessEnds - now) / 1000)),
      refresh_token: refresh,
    },
    refreshHash,
  }
}

/**
 * The holder's actor, when they still reach the instance. One query on the
 * exchange's own transaction — never a second pool connection while `tx`
 * holds the grant's row lock (concurrent refreshes would starve the pool).
 * Same facts as `loadActor` + `memberReaches`, judged by `authorizesInstance`.
 * A read failure throws and rolls back (503).
 */
async function holderReach(tx: Db, userId: string, instance: AppInstance): Promise<Actor | undefined> {
  const [row] = await tx<{
    id: string
    email: string
    name?: string
    membership_id: string
    role: OrgRole
    org_id: string
    org_name: string
    org_created?: string
    members_create_connections: boolean
    onboarding_for?: string
    assigned: boolean
  }[]>`
    SELECT u.id, u.email, u.name,
           m.id AS membership_id, m.role, o.id AS org_id, o.name AS org_name, o.created AS org_created,
           o.members_create_connections, o.onboarding_for,
           EXISTS (
             SELECT 1 FROM app.instance_assignments a WHERE a.user_id = u.id AND a.instance = ${instance.id}
           ) AS assigned
    FROM app.users u
    JOIN app.memberships m ON m.user_id = u.id
    JOIN app.organizations o ON o.id = m.org
    WHERE u.id = ${userId}
  `
  if (!row || row.org_id !== instance.org) return undefined
  if (!authorizesInstance({ role: row.role, orgId: row.org_id }, instance.org, row.role !== 'admin' && row.assigned)) return undefined
  return {
    user: { id: row.id, email: row.email, name: row.name } as AppUser,
    org: {
      id: row.org_id,
      name: row.org_name,
      created: row.org_created,
      members_create_connections: row.members_create_connections,
      onboarding_for: row.onboarding_for,
    },
    role: row.role,
    membershipId: row.membership_id,
  }
}

/** Whether a `resource` sent to the token endpoint names this grant's connection (or the bare `/mcp`). */
function resourceFits(issuer: string, resource: unknown, instanceId: string): boolean {
  if (resource === undefined) return true
  const parsed = parseResource(issuer, resource)
  return Boolean(parsed) && (parsed!.instance === undefined || parsed!.instance === instanceId)
}

export interface Exchanged {
  ok: true
  pair: TokenPair
  grant: AppMcpToken
  instance: AppInstance
  created: boolean
}

/**
 * `grant_type=authorization_code`. The code's checks (client, redirect URI,
 * PKCE, resource, expiry) run after it is spent, so any refusal burns it.
 * Then either a new grant (limit checked under the org lock, management
 * re-checked) or a collection: the holder's own live token becomes this
 * client's grant, its `token_hash` re-randomised (any pasted `wamcp_` secret
 * stops working) and every earlier OAuth session on it signed out.
 */
export async function exchangeCode(issuer: string, input: {
  code: string
  clientId: string
  redirectUri: unknown
  verifier: unknown
  resource: unknown
}): Promise<Exchanged | OAuthFailure> {
  const sql = await appDb()
  return await sql.begin(async (tx): Promise<Exchanged | OAuthFailure> => {
    const [code] = await tx<CodeRow[]>`DELETE FROM app.oauth_codes WHERE code_hash = ${hashMcpToken(input.code)} RETURNING *`
    const invalid = fail('invalid_grant', 'The authorization code is invalid, expired or already used. Sign in again.')
    if (!code) return invalid
    if (new Date(code.expires_at).getTime() <= Date.now()) return invalid
    if (code.client_id !== input.clientId) return invalid
    if (code.redirect_uri !== input.redirectUri) return fail('invalid_grant', 'redirect_uri does not match the one the code was issued for.')
    if (!verifyPkceS256(input.verifier, code.code_challenge)) return fail('invalid_grant', 'code_verifier does not match the code challenge.')
    if (input.resource !== undefined) {
      const resource = parseResource(issuer, input.resource)
      if (!resource || resource.resource !== code.resource) return fail('invalid_target', 'resource does not match the one the code was issued for.')
    }
    const clientKey = await clientKeyOfCode(tx, code)
    if (!clientKey) return invalid

    if (code.new_grant) {
      const plan = code.new_grant
      const [instance] = await tx<AppInstance[]>`SELECT * FROM app.instances WHERE id = ${plan.instance}`
      if (!instance) return invalid
      const actor = await holderReach(tx, code.user_id, instance)
      if (!actor || !actorManages(actor, instance)) {
        return fail('invalid_grant', 'Your account no longer manages this connection. Sign in again.')
      }
      const scope = scopeSchema.safeParse(plan.scope)
      if (!scope.success) return invalid
      try {
        await assertCanAdd(tx, actor.org.id, 'token')
      }
      catch (error) {
        if ((error as { statusCode?: number }).statusCode === 402) {
          return fail('invalid_grant', 'Your organization has reached its connector token limit. Revoke a token, or upgrade, and sign in again.')
        }
        throw error
      }
      const grant = await createOAuthGrant({
        instanceId: instance.id,
        assignedTo: actor.user.id,
        label: plan.label,
        preset: plan.expiry,
        scope: scopeFromInput(scope.data),
        sendDisclaimer: plan.sendDisclaimer,
        clientId: code.client_id,
        clientKey,
      }, tx)
      await recordHostedEvent(tx, {
        type: 'token.created',
        org: actor.org.id,
        userId: actor.user.id,
        payload: { id: grant.id, connection: instance.id, kind: instance.kind, via: 'oauth' },
      })
      const { pair } = await issuePair(tx, grant, randomBytes(16).toString('base64url'))
      return { ok: true, pair, grant, instance, created: true }
    }

    // Collection: lock the row, check it is the holder's own live token and
    // that they still reach the connection, and only then rewrite it — a
    // refusal returned after the UPDATE would commit it.
    const [token] = await tx<AppMcpToken[]>`
      SELECT * FROM app.mcp_tokens WHERE id = ${code.token_id!} AND assigned_to = ${code.user_id} FOR UPDATE
    `
    if (!token || !tokenIsLive(token)) return fail('invalid_grant', 'That token is no longer active. Sign in again.')
    const [instance] = await tx<AppInstance[]>`SELECT * FROM app.instances WHERE id = ${token.instance}`
    if (!instance || !await holderReach(tx, code.user_id, instance)) {
      return fail('invalid_grant', 'Your account can no longer reach this connection.')
    }
    const [grant] = await tx<AppMcpToken[]>`
      UPDATE app.mcp_tokens SET
        oauth_client_id = ${code.client_id},
        oauth_client_key = ${clientKey},
        token_hash = ${unseenTokenHash()},
        secret_issued = true,
        updated = now()
      WHERE id = ${token.id}
      RETURNING *
    `
    await tx`DELETE FROM app.oauth_tokens WHERE token_id = ${token.id}`
    const { pair } = await issuePair(tx, grant!, randomBytes(16).toString('base64url'))
    return { ok: true, pair, grant: grant!, instance, created: false }
  })
}

/** The grant key for a code's client: recomputed from the stored client, never carried on the code. */
async function clientKeyOfCode(tx: Db, code: CodeRow): Promise<string | undefined> {
  const [client] = await tx<{ id: string, kind: 'cimd' | 'dcr' }[]>`SELECT id, kind FROM app.oauth_clients WHERE id = ${code.client_id}`
  return client ? clientKeyFor(client, code.redirect_uri) : undefined
}

/**
 * `grant_type=refresh_token`, rotating: every refresh spends the token and
 * issues a new pair in the same family.
 *
 * A spent token presented again is a client retry when it comes within 60 s
 * and its replacement was never used — the replacement is dropped and a fresh
 * pair issued. Anything else is treated as theft: every OAuth token on the
 * grant is deleted (all its sessions signed out), and the grant itself stays,
 * so its owner signs in again with nothing to re-approve.
 */
export async function refreshGrant(issuer: string, input: {
  refreshToken: string
  clientId: string
  resource: unknown
}): Promise<{ ok: true, pair: TokenPair } | OAuthFailure> {
  const sql = await appDb()
  return await sql.begin(async (tx): Promise<{ ok: true, pair: TokenPair } | OAuthFailure> => {
    const invalid = fail('invalid_grant', 'The refresh token is invalid, expired or revoked. Sign in again.')
    const [row] = await tx<{ hash: string, token_id: string, family: string, expires_at: string }[]>`
      SELECT hash, token_id, family, expires_at
      FROM app.oauth_tokens WHERE hash = ${hashMcpToken(input.refreshToken)} AND kind = 'refresh'
    `
    if (!row) return invalid
    // The grant row lock serialises every refresh on one grant, so two
    // presenting the same token cannot both pass the `used_at` check.
    const [grant] = await tx<AppMcpToken[]>`SELECT * FROM app.mcp_tokens WHERE id = ${row.token_id} FOR UPDATE`
    if (!grant || grant.oauth_client_id !== input.clientId) return invalid
    const [current] = await tx<{ used_at?: string, replaced_by?: string }[]>`
      SELECT used_at, replaced_by FROM app.oauth_tokens WHERE hash = ${row.hash}
    `
    if (!current) return invalid

    if (current.used_at) {
      const [successor] = current.replaced_by
        ? await tx<{ used_at?: string }[]>`SELECT used_at FROM app.oauth_tokens WHERE hash = ${current.replaced_by}`
        : []
      const retry = Date.now() - new Date(current.used_at).getTime() <= OAUTH_REFRESH_GRACE_MS && successor && !successor.used_at
      if (!retry) {
        await tx`DELETE FROM app.oauth_tokens WHERE token_id = ${grant.id}`
        console.warn(`[oauth] a spent refresh token was presented again for token ${grant.id}; every session on it was signed out`)
        return invalid
      }
      await tx`DELETE FROM app.oauth_tokens WHERE hash = ${current.replaced_by!}`
    }
    if (new Date(row.expires_at).getTime() <= Date.now()) return invalid
    if (!tokenIsLive(grant)) return invalid
    if (!resourceFits(issuer, input.resource, grant.instance)) return fail('invalid_target', 'resource does not match this grant.')
    const [instance] = await tx<AppInstance[]>`SELECT * FROM app.instances WHERE id = ${grant.instance}`
    if (!instance || !await holderReach(tx, grant.assigned_to, instance)) return invalid

    const { pair, refreshHash } = await issuePair(tx, grant, row.family)
    await tx`
      UPDATE app.oauth_tokens SET used_at = COALESCE(used_at, now()), replaced_by = ${refreshHash}
      WHERE hash = ${row.hash}
    `
    return { ok: true, pair }
  })
}

/**
 * RFC 7009 revocation: a client signing out ends its grant. The token is
 * found by hash (access or refresh); when it belongs to the presenting client
 * (or no `client_id` was sent — holding the token is the proof), every OAuth
 * token on the grant is deleted and the grant revoked. Nothing is said about
 * whether anything was found.
 */
export async function revokeByToken(token: string, clientId: string | undefined): Promise<void> {
  const sql = await appDb()
  await sql.begin(async (tx) => {
    const [found] = await tx<{ token_id: string, oauth_client_id?: string }[]>`
      SELECT ot.token_id, t.oauth_client_id
      FROM app.oauth_tokens ot JOIN app.mcp_tokens t ON t.id = ot.token_id
      WHERE ot.hash = ${hashMcpToken(token)}
    `
    if (!found || (clientId !== undefined && found.oauth_client_id !== clientId)) return
    await tx`DELETE FROM app.oauth_tokens WHERE token_id = ${found.token_id}`
    const [revoked] = await tx<{ id: string, assigned_to: string, instance: string, org: string }[]>`
      UPDATE app.mcp_tokens t SET revoked = true, updated = now()
      FROM app.instances i
      WHERE t.id = ${found.token_id} AND i.id = t.instance AND NOT t.revoked
      RETURNING t.id, t.assigned_to, t.instance, i.org
    `
    if (revoked) {
      await recordHostedEvent(tx, {
        type: 'token.revoked',
        org: revoked.org,
        userId: revoked.assigned_to,
        payload: { id: revoked.id, connection: revoked.instance, via: 'oauth' },
      })
    }
  })
}

/**
 * Tell a token's holder that an app signed in with their account: the
 * after-the-fact half of "consent is never skipped" — a session someone else
 * holds would otherwise approve quietly. Never throws; runs after the
 * exchange committed.
 */
export async function notifyOAuthConnected(grant: AppMcpToken, instance: AppInstance, clientId: string): Promise<void> {
  try {
    const sql = await appDb()
    const [facts] = await sql<{ email: string, org_name?: string, client_name?: string }[]>`
      SELECT u.email, o.name AS org_name, c.client_name
      FROM app.users u
      LEFT JOIN app.organizations o ON o.id = ${instance.org}
      LEFT JOIN app.oauth_clients c ON c.id = ${clientId}
      WHERE u.id = ${grant.assigned_to}
    `
    if (!facts || !grant.oauth_client_key) return
    const brand = emailBrand()
    const mail = appConnectedEmail({
      clientName: facts.client_name,
      clientHost: hostOfClientKey(grant.oauth_client_key),
      verified: validCimdUrl(grant.oauth_client_key),
      connectionName: instance.label || instance.name,
      orgName: facts.org_name ?? '',
      connectedAt: new Date(),
      url: brand.appUrl ? `${brand.appUrl}/instances/${instance.id}` : undefined,
    }, brand)
    await sendAppEmail({ to: facts.email, ...mail })
  }
  catch (error) {
    console.error(`[oauth] could not mail the holder of token ${grant.id}:`, (error as Error)?.message ?? error)
  }
}
