import type { AppInstance } from './app-db'
import type { BodySearchForm, BodySearchVerdict } from './imap-body-search'
import type { MailAttachment } from './imap-client'
import type { McpScope } from './mcp-scope'
import type { AccountKeys, TokenField } from './message-crypto'
import { blindQuery, blindTokens, ContentCryptoError, equalityKey, openJson, sealJson } from './message-crypto'
import { bodyStoreHorizon, capBodyTokens, storedBodyBytes, type BodyStoreUsage } from './imap-body-store'

/**
 * Reads over what the IMAP sync stored: folders, headers, sync state.
 *
 * Every query carries `instance_id = <this connection>`, and folder scope is a
 * predicate in SQL — the same two rules the WhatsApp and Telegram readers keep,
 * for the same reasons. Attachments are not here; they are not in the
 * database. Bodies are read live (imap-client.ts); the only body text in the
 * database is what an owner chose to store for search (#331,
 * `app.mail_bodies`, imap-body-store.ts) — sealed, and read here only as its
 * blind index.
 *
 * **Headers are sealed** (#255): subject, addresses, Message-ID, References and
 * attachment names live in one encrypted value per row (`headers_enc`,
 * message-crypto.ts), opened here only after SQL has filtered and paged. SQL
 * filters on what it can see: dates, flags, folder, `attachment_count`, and
 * `search_tokens` — a keyed blind index of subject and address words, so
 * `from` / `to` / `subject` match whole words and word starts, not any
 * substring. `message_key` is a keyed hash of the Message-ID, which is all the
 * cross-folder collapse below needs.
 *
 * **One message filed in several folders is several rows.** IMAP has no
 * account-wide message identity, and Gmail exposes each label as a folder, so
 * an email labelled "Clients" sits in INBOX and in Clients with different
 * UIDs. A listing across folders collapses rows sharing a `Message-ID`, and
 * the survivor carries every folder in `folders`; a listing of one folder
 * cannot meet a duplicate and is not collapsed. Without this, one email reads
 * as two, counts double, and a model summarising "what came in" reports it
 * twice.
 */

export interface MailAddress {
  name?: string
  address?: string
}

export interface MailSyncState {
  identity: string
  lastAttemptAt?: string
  lastSuccessAt?: string
  lastErrorCode?: string
  lastErrorAt?: string
  authFailed: boolean
  /** While `authFailed`: when the sync tries the password again by itself. Absent = it won't. */
  authRetryAt?: string
  /** Whether the server searches message text, from the sync's probe. Absent = never probed. */
  bodySearch?: { verdict: BodySearchVerdict, form?: BodySearchForm, checkedAt: string }
  /** The owner turned on email text storage: `text` searches what is stored, never the server. */
  storeBodies: boolean
}

export interface MailFolder {
  path: string
  name: string
  specialUse?: string
  /** Skipped folders (All Mail, Junk, Trash, unselectable) are listed but hold no rows. */
  synced: boolean
  /**
   * Why a folder the sync would take is not synced: the server selects it
   * without a UIDVALIDITY (#432), so no message in it can be addressed
   * reliably. Absent for folders skipped by kind.
   */
  notSyncedBecause?: 'no_uidvalidity'
  /** Messages the server reported in the folder at the last sync. */
  serverMessages?: number
  /** Messages synced. Below `serverMessages` while the backfill runs or after it stopped. */
  syncedMessages: number
  unread: number
  lastSyncedAt?: string
  history: {
    /** The oldest message in the folder has been synced. */
    complete: boolean
    /** Why it stopped short: the age limit or the count limit. */
    stopped?: 'days' | 'count'
    oldestSyncedAt?: string
  }
  uidvalidity?: string
}

export interface MailRow {
  folderPath: string
  uidvalidity: string
  uid: string
  messageId?: string
  inReplyTo?: string
  references: string[]
  subject: string
  from: MailAddress[]
  to: MailAddress[]
  cc: MailAddress[]
  sentAt?: string
  receivedAt: string
  flags: string[]
  size?: number
  textPart?: string
  htmlPart?: string
  attachments: MailAttachment[]
  /** Every folder this message is filed in, when read across folders. */
  folders: string[]
}

