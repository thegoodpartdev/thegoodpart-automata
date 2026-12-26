import type { AppMcpToken, Db } from './app-db'
import type { McpScope } from './mcp-scope'
import type { ExpiryPreset, ScopeInput } from './scope-schema'
import type { PublicTokenClient } from './mcp-clients'
import { randomBytes } from 'node:crypto'
import { hostOfClientKey, validCimdUrl } from './oauth-rules'

/**
 * MCP token CRUD.
 *
 * Authorization is NOT decided here any more — `resolveTokenForActor()` in
 * `org.ts` does it, and every mutating function below takes a token record that
 * has already been through it. What stays here is the rule that a read is always
 * a predicate in the query: `listTokens` narrows to one connection and, for a
 * member, to their own tokens, in the `WHERE` rather than by dropping rows
 * afterwards.
 */

/** What the UI may see. `token_hash` is never included. */
export interface PublicToken {
  id: string
  label: string
  created?: string
  last_used_at?: string
  expires_at?: string
  revoked: boolean
  expired: boolean
  /**
   * Who holds it. The email is filled in only when the caller supplied a
   * directory — an admin listing their organization's tokens — so a member's
   * own list never carries anyone else's address.
   */
  assignedTo: { id: string, email?: string }
  /** Wire shape, identical to what create and patch accept. */
  scope: ScopeInput
  /** Appended to every message this token sends. Absent = off. */
  send_disclaimer?: string
  /**
   * The MCP clients that started sessions with it, newest first — self-reported,
   * a hint only (see mcp-clients.ts). Filled by `listTokens`; absent means not
   * read, which is different from an empty list.
   */
  clients?: PublicTokenClient[]
  /**
   * Present when a member asked for this token instead of a manager minting
   * it. `pending` = waiting for a manager; `declined` = revoked before
   * approval; `approved` = works once the holder has a secret.
   */
  request?: { requestedAt?: string, status: 'pending' | 'approved' | 'declined', requestedExpiry?: ExpiryPreset }
  /**
   * False while no secret was ever issued: an approved request, or a row
   * created while OAuth is on. Its AI signing in collects it (and sets this);
   * "Generate token" (rotate) issues one. Nothing anyone was shown works before.
   */
  secretIssued: boolean
  /**
   * Set when an OAuth client signed in for this token (#413): it has no secret
   * anyone was shown, so it cannot be rotated or collected — its holder signs
   * in again from the client instead. `host` is who asked, as the consent
   * screen showed it; `verified` is false for a dynamically registered client,
   * whose name and host are only what it said about itself.
   */
  oauthClient?: { name?: string, host: string, verified: boolean }
}

/** The OAuth client's name, read beside the token row where the list wants it. */
export interface TokenClientFacts {
  oauth_client_name?: string
}

/** A member's request that no manager has approved yet. Never authenticates. */
export function isPendingRequest(token: Pick<AppMcpToken, 'requested_at' | 'approved_at'>): boolean {
  return Boolean(token.requested_at) && !token.approved_at
}

/**
 * Not revoked, not expired, not a pending request: a token the consent screen
 * may offer and the token endpoint may exchange or refresh.
 */
export function tokenIsLive(token: Pick<AppMcpToken, 'revoked' | 'expires_at' | 'requested_at' | 'approved_at'>): boolean {
  if (token.revoked) return false
  if (token.expires_at && new Date(token.expires_at).getTime() <= Date.now()) return false
  return !isPendingRequest(token)
}

function requestView(token: AppMcpToken): PublicToken['request'] {
  if (!token.requested_at) return undefined
  const status = token.approved_at ? 'approved' : token.revoked ? 'declined' : 'pending'
  return {
    requestedAt: token.requested_at,
    status,
    requestedExpiry: (token.requested_expiry as ExpiryPreset | undefined) || undefined,
  }
}

function oauthClientView(token: AppMcpToken & TokenClientFacts): PublicToken['oauthClient'] {
  if (!token.oauth_client_id || !token.oauth_client_key) return undefined
  return {
    name: token.oauth_client_name || undefined,
    host: hostOfClientKey(token.oauth_client_key),
    // A metadata document's key is its URL (fetched over https = verified); a
    // dynamic registration's is a bare redirect origin, never a document URL.
    verified: validCimdUrl(token.oauth_client_key),
  }
}

