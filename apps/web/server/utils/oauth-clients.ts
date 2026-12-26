import { randomBytes } from 'node:crypto'
import type { AppOAuthClient } from './app-db'
import { AttemptLog } from './attempt-log'
import { getPinned, PinnedFetchError, readCapped } from './pinned-fetch'
import {
  cleanClientName,
  validateClientMetadata,
  validCimdUrl,
  validRegistrationRedirects,
} from './oauth-rules'

/**
 * OAuth clients (#413): who may ask a user to sign in, and where codes go.
 *
 * Two ways in, both seen in the spike:
 *
 * - **Client ID Metadata Document** (ChatGPT, Claude.ai, Claude Code): the
 *   `client_id` is an https URL serving the client's metadata. Fetched only on
 *   the consent path — a signed-in user looking at the screen — never by the
 *   token endpoint, which only ever sees clients a code already names. Cached
 *   24 hours; a failed refresh keeps the cached copy.
 * - **Dynamic registration** (RFC 7591, Cursor): anonymous, so throttled per
 *   address; `client_id` = `oac_<random>`. Cursor registers on every connect,
 *   so `oauth:prune` drops registrations no grant names after 7 days.
 *
 * Every client is public (`token_endpoint_auth_method: none`, PKCE S256
 * required). Whatever a client asks for beyond that is substituted, not
 * refused — the registration answers with what was registered.
 */

/** A client as the authorize and token endpoints use it. */
export interface OAuthClient {
  id: string
  kind: 'cimd' | 'dcr'
  name?: string
  redirectUris: string[]
}

const CIMD_TTL_MS = 24 * 60 * 60 * 1000
const CIMD_FETCH_DEADLINE_MS = 10_000
const CIMD_MAX_BYTES = 64 * 1024

/** Registrations per client address per hour. Cursor makes two per connect. */
const REGISTRATIONS_PER_HOUR = 20
/** Metadata document fetches one user may cause per hour (cache misses only). */
const CIMD_FETCHES_PER_HOUR = 30

// Built on first use, never at module load (the #287 TDZ shape).
let registrationLog: AttemptLog | undefined
function registrations(): AttemptLog {
  return registrationLog ??= new AttemptLog({ windowMs: 60 * 60_000, limit: REGISTRATIONS_PER_HOUR, softCap: 20_000, hardCap: 100_000 })
}
let fetchLog: AttemptLog | undefined
function fetches(): AttemptLog {
  return fetchLog ??= new AttemptLog({ windowMs: 60 * 60_000, limit: CIMD_FETCHES_PER_HOUR, softCap: 20_000, hardCap: 100_000 })
}

function fromRow(row: AppOAuthClient): OAuthClient {
  const uris = Array.isArray(row.redirect_uris) ? row.redirect_uris.filter((u): u is string => typeof u === 'string') : []
  return { id: row.id, kind: row.kind, name: row.client_name, redirectUris: uris }
}

/** The client's kind by its id's shape, or undefined for an id that can be neither. */
function clientKindOf(clientId: unknown): 'cimd' | 'dcr' | undefined {
  if (typeof clientId !== 'string') return undefined
  if (/^oac_[A-Za-z0-9_-]{20,64}$/.test(clientId)) return 'dcr'
  if (validCimdUrl(clientId)) return 'cimd'
  return undefined
}

/**
 * Register a client (RFC 7591). Throws 429 past the per-address cap, 400 with
 * an RFC 7591 error body for unusable redirect URIs.
 */
export async function registerClient(
  body: Record<string, unknown>,
  throttleKey: string,
  onThrottled: (retryInMs: number) => never,
): Promise<Record<string, unknown>> {
  const redirectUris = validRegistrationRedirects(body.redirect_uris)
  if (!redirectUris) {
    throw createError({
      statusCode: 400,
      data: { error: 'invalid_redirect_uri', error_description: 'redirect_uris must list 1–10 URIs: https, http on localhost, or a private-use scheme.' },
    })
  }

  const now = Date.now()
  const retryAt = registrations().blockedUntil(throttleKey, now)
  if (retryAt) onThrottled(retryAt - now)
  registrations().add(throttleKey, now)

  const id = `oac_${randomBytes(24).toString('base64url')}`
  const name = cleanClientName(body.client_name)
  const sql = await appDb()
  await sql`
    INSERT INTO app.oauth_clients (id, kind, client_name, redirect_uris)
    VALUES (${id}, 'dcr', ${name ?? null}, ${sql.json(redirectUris)})
  `
  return {
    client_id: id,
    client_id_issued_at: Math.floor(now / 1000),
    ...(name && { client_name: name }),
    redirect_uris: redirectUris,
    // What was registered, whatever was asked: a public client using the
    // authorization code flow with refresh.
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  }
}