/** What `headers_enc` holds, sealed as JSON. Everything in it is the sender's text. */
export interface MailHeaders {
  messageId?: string
  inReplyTo?: string
  refs: string[]
  subject: string
  from: MailAddress[]
  to: MailAddress[]
  cc: MailAddress[]
  attachments: MailAttachment[]
}

/** The stored columns made from a message's headers: the sealed value and what SQL may filter on. */
export interface SealedHeaderColumns {
  headers_enc: Buffer
  message_key: string | null
  attachment_count: number
  search_tokens: string[]
}

const addressWords = (list: MailAddress[]) => list.flatMap(a => [a.name ?? '', a.address ?? ''])
const addressText = (list: MailAddress[]) => addressWords(list).join(' ')

/** Every name and address on a message's From, To and Cc: what its `f` and `t` tokens are made from. */
export function headerAddressWords(headers: MailHeaders): string[] {
  return addressWords([...headers.from, ...headers.to, ...headers.cc])
}

/**
 * Seal one message's headers under the connection's current key. Tokens are
 * tagged by field — `s` subject, `f` From, `t` To and Cc — so a search for a
 * sender never matches a subject word.
 */
export function sealMailHeaders(keys: AccountKeys, headers: MailHeaders): SealedHeaderColumns {
  const tokens = new Set([
    ...blindTokens(keys, 's', headers.subject),
    ...blindTokens(keys, 'f', addressText(headers.from)),
    ...blindTokens(keys, 't', addressText([...headers.to, ...headers.cc])),
  ])
  return {
    headers_enc: sealJson(keys, headers),
    message_key: headers.messageId ? equalityKey(keys.current, headers.messageId) : null,
    attachment_count: Math.min(headers.attachments.length, 32_767),
    search_tokens: [...tokens],
  }
}

const unopenableLogged = new Map<string, number>()

/**
 * Open a row's headers. A value that won't open — sealed with a key no longer
 * configured, or damaged — answers 503 rather than a row with no subject: the
 * sync re-fetches such rows (`repairSealedRows` in imap-sync.ts), and until it
 * has, a page quietly missing a sender would read as complete.
 */
export function openMailHeaders(keys: AccountKeys, sealed: Uint8Array): MailHeaders {
  try {
    return openJson<MailHeaders>(keys, sealed)
  }
  catch (cause) {
    if (!(cause instanceof ContentCryptoError)) throw cause
    // Once per connection per 5 minutes: every read of the page would say it again.
    const last = unopenableLogged.get(keys.accountId) ?? 0
    if (Date.now() - last > 5 * 60_000) {
      unopenableLogged.set(keys.accountId, Date.now())
      console.error(`[imap-db] connection ${keys.accountId}: stored headers won't open (${cause.reason}): ${cause.message}`)
    }
    throw createError({
      statusCode: 503,
      message: 'Some synced emails on this connection can\'t be decrypted (their encryption key is no longer configured). '
        + 'A sync within about ten minutes fetches them again; try again then.',
    })
  }
}

/**
 * The SQL test for one header search: every query word's token present, under
 * the current key or (mid-rotation) a previous one. A query with no letters,
 * digits or emoji is refused: it has nothing to match, and "no condition"
 * would return every email.
 */
function tokenMatch(
  sql: Awaited<ReturnType<typeof appDb>>,
  keys: AccountKeys,
  field: TokenField,
  argument: string,
  text: string,
  column = sql`m.search_tokens`,
) {
  const sets = blindQuery(keys, field, text)
  if (!sets.length) {
    throw createError({ statusCode: 400, message: `\`${argument}\` has no letters or digits to search for.` })
  }
  const clauses = sets.map(set => sql`${column} @> ${set}::bigint[]`)
  return sql`(${clauses.reduce((all, clause) => sql`${all} OR ${clause}`)})`
}

/** What `body_enc` holds, sealed as JSON: the stored text, and whether it was cut. */
export interface MailBody {
  text: string
  clipped: boolean
}

/** The stored columns made from one message's text. */
export interface SealedBodyColumns {
  body_enc: Buffer
  body_tokens: string[]
  body_bytes: number
}