export function toPublicToken(token: AppMcpToken & TokenClientFacts, emails?: Map<string, string>): PublicToken {
  const expired = Boolean(token.expires_at) && new Date(token.expires_at!).getTime() <= Date.now()
  return {
    id: token.id,
    label: token.label || 'Untitled token',
    created: token.created,
    last_used_at: token.last_used_at || undefined,
    expires_at: token.expires_at || undefined,
    revoked: Boolean(token.revoked),
    expired,
    assignedTo: { id: token.assigned_to, email: emails?.get(token.assigned_to) },
    scope: scopeToInput(scopeFromRecord(token)),
    send_disclaimer: token.send_disclaimer || undefined,
    request: requestView(token),
    secretIssued: token.secret_issued !== false,
    oauthClient: oauthClientView(token),
  }
}

/**
 * The tokens on one connection.
 *
 * `assignedTo` narrows to one member's own, which is what a member gets: a token
 * label names where a colleague runs Claude, and `last_used_at`, the clients
 * and the scope of an admin's own token are not theirs to read. Admins pass
 * nothing and see all of them.
 */
export async function listTokens(
  instanceId: string,
  options: { assignedTo?: string, emails?: Map<string, string> } = {},
): Promise<PublicToken[]> {
  const sql = await appDb()

  const rows = await sql<(AppMcpToken & TokenClientFacts)[]>`
    SELECT t.*, c.client_name AS oauth_client_name
    FROM app.mcp_tokens t
    LEFT JOIN app.oauth_clients c ON c.id = t.oauth_client_id
    WHERE t.instance = ${instanceId}
      ${options.assignedTo ? sql`AND t.assigned_to = ${options.assignedTo}` : sql``}
    ORDER BY t.created DESC
  `
  // By the ids this predicate already returned, so a member's list carries only
  // their own tokens' clients. A failed read leaves `clients` absent rather than
  // failing the list: this list is where a leaked token gets revoked, and a
  // hint must not stand between someone and that button.
  let clients: Map<string, PublicTokenClient[]> | undefined
  try {
    clients = await listTokenClients(rows.map(row => row.id))
  }
  catch (error) {
    console.error(`[tokens] could not read the clients of connection ${instanceId}'s tokens:`, (error as Error)?.message ?? error)
  }
  return rows.map(row => ({
    ...toPublicToken(row, options.emails),
    clients: clients ? clients.get(row.id) ?? [] : undefined,
  }))
}

export function expiryFromPreset(preset: ExpiryPreset): string | null {
  if (preset === 'never') return null
  const days = preset === '30d' ? 30 : preset === '90d' ? 90 : 365
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString()
}

/**
 * The scope columns.
 *
 * Always writes all six, so a scope edit can never leave one axis as whatever
 * it happened to be before. The lists are `jsonb` and go in as plain arrays:
 * postgres.js serialises a parameter by the column type the server describes,
 * so a pre-stringified value would be stored as a JSON *string*.
 */
export function scopeFields(scope: McpScope) {
  return {
    all_chats: scope.allChats,
    chat_jids: scope.allChats ? [] : scope.chatJids,
    all_tables: scope.allTables,
    table_names: scope.allTables ? [] : scope.tableNames,
    all_tools: scope.allTools,
    // Kept under all_tools too: there they can only add opt-in tools, which
    // all_tools does not cover (`TOOL_OPT_IN` in mcp-kind-tool.ts), and the
    // gate decides what each name grants — not this write, which runs where
    // the tool registry may not have loaded.
    tool_names: scope.toolNames,
  }
}

/**
 * Mint a token. The plaintext is returned to the caller once, here, and is not
 * recoverable afterwards — only its SHA-256 hash is stored.
 */
export interface CreateTokenInput {
  instanceId: string
  /** The member it is issued to. Their membership and access are what keep it alive. */
  assignedTo: string
  /** Who minted it. Provenance only. */
  createdBy: string
  label: string
  preset: ExpiryPreset
  scope: McpScope
  /** Appended to every message the token sends. Null or absent = off. */
  sendDisclaimer?: string | null
  /**
   * False: the row is created with no secret anyone sees (`secret_issued`
   * false, `token_hash` = `unseenTokenHash()`), like an approved request
   * nobody has collected. Used while OAuth is on: the holder's AI signs in and
   * the consent page collects this row, or the holder generates a token for
   * it later (rotate). Default true: mint and return the plaintext.
   */
  issueSecret?: boolean
}