/** One fetch per document URL at a time; concurrent consent screens share it. */
const inFlight = new Map<string, Promise<OAuthClient>>()

/**
 * Resolve a client for the consent screen. A dynamic client from its row; a
 * metadata document from the cache, refetched when older than 24 hours.
 *
 * Throws 400 `invalid_client` (with a message for the consent page) when the
 * client cannot be resolved. A failed refetch keeps the cached copy: a
 * client's metadata host being down for a minute must not lock its users out.
 * `userId` keys the fetch throttle — any signed-in user can make us fetch a
 * URL of their choosing, if only a public https one.
 */
export async function resolveClientForConsent(clientId: unknown, userId: string): Promise<OAuthClient> {
  const kind = clientKindOf(clientId)
  if (!kind) throw invalidClient('This sign-in link names no valid client.')
  const id = clientId as string
  const sql = await appDb()
  const [row] = await sql<AppOAuthClient[]>`SELECT * FROM app.oauth_clients WHERE id = ${id}`

  if (kind === 'dcr') {
    if (!row || row.kind !== 'dcr') throw invalidClient('This app is not registered here. Start the connection again from the app.')
    return fromRow(row)
  }

  const fresh = row?.metadata_fetched_at && Date.now() - new Date(row.metadata_fetched_at).getTime() < CIMD_TTL_MS
  if (row && fresh) return fromRow(row)

  const pending = inFlight.get(id)
  if (pending) return await pending

  const now = Date.now()
  if (fetches().blockedUntil(userId, now)) {
    if (row) return fromRow(row)
    throw invalidClient('Too many sign-in attempts from new apps. Try again in a while.')
  }
  fetches().add(userId, now)

  const work = fetchClientMetadata(id).then(
    async (doc) => {
      await sql`
        INSERT INTO app.oauth_clients (id, kind, client_name, redirect_uris, metadata_fetched_at)
        VALUES (${id}, 'cimd', ${doc.name ?? null}, ${sql.json(doc.redirectUris)}, now())
        ON CONFLICT (id) DO UPDATE SET
          client_name = EXCLUDED.client_name,
          redirect_uris = EXCLUDED.redirect_uris,
          metadata_fetched_at = now()
        WHERE app.oauth_clients.kind = 'cimd'
      `
      return doc
    },
    (error: unknown) => {
      // Host only: a document URL may carry a path its owner considers private.
      console.warn(`[oauth] client metadata from ${new URL(id).host} unusable: ${(error as Error).message}`)
      if (row) return fromRow(row)
      throw invalidClient(`The app's sign-in details at ${new URL(id).host} could not be read. Try again, or contact the app's developer.`)
    },
  ).finally(() => inFlight.delete(id))
  inFlight.set(id, work)
  return await work
}

/** Fetch and check one metadata document. Throws an Error whose message is safe to log. */
async function fetchClientMetadata(url: string): Promise<OAuthClient> {
  const signal = AbortSignal.timeout(CIMD_FETCH_DEADLINE_MS)
  let response
  try {
    response = await getPinned(new URL(url), {
      label: 'Client metadata URL',
      signal,
      headers: { 'accept': 'application/json', 'user-agent': 'Automata-OAuth/1.0' },
      // Any signed-in user can make this fetch happen; the private-targets
      // opt-out trusts whoever types an address, which is not who this is.
      refusePrivate: true,
    })
  }
  catch (error) {
    if (error instanceof PinnedFetchError) throw new Error(`fetch failed (${error.reason}${error.code ? ` ${error.code}` : ''})`)
    throw new Error('address refused')
  }
  const status = response.statusCode ?? 0
  if (status !== 200) {
    response.resume()
    // Redirects are not followed: the document must live at its own id.
    throw new Error(`answered HTTP ${status}`)
  }
  let raw: Buffer
  try {
    raw = await readCapped(response, CIMD_MAX_BYTES, signal)
  }
  catch (error) {
    throw new Error(`body unreadable (${(error as PinnedFetchError).reason ?? 'error'})`)
  }
  let doc: unknown
  try {
    doc = JSON.parse(raw.toString('utf8'))
  }
  catch {
    throw new Error('not JSON')
  }
  const checked = validateClientMetadata(doc, url)
  if (!checked.ok) throw new Error(checked.reason)
  return { id: url, kind: 'cimd', name: checked.clientName, redirectUris: checked.redirectUris }
}

function invalidClient(message: string) {
  return createError({ statusCode: 400, statusMessage: message, data: { error: 'invalid_client' } })
}

/** Note a client's use, best effort. */
export function touchClient(clientId: string): void {
  appDb()
    .then(sql => sql`UPDATE app.oauth_clients SET last_used_at = now() WHERE id = ${clientId}`)
    .catch(error => console.warn(`[oauth] could not record use of a client: ${(error as Error)?.message ?? error}`))
}