/**
 * Seal one message's text under the connection's current key, with its blind
 * index: tag `b`, over the subject and the text — `text` has always matched
 * the subject too, as IMAP's own `TEXT` does. Tokens are capped
 * (imap-body-store.ts); a cap that bites marks the body clipped.
 */
export function sealMailBody(keys: AccountKeys, subject: string, body: MailBody): SealedBodyColumns {
  const capped = capBodyTokens(blindTokens(keys, 'b', `${subject}\n${body.text}`))
  const body_enc = sealJson(keys, { text: body.text, clipped: body.clipped || capped.clipped } satisfies MailBody)
  return { body_enc, body_tokens: capped.tokens, body_bytes: storedBodyBytes(body_enc.length, capped.tokens.length) }
}

/** Open a stored body. Throws `ContentCryptoError` for one that won't open; the sync deletes those. */
export function openMailBody(keys: AccountKeys, sealed: Uint8Array): MailBody {
  return openJson<MailBody>(keys, sealed)
}

/**
 * The folders a token may reach, or undefined for an all-folders token.
 *
 * Stored in `chat_jids`: a token is bound to one connection of one kind, so
 * the column means folders on a mail token the way it means marked ids on a
 * Telegram one. Folder paths are the server's own strings and need no
 * validation beyond being non-empty.
 */
export function scopedMailFolders(scope: McpScope): string[] | undefined {
  if (scope.allChats) return undefined
  return scope.chatJids.filter(path => path.length > 0)
}

/** Refuse loudly, naming the folder — an empty answer would read as "no mail". */
export function assertFolderAllowed(scope: McpScope, path: string): void {
  const allowed = scopedMailFolders(scope)
  if (!allowed || allowed.includes(path)) return
  throw createError({
    statusCode: 403,
    message: `This connector token is not scoped to the folder "${path}". Ask the account owner to add it to the token's allowed folders.`,
  })
}

/**
 * The opaque id a tool hands out for one stored row. It names the folder, the
 * folder's UIDVALIDITY and the UID, so a later fetch can tell a renumbered
 * folder from a missing message. Opaque to the model, not secret: decoding
 * one reveals a folder name the caller was already shown.
 */
export function encodeEmailId(row: Pick<MailRow, 'folderPath' | 'uidvalidity' | 'uid'>): string {
  return Buffer.from(JSON.stringify([row.folderPath, row.uidvalidity, row.uid])).toString('base64url')
}

export function decodeEmailId(emailId: string): { folderPath: string, uidvalidity: string, uid: string } {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(emailId, 'base64url').toString('utf8'))
    if (Array.isArray(parsed) && parsed.length === 3
      && typeof parsed[0] === 'string' && typeof parsed[1] === 'string' && typeof parsed[2] === 'string'
      && /^\d{1,20}$/.test(parsed[1]) && /^\d{1,20}$/.test(parsed[2])) {
      return { folderPath: parsed[0], uidvalidity: parsed[1], uid: parsed[2] }
    }
  }
  catch {}
  throw createError({
    statusCode: 400,
    message: '`emailId` is not one this connector issued. Take ids from list-emails or search-emails, unchanged.',
  })
}

export async function mailSyncState(instance: Pick<AppInstance, 'id'>): Promise<MailSyncState | undefined> {
  const sql = await appDb()
  const [row] = await sql<Array<{
    identity: string
    last_attempt_at?: string
    last_success_at?: string
    last_error_code?: string
    last_error_at?: string
    auth_failed: boolean
    auth_retry_at?: string
    body_search?: BodySearchVerdict
    body_search_form?: BodySearchForm
    body_search_checked_at?: string
    store_bodies: boolean
  }>>`
    SELECT identity, last_attempt_at, last_success_at, last_error_code, last_error_at, auth_failed, auth_retry_at,
           body_search, body_search_form, body_search_checked_at, store_bodies
    FROM app.mail_sync_state WHERE instance_id = ${instance.id}`
  if (!row) return undefined
  return {
    identity: row.identity,
    lastAttemptAt: row.last_attempt_at,
    lastSuccessAt: row.last_success_at,
    lastErrorCode: row.last_error_code,
    lastErrorAt: row.last_error_at,
    authFailed: row.auth_failed,
    ...(row.auth_failed && row.auth_retry_at && { authRetryAt: row.auth_retry_at }),
    ...(row.body_search && row.body_search_checked_at && {
      bodySearch: {
        verdict: row.body_search,
        ...(row.body_search_form && { form: row.body_search_form }),
        checkedAt: row.body_search_checked_at,
      },
    }),
    storeBodies: row.store_bodies,
  }
}