export async function createToken(input: CreateTokenInput, db?: Db): Promise<{ token: string | null, record: PublicToken }> {
  const issueSecret = input.issueSecret !== false
  const minted = issueSecret ? mintMcpToken() : null
  const record = await insertToken(input, {
    token_hash: minted?.hash ?? unseenTokenHash(),
    secret_issued: issueSecret,
  }, db ?? await appDb())
  return { token: minted?.token ?? null, record: toPublicToken(record) }
}

/** A new OAuth grant: an approval on the consent screen, exchanged for its first tokens. */
export interface CreateOAuthGrantInput extends Omit<CreateTokenInput, 'createdBy' | 'issueSecret'> {
  clientId: string
  /** `clientKeyFor()`: finds this grant again on the next sign-in from the same client. */
  clientKey: string
}

/**
 * Insert an OAuth grant (#413): an ordinary token row whose credentials are
 * OAuth access and refresh tokens. `token_hash` is the hash of a value nobody
 * is ever shown — the column is NOT NULL and unique, and a `wamcp_` secret
 * must never match a grant (`resolveMcpAuth` refuses one anyway). Created by
 * and issued to the member who approved it. Pass the exchange's transaction.
 */
export async function createOAuthGrant(input: CreateOAuthGrantInput, db: Db): Promise<AppMcpToken> {
  return await insertToken({ ...input, createdBy: input.assignedTo }, {
    token_hash: unseenTokenHash(),
    secret_issued: true,
    oauth_client_id: input.clientId,
    oauth_client_key: input.clientKey,
  }, db)
}

/** The one `mcp_tokens` INSERT: what every new token has in common, plus how its secret (or client) is set. */
async function insertToken(
  input: Omit<CreateTokenInput, 'issueSecret'>,
  credential: { token_hash: string, secret_issued: boolean, oauth_client_id?: string, oauth_client_key?: string },
  db: Db,
): Promise<AppMcpToken> {
  const [record] = await db<AppMcpToken[]>`
    INSERT INTO app.mcp_tokens ${db({
      assigned_to: input.assignedTo,
      created_by: input.createdBy,
      instance: input.instanceId,
      label: input.label.trim() || 'Untitled token',
      expires_at: expiryFromPreset(input.preset),
      revoked: false,
      send_disclaimer: input.sendDisclaimer ?? null,
      ...credential,
      ...scopeFields(input.scope),
    })}
    RETURNING *
  `
  return record!
}

/** The hash of a token value nobody is shown: for rows that must not be reachable by secret. */
export function unseenTokenHash(): string {
  return hashMcpToken(`unissued_${randomBytes(32).toString('base64url')}`)
}

/**
 * Issue a new secret for an existing token, leaving everything else alone.
 *
 * This is the one write a member may make to their own token, and it exists so
 * that responding to a leaked credential never queues behind someone else's
 * approval. Scope is deliberately untouched — rotating changes *what the secret
 * is*, not *what it reaches* — which is what makes it safe to hand to someone
 * who may not edit scope.
 *
 * `expires_at` is untouched too, so a rotated token does not quietly gain
 * another 90 days; that is why an expired one is refused rather than rotated
 * into a new secret that is already dead on arrival. `last_used_at` stays as
 * well: it is the row's audit trail, not the secret's.
 *
 * The plaintext is returned here and nowhere else, exactly as at creation —
 * and only to the token's holder (`actorId` must be `assigned_to`).
 */