/** Where a connection's email text storage stands (#331). */
export interface MailBodyUsage {
  enabled: boolean
  /** Emails (a message filed in several folders once) synced on this connection. */
  emails: number
  /** Of those, emails whose text is stored and searchable. */
  stored: number
  /** Emails with no text to store (no text part), or whose text the server would not hand over. */
  noText: number
  /** Emails whose text was dropped to stay under the organization's limit. */
  dropped: number
  /** Emails not looked at yet. */
  pending: number
  /** Bytes this connection's stored text counts. */
  bytes: number
  /** Bytes stored across every connection of the organization: what the limit is measured against. */
  orgBytes: number
  /** The organization's limit in bytes; absent = unlimited. */
  limitBytes?: number
  /**
   * While the organization's storage is full and older mail waits for room
   * (`bodyStoreHorizon`): the received date of its oldest stored text. Text of
   * older emails is not kept, dropped or never fetched.
   */
  storedSince?: string
}

/**
 * One message filed in several folders, for stored text (#331): the copies
 * share the Message-ID **and** the server's arrival time (INTERNALDATE) and
 * size. Message-ID alone is the sender's to write, so an email forging another
 * one's would otherwise be credited with — and searchable by — text it does
 * not hold, the forged copy in a folder a scoped token reaches answering for
 * the real one outside it. Arrival time is the server's, set at delivery and
 * kept by COPY, so a forger cannot match an earlier message's. A row missing
 * either is only ever itself. Used where text is fetched once per message
 * (`pendingBodies`), where it is matched (`storedTextMatch`) and counted
 * (`mailBodyUsage`); the listings' own collapse stays on Message-ID.
 */
export function sameMessageSql(sql: Awaited<ReturnType<typeof appDb>>, alias: 'm' | 'bm') {
  const t = sql(alias)
  return sql`(CASE WHEN ${t}.message_key IS NOT NULL AND ${t}.size IS NOT NULL
    THEN 'k' || ${t}.message_key::text || '/' || extract(epoch FROM ${t}.received_at)::text || '/' || ${t}.size::text
    ELSE 'f' || ${t}.folder_path || ':' || ${t}.uid::text END)`
}

/**
 * Counted over the emails a scoped token reaches (`allowed`), collapsed by
 * Message-ID like every listing. `allowed` and `folder` narrow which emails
 * are counted, not which copies answer for them: text stored under one copy
 * (`sameMessageSql`) covers the others, exactly as `storedTextMatch` finds
 * it. Each email lands in one bucket, best first (stored, no text, dropped,
 * pending).
 * With storage off only the organization's figures are read: the per-email
 * counts scan the connection's every row.
 */
export async function mailBodyUsage(
  instance: Pick<AppInstance, 'id' | 'org'>,
  options: { enabled: boolean, allowed?: string[], folder?: string },
): Promise<MailBodyUsage> {
  const sql = await appDb()
  const { enabled } = options
  const none = [{ emails: '0', stored: '0', no_text: '0', dropped: '0', bytes: '0' }]
  const [counts, org] = await Promise.all([
    !enabled ? none : sql<Array<{ emails: string, stored: string, no_text: string, dropped: string, bytes: string }>>`
      WITH copies AS (
        SELECT COALESCE(m.message_key::text, m.folder_path || ':' || m.uid::text) AS k,
               ${sameMessageSql(sql, 'm')} AS same_message,
               m.folder_path, b.state, b.body_bytes,
               ${options.allowed ? sql`m.folder_path = ANY(${options.allowed}::text[])` : sql`true`} AS in_scope
        FROM app.mail_messages m
        LEFT JOIN app.mail_bodies b
          ON b.instance_id = m.instance_id AND b.folder_path = m.folder_path AND b.uid = m.uid
        WHERE m.instance_id = ${instance.id}
      ), messages AS (
        SELECT same_message,
               COALESCE(bool_or(state = 'stored'), false) AS stored,
               COALESCE(bool_or(state IN ('empty', 'failed')), false) AS no_text,
               COALESCE(bool_or(state = 'evicted'), false) AS dropped
        FROM copies
        GROUP BY same_message
      ), emails AS (
        SELECT bool_or(x.stored) AS stored, bool_or(x.no_text) AS no_text, bool_or(x.dropped) AS dropped
        FROM copies c JOIN messages x ON x.same_message = c.same_message
        WHERE c.in_scope
        GROUP BY c.k
        ${options.folder !== undefined ? sql`HAVING bool_or(c.folder_path = ${options.folder})` : sql``}
      )
      SELECT count(*) AS emails,
             count(*) FILTER (WHERE stored) AS stored,
             count(*) FILTER (WHERE NOT stored AND no_text) AS no_text,
             count(*) FILTER (WHERE NOT stored AND NOT no_text AND dropped) AS dropped,
             (SELECT COALESCE(sum(body_bytes), 0) FROM copies WHERE in_scope) AS bytes
      FROM emails`,
    orgStorage(instance.org),
  ])
  const row = counts[0]!
  const emails = Number(row.emails)
  const stored = Number(row.stored)
  const noText = Number(row.no_text)
  const dropped = Number(row.dropped)
  return {
    enabled,
    emails,
    stored,
    noText,
    dropped,
    pending: Math.max(0, emails - stored - noText - dropped),
    bytes: Number(row.bytes),
    orgBytes: org.usedBytes,
    ...(org.limitBytes !== undefined && { limitBytes: org.limitBytes }),
    ...(org.storedSince && { storedSince: org.storedSince }),
  }
}

/** An organization's stored email text against its limit (#331). */
export interface OrgStorage {
  /** Bytes stored across every connection of the organization: what the limit is measured against. */
  usedBytes: number
  /** The organization's limit in bytes; absent = unlimited. */
  limitBytes?: number
  /** As `MailBodyUsage.storedSince`: set only while storage is full. */
  storedSince?: string
}

/**
 * The organization's half of `mailBodyUsage`, also the Billing page's storage
 * meter — one query, so the mailbox page and Billing can't disagree about
 * how full it is. "Full" is `bodyStoreHorizon`'s rule, the one the sync
 * stores by.
 */
export async function orgStorage(orgId: string): Promise<OrgStorage> {
  const usage = await orgBodyUsage(orgId)
  const plan = bodyStoreHorizon(usage)
  return {
    usedBytes: usage.used,
    ...(usage.limit !== undefined && { limitBytes: usage.limit }),
    ...(plan.store && plan.horizon && { storedSince: plan.horizon }),
  }
}

/** The organization's stored text against its limit, as `bodyStoreHorizon` takes it: one query for the sync and the meters. */
export async function orgBodyUsage(orgId: string): Promise<BodyStoreUsage> {
  const sql = await appDb()
  const [row] = await sql<Array<{ used: string, limit_bytes?: string, oldest?: string, evicted: boolean }>>`
    SELECT COALESCE(sum(b.body_bytes), 0) AS used,
           (SELECT max_storage_bytes FROM app.organizations WHERE id = ${orgId}) AS limit_bytes,
           min(b.received_at) FILTER (WHERE b.state = 'stored') AS oldest,
           COALESCE(bool_or(b.state = 'evicted'), false) AS evicted
    FROM app.mail_bodies b JOIN app.instances i ON i.id = b.instance_id
    WHERE i.org = ${orgId}`
  return {
    used: Number(row?.used ?? 0),
    ...(row?.limit_bytes != null && { limit: Number(row.limit_bytes) }),
    ...(row?.oldest && { oldestStored: row.oldest }),
    evicted: row?.evicted ?? false,
  }
}