export async function rotateToken(token: AppMcpToken, actorId: string): Promise<{ token: string, record: PublicToken }> {
  // Holder only. A new secret is the credential itself, so whoever rotates
  // holds it: letting a manager rotate a colleague's token hands them a
  // working secret issued to someone else — with OAuth on, the very first one,
  // since new tokens are minted without one. A manager who wants a token to
  // stop working revokes it.
  if (token.assigned_to !== actorId) {
    throw createError({
      statusCode: 403,
      statusMessage: 'Only the person this token is for can get a new secret for it. '
        + 'To stop it working, revoke it instead.',
    })
  }
  if (isPendingRequest(token) && !token.revoked) {
    throw createError({
      statusCode: 422,
      statusMessage: 'This token is still waiting for approval. You can get it once it is approved.',
    })
  }
  if (token.revoked) {
    throw createError({
      statusCode: 422,
      statusMessage: 'This token has been revoked. Ask an admin for a new one instead.',
    })
  }
  if (token.expires_at && new Date(token.expires_at).getTime() <= Date.now()) {
    throw createError({
      statusCode: 422,
      statusMessage: 'This token has expired, so a new secret for it would not work. '
        + 'Ask an admin for a new one instead.',
    })
  }
  // A signed-in client's token has no secret to replace: a new one would
  // quietly turn it back into a pasted token. Revoking it signs the client
  // out; signing in again from the client starts a new session.
  if (token.oauth_client_id) {
    throw createError({
      statusCode: 422,
      statusMessage: 'This token belongs to an app that signed in with your account, so it has no secret to replace. '
        + 'To end that app’s access, revoke it; to reconnect, sign in again from the app.',
    })
  }

  const { token: plaintext, hash } = mintMcpToken()
  const record = await updateRow<AppMcpToken>('mcp_tokens', token.id, { token_hash: hash, secret_issued: true })
  return { token: plaintext, record: toPublicToken(record) }
}

/**
 * Change a token's scope without reissuing it.
 *
 * The connector already configured in Claude keeps working; only what it may
 * reach changes, from the next request onward. Scope is read fresh on every MCP
 * request, so there is nothing to invalidate.
 */
export async function updateTokenScope(
  token: AppMcpToken,
  scope: McpScope,
  sendDisclaimer?: string | null,
  label?: string,
): Promise<PublicToken> {
  // `undefined` leaves the disclaimer and the name as they are; a `null`
  // disclaimer turns it off.
  const record = await updateRow<AppMcpToken>('mcp_tokens', token.id, {
    ...scopeFields(scope),
    ...(sendDisclaimer === undefined ? {} : { send_disclaimer: sendDisclaimer }),
    ...(label === undefined ? {} : { label }),
  })
  return toPublicToken(record)
}

/**
 * Revoke rather than delete: access stops immediately, and the row survives so
 * `last_used_at` stays available as an audit trail.
 *
 * Takes a record the caller has already resolved through
 * `resolveTokenForActor()` — this function makes no authorization decision of
 * its own, which is also why it is safe to call in bulk when a member is
 * removed or unassigned.
 */
export async function revokeToken(token: AppMcpToken): Promise<void> {
  await updateRow('mcp_tokens', token.id, { revoked: true })
  // An OAuth grant's access and refresh tokens die with it. `resolveMcpAuth`
  // refuses them already (the row is revoked); deleting them means a refresh
  // finds nothing either. `oauth:prune` catches any a failure here leaves.
  if (token.oauth_client_id) {
    const sql = await appDb()
    await sql`DELETE FROM app.oauth_tokens WHERE token_id = ${token.id}`
  }
}

/**
 * Revoke every live token one member holds, optionally narrowed to one
 * connection.
 *
 * Used wherever an action would otherwise leave a token that still reads
 * "Active" in the UI and answers 401 on the wire: removing a member, demoting
 * an admin, unassigning a connection. Returns how many were revoked so the
 * caller can say so. Pass the caller's transaction where the revoke must stand
 * or fall with the change that caused it.
 */
export async function revokeTokensFor(
  userId: string,
  options: { instanceId?: string } = {},
  db?: Db,
): Promise<number> {
  const sql = db ?? await appDb()
  const revoked = await sql<{ id: string }[]>`
    UPDATE app.mcp_tokens SET revoked = true, updated = now()
    WHERE assigned_to = ${userId} AND NOT revoked
      ${options.instanceId ? sql`AND instance = ${options.instanceId}` : sql``}
    RETURNING id
  `
  // OAuth grants among them lose their access and refresh tokens too (see
  // `revokeToken`).
  if (revoked.length) {
    await sql`DELETE FROM app.oauth_tokens WHERE token_id = ANY(${revoked.map(row => row.id)})`
  }
  return revoked.length
}