interface FolderDbRow {
  path: string
  name: string
  special_use?: string
  synced: boolean
  unsyncable?: 'no_uidvalidity'
  uidvalidity?: string
  server_messages?: number
  backfill_complete: boolean
  backfill_stopped?: 'days' | 'count'
  last_synced_at?: string
  synced_messages: string
  unread: string
  oldest_synced_at?: string
}

/** The mailbox's folders, scope applied, INBOX first. */
export async function listMailFolders(
  instance: Pick<AppInstance, 'id'>,
  options: { allowed?: string[], q?: string } = {},
): Promise<MailFolder[]> {
  const sql = await appDb()
  const rows = await sql<FolderDbRow[]>`
    SELECT f.path, f.name, f.special_use, f.synced, f.unsyncable, f.uidvalidity::text AS uidvalidity, f.server_messages,
           f.backfill_complete, f.backfill_stopped, f.last_synced_at,
           count(m.uid) AS synced_messages,
           count(m.uid) FILTER (WHERE NOT ('\\Seen' = ANY(m.flags))) AS unread,
           min(m.received_at) AS oldest_synced_at
    FROM app.mail_folders f
    LEFT JOIN app.mail_messages m ON m.instance_id = f.instance_id AND m.folder_path = f.path
    WHERE f.instance_id = ${instance.id}
      ${options.allowed ? sql`AND f.path = ANY(${options.allowed}::text[])` : sql``}
      ${options.q ? sql`AND f.path ILIKE ${`%${escapeLike(options.q)}%`}` : sql``}
    GROUP BY f.instance_id, f.path
    ORDER BY (f.path = 'INBOX') DESC, (f.synced AND f.unsyncable IS NULL) DESC, f.path`
  return rows.map(row => ({
    path: row.path,
    name: row.name || row.path,
    ...(row.special_use && { specialUse: row.special_use }),
    // Stored rows of a folder gone unsyncable stay in the table, unread, until
    // the server reports a UIDVALIDITY again: none could be fetched meanwhile.
    synced: row.synced && !row.unsyncable,
    ...(row.synced && row.unsyncable && { notSyncedBecause: row.unsyncable }),
    ...(row.server_messages !== undefined && { serverMessages: row.server_messages }),
    syncedMessages: Number(row.synced_messages),
    unread: Number(row.unread),
    ...(row.last_synced_at && { lastSyncedAt: row.last_synced_at }),
    history: {
      complete: row.backfill_complete,
      ...(row.backfill_stopped && { stopped: row.backfill_stopped }),
      ...(row.oldest_synced_at && { oldestSyncedAt: row.oldest_synced_at }),
    },
    ...(row.uidvalidity && { uidvalidity: row.uidvalidity }),
  }))
}

export interface MailPageOptions {
  /** One folder. Absent means every synced folder in scope, collapsed by Message-ID. */
  folder?: string
  /** The only folders this token may reach. Omit for an all-folders token. */
  allowed?: string[]
  limit: number
  /** 1-based, newest first. */
  page: number
  since?: Date
  until?: Date
  unread?: boolean
  flagged?: boolean
  hasAttachments?: boolean
  /** Words of a sender's name or address, each a whole word or the start of one. */
  from?: string
  /** Words of a To or Cc recipient's name or address, each a whole word or the start of one. */
  to?: string
  /** Words in the subject, each a whole word or the start of one. */
  subject?: string
  /** Restrict to these UIDs per folder — the result of a server-side body search. */
  uids?: Array<{ path: string, uids: number[] }>
  /**
   * Words in the stored text (#331), each a whole word or the start of one —
   * only on a connection that stores email text. Matches an email whose text,
   * stored under any copy of it (`sameMessageSql`), holds every word.
   */
  bodyText?: string
}

interface MessageDbRow {
  folder_path: string
  uidvalidity: string
  uid: string
  headers_enc: Buffer
  sent_at?: string
  received_at: string
  flags: string[]
  size?: number
  text_part?: string
  html_part?: string
  folders?: string[]
  total?: string
}

function toMailRow(keys: AccountKeys, row: MessageDbRow): MailRow {
  const headers = openMailHeaders(keys, row.headers_enc)
  return {
    folderPath: row.folder_path,
    uidvalidity: row.uidvalidity,
    uid: row.uid,
    ...(headers.messageId && { messageId: headers.messageId }),
    ...(headers.inReplyTo && { inReplyTo: headers.inReplyTo }),
    references: headers.refs ?? [],
    subject: headers.subject ?? '',
    from: headers.from ?? [],
    to: headers.to ?? [],
    cc: headers.cc ?? [],
    ...(row.sent_at && { sentAt: row.sent_at }),
    receivedAt: row.received_at,
    flags: row.flags ?? [],
    ...(row.size !== undefined && { size: row.size }),
    ...(row.text_part && { textPart: row.text_part }),
    ...(row.html_part && { htmlPart: row.html_part }),
    attachments: headers.attachments ?? [],
    folders: row.folders ?? [row.folder_path],
  }
}

/**
 * The test for `bodyText`: this row's own stored text, or a copy of the same
 * message's (`sameMessageSql`) — text is stored once per message, under its
 * INBOX copy first — holds every word. The copy may sit outside a scoped
 * token's folders: it is the same message, so it says nothing the row in
 * scope does not. Message-ID alone would not do: the sender writes it.
 */
function storedTextMatch(
  sql: Awaited<ReturnType<typeof appDb>>,
  keys: AccountKeys,
  instanceId: string,
  text: string,
) {
  return sql`${sameMessageSql(sql, 'm')} IN (
    SELECT ${sameMessageSql(sql, 'bm')}
    FROM app.mail_bodies b
    JOIN app.mail_messages bm ON bm.instance_id = b.instance_id AND bm.folder_path = b.folder_path AND bm.uid = b.uid
    WHERE b.instance_id = ${instanceId} AND b.state = 'stored'
      AND ${tokenMatch(sql, keys, 'b', 'text', text, sql`b.body_tokens`)})`
}

/**
 * One page of synced headers, newest first.
 *
 * `hasMore` from fetching `limit + 1`, never from `total`; `total` is
 * `COUNT(*) OVER ()` over the collapsed set, so it counts emails, not rows.
 * Both rules are the ones `MessagePage` in chats.ts keeps.
 */
export async function listMailPage(
  instance: Pick<AppInstance, 'id'>,
  options: MailPageOptions,
): Promise<{ rows: MailRow[], hasMore: boolean, total?: number }> {
  const keys = contentKeysFor(instance.id)
  const sql = await appDb()

  let uidFilter = sql``
  if (options.uids) {
    const paths: string[] = []
    const uids: number[] = []
    for (const entry of options.uids) {
      for (const uid of entry.uids) {
        paths.push(entry.path)
        uids.push(uid)
      }
    }
    uidFilter = sql`AND (m.folder_path, m.uid) IN (SELECT * FROM unnest(${paths}::text[], ${uids}::bigint[]))`
  }

  const filters = sql`
    m.instance_id = ${instance.id}
    ${options.folder !== undefined ? sql`AND m.folder_path = ${options.folder}` : sql``}
    ${options.allowed ? sql`AND m.folder_path = ANY(${options.allowed}::text[])` : sql``}
    ${options.since ? sql`AND m.received_at >= ${options.since}` : sql``}
    ${options.until ? sql`AND m.received_at <= ${options.until}` : sql``}
    ${options.unread === undefined ? sql`` : options.unread
      ? sql`AND NOT ('\\Seen' = ANY(m.flags))`
      : sql`AND '\\Seen' = ANY(m.flags)`}
    ${options.flagged === undefined ? sql`` : options.flagged
      ? sql`AND '\\Flagged' = ANY(m.flags)`
      : sql`AND NOT ('\\Flagged' = ANY(m.flags))`}
    ${options.hasAttachments === undefined ? sql`` : options.hasAttachments
      ? sql`AND m.attachment_count > 0`
      : sql`AND m.attachment_count = 0`}
    ${options.from ? sql`AND ${tokenMatch(sql, keys, 'f', 'from', options.from)}` : sql``}
    ${options.to ? sql`AND ${tokenMatch(sql, keys, 't', 'to', options.to)}` : sql``}
    ${options.subject ? sql`AND ${tokenMatch(sql, keys, 's', 'subject', options.subject)}` : sql``}
    ${options.bodyText ? sql`AND ${storedTextMatch(sql, keys, instance.id, options.bodyText)}` : sql``}
    ${uidFilter}`

  const columns = sql`
    m.folder_path, m.uidvalidity::text AS uidvalidity, m.uid::text AS uid, m.headers_enc,
    m.sent_at, m.received_at, m.flags, m.size, m.text_part, m.html_part`

  // The tiebreaker travels with the order, so a row sharing a timestamp lands
  // on exactly one page.
  const rows = options.folder !== undefined
    ? await sql<MessageDbRow[]>`
        SELECT ${columns}, COUNT(*) OVER () AS total
        FROM app.mail_messages m
        WHERE ${filters}
        ORDER BY m.received_at DESC, m.uid DESC
        LIMIT ${options.limit + 1} OFFSET ${(options.page - 1) * options.limit}`
    : await sql<MessageDbRow[]>`
        WITH matched AS (
          SELECT ${columns}, m.uid AS uid_num, COALESCE(m.message_key::text, m.folder_path || ':' || m.uid::text) AS dedupe_key
          FROM app.mail_messages m
          WHERE ${filters}
        ), collapsed AS (
          -- INBOX, then the alphabetically first folder, is the copy that speaks
          -- for the rest: deterministic, so the same call returns the same row.
          SELECT DISTINCT ON (dedupe_key) *,
                 array_agg(folder_path) OVER (PARTITION BY dedupe_key) AS folders
          FROM matched
          ORDER BY dedupe_key, (folder_path = 'INBOX') DESC, folder_path, uid_num
        )
        SELECT *, COUNT(*) OVER () AS total
        FROM collapsed
        ORDER BY received_at DESC, folder_path, uid_num DESC
        LIMIT ${options.limit + 1} OFFSET ${(options.page - 1) * options.limit}`

  const total = Number(rows[0]?.total)
  return {
    rows: rows.slice(0, options.limit).map(row => toMailRow(keys, row)),
    hasMore: rows.length > options.limit,
    total: Number.isFinite(total) ? total : undefined,
  }
}

/**
 * One stored message, with every folder that holds a copy of it. Undefined
 * when this connection has no such row — the caller answers 404, never a
 * live fetch for a UID the sync did not see.
 */
export async function getMailRow(
  instance: Pick<AppInstance, 'id'>,
  ref: { folderPath: string, uidvalidity: string, uid: string },
  allowed?: string[],
): Promise<MailRow | undefined> {
  const keys = contentKeysFor(instance.id)
  const sql = await appDb()
  const [row] = await sql<MessageDbRow[]>`
    SELECT m.folder_path, m.uidvalidity::text AS uidvalidity, m.uid::text AS uid, m.headers_enc,
           m.sent_at, m.received_at, m.flags, m.size, m.text_part, m.html_part,
           CASE WHEN m.message_key IS NULL THEN ARRAY[m.folder_path] ELSE (
             SELECT array_agg(DISTINCT o.folder_path ORDER BY o.folder_path) FROM app.mail_messages o
             WHERE o.instance_id = m.instance_id AND o.message_key = m.message_key
               ${allowed ? sql`AND o.folder_path = ANY(${allowed}::text[])` : sql``}
           ) END AS folders
    FROM app.mail_messages m
    WHERE m.instance_id = ${instance.id} AND m.folder_path = ${ref.folderPath}
      AND m.uid = ${ref.uid} AND m.uidvalidity = ${ref.uidvalidity}`
  return row ? toMailRow(keys, row) : undefined
}

/** Folders in the scope picker's row shape — `jid` carries the path. */
export async function listMailFoldersForPicker(
  instance: Pick<AppInstance, 'id'>,
  q?: string,
): Promise<{ chats: Array<{ jid: string, name: string, isGroup: false, messages: number, synced: boolean }>, hasMore: false, total: number }> {
  const folders = await listMailFolders(instance, { q })
  return {
    hasMore: false,
    total: folders.length,
    chats: folders.map(folder => ({
      jid: folder.path,
      name: folder.path,
      isGroup: false,
      messages: folder.syncedMessages,
      synced: folder.synced,
    })),
  }
}
