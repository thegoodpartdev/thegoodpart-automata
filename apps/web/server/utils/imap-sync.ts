import type { ImapFlow, FetchMessageObject, ListResponse, MessageAddressObject, SearchObject } from 'imapflow'
import type { Sql } from 'postgres'
import type { AppInstance } from './app-db'
import { bodySearchDue } from './imap-body-search'
import type { BodySearchForm, BodySearchVerdict } from './imap-body-search'
import { bodyStoreHorizon, clipBodyText } from './imap-body-store'
import type { BodyProbeCandidate, ImapTarget } from './imap-client'
import type { MailBody, MailHeaders, SealedBodyColumns, SealedHeaderColumns } from './imap-db'
import { headerAddressWords, openMailBody, openMailHeaders, orgBodyUsage, sameMessageSql, sealMailBody, sealMailHeaders } from './imap-db'
import { KEY_ID_BYTES, KEY_ID_SQL_START, type AccountKeys } from './message-crypto'

/**
 * Copies a mailbox's **headers** into `app.mail_*`, so listing, counting and
 * searching by sender, subject and date are SQL. Attachments are never synced
 * and bodies are fetched live when a tool asks (imap-client.ts), so a row is
 * about a kilobyte whatever the message weighs. The one exception is opt-in:
 * a connection whose owner turned on email text storage also gets each
 * message's text, sealed and indexed for search (`storeBodies`, #331).
 *
 * Runs in-process from the `imap:sync` task every two minutes, and on demand
 * from the dashboard's "Sync now". Rules easy to undo:
 *
 * - **A lease, claimed by conditional UPDATE, decides who syncs.** Every
 *   replica runs the task; `lease_until < now()` lets exactly one of them in
 *   per mailbox per run, without holding a database connection for the
 *   minutes a backfill takes. The lease outlives `RUN_BUDGET_MS` by a margin,
 *   so a slow run is not joined by a second one halfway through.
 * - **UIDVALIDITY is checked before every folder.** A changed value means the
 *   server renumbered the folder and every stored UID may name a different
 *   message now; the folder's rows are deleted and it starts again. Keeping
 *   them would attach one message's headers to another's body.
 * - **Identity is checked before every run.** New credentials naming another
 *   mailbox delete everything synced from the old one.
 * - **A refused login backs off, then stops the sync** (`auth_failed`) until
 *   the credentials change or Sync now. Retrying a refused password every two
 *   minutes is how providers lock accounts. But providers also refuse a good
 *   password now and then (Zoho: one `AUTHENTICATIONFAILED` between two runs
 *   that logged in), so credentials that have logged in before (`login_ok_at`)
 *   get `AUTH_RETRY_DELAYS` — a handful of logins spread over a day — before
 *   the stop is final. Credentials that never logged in stop at the first
 *   refusal. Only a refusal counts: a timeout proves nothing about the
 *   password, so it neither adds to nor clears `auth_failures`.
 * - **Every write is an idempotent upsert**, so a run that dies halfway leaves
 *   nothing a later run cannot redo.
 * - **Gmail's All Mail, Junk and Trash are listed but not synced.** All Mail
 *   holds every message again under a second UID; Junk and Trash are not what
 *   anyone means by "my mail". They still appear in `list-mail-folders` with
 *   `synced: false`, so their existence is not hidden.
 * - **Whether the server searches text is probed here, never on a tool's path**
 *   (`checkBodySearch`, #330): right after INBOX, which syncs first, so a new
 *   connection's first run answers it within a minute of connecting and a long
 *   backfill of other folders cannot starve it; then monthly, a day after an
 *   undecided one, and on every Sync now. A probe that fails never fails the
 *   run.
 * - **Email text is stored only when the owner turned it on**, after the
 *   headers, in time the header sync leaves it (`BODY_RESERVE_MS`). Storing
 *   text that fails never fails the run either. imap-body-store.ts has the
 *   rules.
 */

const LEASE_MS = 10 * 60_000
/** Work per mailbox per run. Whatever is left is the next run's. */
const RUN_BUDGET_MS = 4 * 60_000
/**
 * Where a run is cut off, not wound down. `RUN_BUDGET_MS` is only checked
 * between folders and chunks, and imapflow's `socketTimeout` is an idle timer,
 * so a server that trickles a reply never trips either. Past this the socket is
 * closed under the run. Inside `LEASE_MS`, so the lease really does outlive it.
 */
const RUN_HARD_LIMIT_MS = RUN_BUDGET_MS + 2 * 60_000
/** Headers fetched per folder per run, newest first, while backfilling. */
const BACKFILL_CHUNK = 500
/** New mail fetched per folder per run. A mailbox offline for a month catches up over several runs. */
const NEW_CHUNK = 2000
/** Without CONDSTORE, how many of the newest messages have their flags re-read each run. */
const FLAG_REFRESH = 500
/** Flag changes held before they are written: rows, and characters, since one row's flags can fill a whole line. */
const FLAG_BATCH = 1000
const FLAG_BATCH_CHARS = 1024 * 1024
/** Mailboxes synced at once by one process. */
const CONCURRENCY = 4
/** A full UID listing to find expunged messages, every Nth run — and always when counts disagree. */
const EXPUNGE_EVERY = 5

/**
 * After the Nth consecutive refused login, the scheduled sync waits this long
 * before trying again; past the last entry it stops until the credentials
 * change or Sync now. Postgres intervals, indexed 1-based by `auth_failures`.
 */
const AUTH_RETRY_DELAYS = ['15 minutes', '1 hour', '6 hours', '24 hours']

const SKIPPED_SPECIAL_USE = new Set(['\\All', '\\Junk', '\\Trash'])

export interface MailSyncLimits {
  days: number
  max: number
}

/**
 * The `SET` columns for credentials that just logged in: any refusal streak
 * and retry wait cleared, and `login_ok_at` marking them as having worked —
 * which is what earns a later refusal the retry schedule rather than a stop.
 */
export function loginWorked(sql: Sql) {
  return sql`auth_failed = false, auth_failures = 0, auth_retry_at = NULL, login_ok_at = now()`
}

export function mailSyncLimits(): MailSyncLimits {
  const config = useRuntimeConfig()
  const days = Number(config.imapBackfillDays)
  const max = Number(config.imapBackfillMax)
  return {
    days: Number.isFinite(days) && days > 0 ? days : 365,
    max: Number.isFinite(max) && max > 0 ? max : 50_000,
  }
}

/** The scheduled task: every IMAP connection, a few at a time. */
export async function runImapSync(): Promise<{ claimed: number, failed: number }> {
  const sql = await appDb()
  const instances = await sql<AppInstance[]>`SELECT * FROM app.instances WHERE kind = 'imap'`

  let claimed = 0
  let failed = 0
  // Each mailbox bounded on top of the socket being closed at
  // `RUN_HARD_LIMIT_MS`: a mailbox server is user-chosen, and a run that never
  // settles would hold this task, and through Nitro's `runTask` every later
  // one, for every other mailbox (GHSA-g2cf-mx92-xc53).
  const tally = (outcome: SyncOutcome) => {
    if (outcome === 'synced' || outcome === 'failed') claimed++
    if (outcome === 'failed') failed++
  }
  await forEachBounded(instances, {
    concurrency: CONCURRENCY,
    deadlineMs: RUN_HARD_LIMIT_MS + 60_000,
    what: instance => `syncing mailbox ${instance.id}`,
    onError: (instance, error) => {
      tally('failed')
      console.error(`[imap-sync] sync of ${instance.id} did not finish`, error)
    },
  }, async instance => tally(await syncMailbox(instance)))
  return { claimed, failed }
}

/**
 * Start a sync now, without waiting for it. Answers whether one was started —
 * `false` when another run holds the lease, which is already doing the work.
 *
 * `store-bodies` is the start that turning on email text storage gives: an
 * ordinary run, sooner. Only Sync now (and new credentials, which call it)
 * retries a refused password or asks the body search question again.
 */
export async function requestImapSync(instance: AppInstance, from: 'sync-now' | 'store-bodies' = 'sync-now'): Promise<boolean> {
  const syncNow = from === 'sync-now'
  const lease = await claimLease(instance, { ignoreAuthFailure: syncNow })
  if (!lease) return false
  // Sync now also asks the body search question again: it is the button an
  // owner presses after their provider changed something.
  void runClaimed(instance, lease, { probeBodySearch: syncNow })
    .catch(cause => console.error(`[imap-sync] sync of ${instance.id} failed`, cause))
  return true
}

/**
 * The owner's email text storage switch (#331). On: the next run starts
 * storing, and one is started now. Off: every stored body of the connection
 * is deleted in the same transaction — the update locks the sync state row,
 * which the text phase reads under a share lock before each write
 * (`insertBodies`), so a batch in flight is either refused or deleted here.
 */
export async function setMailTextStorage(instance: AppInstance, enabled: boolean): Promise<void> {
  // No key, nothing to seal with: refused now, rather than a switch that
  // reads on and stores nothing.
  if (enabled) contentKeysFor(instance.id)
  const sql = await appDb()
  await sql.begin(async (tx) => {
    await tx`
      INSERT INTO app.mail_sync_state (instance_id, store_bodies) VALUES (${instance.id}, ${enabled})
      ON CONFLICT (instance_id) DO UPDATE SET store_bodies = EXCLUDED.store_bodies`
    if (!enabled) await tx`DELETE FROM app.mail_bodies WHERE instance_id = ${instance.id}`
  })
  if (enabled) {
    await requestImapSync(instance, 'store-bodies')
      .catch(cause => console.error(`[imap-sync] sync of ${instance.id} did not start`, cause))
  }
}

type SyncOutcome = 'synced' | 'failed' | 'busy' | 'skipped'

export async function syncMailbox(instance: AppInstance): Promise<SyncOutcome> {
  const lease = await claimLease(instance, { ignoreAuthFailure: false })
  if (!lease) return 'busy'
  return await runClaimed(instance, lease)
}

interface Lease {
  runs: number
  target: ImapTarget
}

async function claimLease(instance: AppInstance, options: { ignoreAuthFailure: boolean }): Promise<Lease | undefined> {
  const target = imapTargetOf(instance)
  if (!target) return undefined

  const sql = await appDb()
  await sql`INSERT INTO app.mail_sync_state (instance_id) VALUES (${instance.id}) ON CONFLICT DO NOTHING`
  const [row] = await sql<Array<{ runs: number }>>`
    UPDATE app.mail_sync_state
    SET lease_until = now() + ${`${LEASE_MS} milliseconds`}::interval,
        last_attempt_at = now(),
        runs = runs + 1
    WHERE instance_id = ${instance.id}
      AND lease_until < now()
      ${options.ignoreAuthFailure ? sql`` : sql`AND (NOT auth_failed OR auth_retry_at <= now())`}
    RETURNING runs`
  return row ? { runs: row.runs, target } : undefined
}

async function runClaimed(instance: AppInstance, lease: Lease, options: { probeBodySearch?: boolean } = {}): Promise<SyncOutcome> {
  const sql = await appDb()
  const deadline = Date.now() + RUN_BUDGET_MS
  let client: ImapFlow | undefined
  let cutOff = false
  /** Past the login: these credentials work, whatever the run does next. */
  let loggedIn = false
  // Closing the socket rejects whatever command is waiting on it, so the run
  // unwinds through the ordinary failure path below. Before `openImap` has
  // returned there is no client here to close, so the abort reaches it there
  // (GHSA-rv5g-x6rm-cvh5).
  const abort = new AbortController()
  const watchdog = setTimeout(() => {
    cutOff = true
    abort.abort()
    client?.close()
  }, RUN_HARD_LIMIT_MS)
  try {
    // No key, no sync: everything a row holds from the sender is sealed, and
    // there is no plaintext fallback (encryption-key-check.ts says so at boot).
    const keys = contentKeysFor(instance.id)
    await resetIfIdentityChanged(instance, lease.target)
    const storing = (await mailSyncState(instance))?.storeBodies ?? false
    client = await openImap(lease.target, undefined, { signal: abort.signal })
    if (cutOff) throw new DeadlineExceededError(`syncing mailbox ${instance.id}`, RUN_HARD_LIMIT_MS)
    loggedIn = true
    const headerDeadline = storing ? deadline - BODY_RESERVE_MS : deadline
    const folderFailed = await syncFolders(instance, client, lease, headerDeadline, options.probeBodySearch ?? false)
    await repairSealedRows(instance, keys, lease)
    // Read again: switched on while this run synced headers — the setup
    // screen offers it right after the mailbox is added, during the first
    // run — it starts now, in what is left of the budget, not a run later.
    if (storing || (await mailSyncState(instance))?.storeBodies) await storeBodies(instance, client, keys, deadline)
    if (folderFailed) {
      // Not a success: last_success_at is what `syncedAt`, `staleSyncNote`
      // and the dashboard read as "listings are current up to here", and a
      // folder that failed was not brought up to date. The other folders'
      // progress is kept in their own rows.
      await sql`
        UPDATE app.mail_sync_state
        SET last_error_code = ${folderFailed}, last_error_at = now(), lease_until = now(), ${loginWorked(sql)}
        WHERE instance_id = ${instance.id}`
      return 'failed'
    }
    await sql`
      UPDATE app.mail_sync_state
      SET last_success_at = now(), last_error_code = NULL, lease_until = now(), ${loginWorked(sql)}
      WHERE instance_id = ${instance.id}`
    return 'synced'
  }
  catch (cause) {
    const keyMissing = (cause as { data?: { code?: string } })?.data?.code === 'encryption_key_missing'
    const described = keyMissing
      ? { code: 'encryption_key_missing', auth: false }
      : (cause as { statusCode?: number })?.statusCode
          ? { code: 'host_refused', auth: false }
          : describeImapError(cause)
    // Logged with the cause: a handled failure is otherwise invisible, and the
    // stored code is all the dashboard shows. A missing key was announced at
    // boot; once per run per mailbox would only bury it.
    if (!keyMissing) console.error(`[imap-sync] connection ${instance.id} failed (${described.code})`, cause)
    // SET reads the row as it was, so `auth_failures + 1` indexes the delay
    // for this refusal; past the array's end the index answers NULL, and so
    // does the sum: no retry. NULL `login_ok_at` = never logged in = none.
    const [state] = await sql<Array<{ auth_failures: number, auth_retry_at?: string }>>`
      UPDATE app.mail_sync_state
      SET last_error_code = ${described.code}, last_error_at = now(), lease_until = now(),
          auth_failed = ${described.auth},
          auth_failures = CASE WHEN ${described.auth} THEN auth_failures + 1
                               WHEN ${loggedIn} THEN 0 ELSE auth_failures END,
          auth_retry_at = CASE WHEN ${described.auth} AND login_ok_at IS NOT NULL
                               THEN now() + (${AUTH_RETRY_DELAYS}::interval[])[auth_failures + 1] END,
          login_ok_at = CASE WHEN ${loggedIn} THEN now() ELSE login_ok_at END
      WHERE instance_id = ${instance.id}
      RETURNING auth_failures, auth_retry_at`.catch(() => [])
    if (described.auth && state) {
      console.error(state.auth_retry_at
        ? `[imap-sync] connection ${instance.id}: login refused ${state.auth_failures} time(s) in a row, next try at ${state.auth_retry_at}`
        : `[imap-sync] connection ${instance.id}: login refused ${state.auth_failures} time(s) in a row, sync stopped until the credentials change or Sync now`)
    }
    return 'failed'
  }
  finally {
    if (client) await closeImap(client)
    clearTimeout(watchdog)
  }
}

/**
 * Forget everything synced under a different mailbox. Also called by the
 * credential update, in its own transaction, so the dashboard never shows the
 * old mailbox's folders under the new one's name.
 */
export async function resetIfIdentityChanged(instance: Pick<AppInstance, 'id'>, target: Pick<ImapTarget, 'host' | 'user'>): Promise<void> {
  const identity = imapIdentity(target)
  const sql = await appDb()
  await sql.begin(async (tx) => {
    const [state] = await tx<Array<{ identity: string }>>`
      SELECT identity FROM app.mail_sync_state WHERE instance_id = ${instance.id} FOR UPDATE`
    if (state && state.identity === identity) return
    await tx`DELETE FROM app.mail_folders WHERE instance_id = ${instance.id}`
    await tx`
      INSERT INTO app.mail_sync_state (instance_id, identity) VALUES (${instance.id}, ${identity})
      ON CONFLICT (instance_id) DO UPDATE
      SET identity = EXCLUDED.identity, last_error_code = NULL,
          auth_failed = false, auth_failures = 0, auth_retry_at = NULL, login_ok_at = NULL,
          last_success_at = NULL,
          body_search = NULL, body_search_form = NULL, body_search_checked_at = NULL,
          -- The owner chose to store this mailbox's text, not the next one's;
          -- a row with no identity yet has not synced any mailbox.
          store_bodies = app.mail_sync_state.store_bodies AND app.mail_sync_state.identity = ''`
  })
}

/** Newest INBOX messages with a text part: what a body search probe picks from. */
const PROBE_CANDIDATES = 10

/**
 * Ask whether the server searches message text, when it is due (#330).
 *
 * Probes INBOX messages the sync has stored — called right after INBOX is
 * synced, so a new connection's first run already has some. An empty INBOX
 * writes nothing and a later run probes; one holding only HTML mail has
 * nothing to probe with: undecided.
 *
 * Never fails the run, and never makes a decided verdict undecided: a probe
 * that cannot tell (a dropped connection, too few usable messages) leaves a
 * `supported` or `unsupported` from before standing, and only moves the date,
 * so a flaky run cannot switch a server's warning off. The probed words are
 * never logged — only the outcomes.
 */
async function checkBodySearch(instance: AppInstance, client: ImapFlow, force: boolean): Promise<void> {
  const sql = await appDb()
  const store = (verdict: BodySearchVerdict, form?: BodySearchForm) => recordBodySearch(instance.id, verdict, form)

  try {
    const state = await mailSyncState(instance)
    if (!bodySearchDue(state?.bodySearch, Date.now(), force)) return

    let candidates: BodyProbeCandidate[] = []
    if (!client.capabilities.has('X-GM-EXT-1')) {
      const keys = contentKeysFor(instance.id)
      const rows = await sql<Array<{
        folder_path: string
        uidvalidity: string
        uid: string
        text_part: string
        headers_enc: Buffer
      }>>`
        SELECT folder_path, uidvalidity::text AS uidvalidity, uid::text AS uid, text_part, headers_enc
        FROM app.mail_messages
        WHERE instance_id = ${instance.id} AND upper(folder_path) = 'INBOX' AND text_part IS NOT NULL
        ORDER BY received_at DESC, uid DESC
        LIMIT ${PROBE_CANDIDATES}`
      if (!rows.length) {
        const [any] = await sql`
          SELECT 1 FROM app.mail_messages WHERE instance_id = ${instance.id} AND upper(folder_path) = 'INBOX' LIMIT 1`
        if (!any) return
      }
      // A row that won't open (its key removed; repairSealedRows refetches
      // it) can't say which words to avoid, so it isn't probed.
      candidates = rows.flatMap((row) => {
        let headers: MailHeaders
        try {
          headers = openMailHeaders(keys, row.headers_enc)
        }
        catch {
          return []
        }
        return [{
          folderPath: row.folder_path,
          uidvalidity: row.uidvalidity,
          uid: Number(row.uid),
          textPart: row.text_part,
          headers: [headers.subject, ...headerAddressWords(headers)],
        }]
      })
    }

    const report = await probeBodySearch(client, candidates)
    await store(report.verdict, report.form)
    console.info(`[imap-sync] connection ${instance.id}: body search ${report.verdict}`
      + `${report.form ? ` (${report.form})` : ''}, probed ${report.outcomes.length} message(s): ${report.outcomes.join(', ') || 'none'}`)
  }
  catch (cause) {
    // Code and error class only, never the error itself: an IMAP error
    // carries the server's reply, which may quote the word searched for.
    const kind = cause instanceof Error ? cause.name : typeof cause
    console.error(`[imap-sync] connection ${instance.id}: body search probe failed (${describeImapError(cause).code}, ${kind})`)
    await store('unknown').catch(() => {})
  }
}

/**
 * Store a probe's verdict. Undecided never overwrites decided — only moves the
 * date — so a flaky probe cannot switch a server's warning off.
 */
async function recordBodySearch(instanceId: string, verdict: BodySearchVerdict, form?: BodySearchForm): Promise<void> {
  const sql = await appDb()
  await sql`
    UPDATE app.mail_sync_state
    SET body_search = CASE WHEN ${verdict}::text = 'unknown' AND body_search IN ('supported', 'unsupported')
                           THEN body_search ELSE ${verdict}::text END,
        body_search_form = CASE WHEN ${verdict}::text = 'unknown' AND body_search IN ('supported', 'unsupported')
                                THEN body_search_form ELSE ${form ?? null}::text END,
        body_search_checked_at = now()
    WHERE instance_id = ${instanceId}`
}

/**
 * The "Test connection" step right after a mailbox is added (setup and the
 * new-connection page): does this server search inside emails? Asked live,
 * on a connection of its own (`probeBodySearchNow`), so the owner can turn on
 * email text storage before connecting an AI instead of finding a notice on
 * the dashboard later.
 *
 * A decided verdict is recorded as the sync's own probe records one, so the
 * dashboard and `search-emails` agree with what the step showed. An undecided
 * one (empty INBOX, nothing but HTML mail) is not: the sync probes after INBOX
 * as before. The sync state row is made for this mailbox first, so the first
 * sync's identity check does not wipe the verdict as another mailbox's.
 */
export async function testMailBodySearch(instance: AppInstance): Promise<BodySearchVerdict> {
  const target = imapTargetOf(instance)
  if (!target) throw createError({ statusCode: 409, message: 'No mailbox credentials are stored for this connection.' })
  await resetIfIdentityChanged(instance, target)
  let report: Awaited<ReturnType<typeof probeBodySearchNow>>
  try {
    report = await probeBodySearchNow(target)
  }
  catch (cause) {
    if ((cause as { statusCode?: number })?.statusCode) throw cause
    const described = describeImapError(cause)
    // Code and error class only: an IMAP error carries the server's reply.
    const kind = cause instanceof Error ? cause.name : typeof cause
    console.error(`[imap-sync] connection ${instance.id}: body search test failed (${described.code}, ${kind})`)
    throw createError({ statusCode: 502, message: imapErrorMessage(described.code), data: { code: described.code } })
  }
  if (report.verdict !== 'unknown') await recordBodySearch(instance.id, report.verdict, report.form)
  console.info(`[imap-sync] connection ${instance.id}: body search ${report.verdict}`
    + `${report.form ? ` (${report.form})` : ''}, tested on setup, probed ${report.outcomes.length} message(s): ${report.outcomes.join(', ') || 'none'}`)
  return report.verdict
}

/** Rows re-sealed per run while a rotation is under way. */
const RESEAL_BATCH = 500

/**
 * How long a mailbox found fully sealed with the current key goes unscanned
 * while no rotation is configured. The scan reads every row of the mailbox (no
 * index serves the key-id test), and with no previous key configured a stale
 * row can only come from a key removed from config — a restart, which empties
 * this — or another replica still running a different keyring during a deploy,
 * which this bounds rather than misses.
 */
const SEALED_CLEAN_RECHECK_MS = 60 * 60_000

/** Mailboxes the scan last found clean, and when — in-process; a restart rescans. */
const sealedCleanAt = new Map<string, number>()

/**
 * Keep every row openable with the current key.
 *
 * After a rotation (new `NUXT_ENCRYPTION_MASTER_KEY`, the old one moved to
 * `NUXT_ENCRYPTION_PREVIOUS_KEYS`), rows sealed with the old key are opened
 * and sealed again, tokens and Message-ID key included — they are a function
 * of the headers alone, so no IMAP fetch. `RESEAL_BATCH` a run; one line when
 * none are left, which is when the old key can go.
 *
 * A row that won't open — its key already removed — can't be re-sealed: its
 * folder's rows that won't open are deleted and the folder's cursor reset, so
 * the next run fetches its headers again (an upsert, so the rows that did
 * open are rewritten in place). Readers answer 503 for such rows until then.
 *
 * Runs every `EXPUNGE_EVERY`th run when no previous key is configured (only
 * a removed key leaves stale rows then), every run while one is.
 */
async function repairSealedRows(instance: AppInstance, keys: AccountKeys, lease: Lease): Promise<void> {
  const rotating = contentKeyRotating()
  if (!rotating && lease.runs % EXPUNGE_EVERY !== 0) return
  const cleanAt = sealedCleanAt.get(instance.id)
  if (!rotating && cleanAt !== undefined && Date.now() - cleanAt < SEALED_CLEAN_RECHECK_MS) return
  const headersClean = await resealHeaders(instance, keys)
  const bodiesClean = await resealBodies(instance, keys)
  if (headersClean && bodiesClean) sealedCleanAt.set(instance.id, Date.now())
  else sealedCleanAt.delete(instance.id)
}

/** One batch of header rows sealed with another key; answers whether there were none. */
async function resealHeaders(instance: AppInstance, keys: AccountKeys): Promise<boolean> {
  const sql = await appDb()
  const current = keys.current.id
  const stale = await sql<Array<{ folder_path: string, uid: string, headers_enc: Buffer }>>`
    SELECT folder_path, uid::text AS uid, headers_enc FROM app.mail_messages
    WHERE instance_id = ${instance.id}
      AND substring(headers_enc FROM ${KEY_ID_SQL_START}::int FOR ${KEY_ID_BYTES}::int) <> ${current}
    LIMIT ${RESEAL_BATCH}`
  if (!stale.length) return true

  const resealed: Array<{ folder_path: string, uid: string } & SealedHeaderColumns> = []
  const unopenable = new Map<string, string[]>()
  for (const row of stale) {
    let headers: MailHeaders
    try {
      headers = openMailHeaders(keys, row.headers_enc)
    }
    catch {
      unopenable.set(row.folder_path, [...(unopenable.get(row.folder_path) ?? []), row.uid])
      continue
    }
    resealed.push({ folder_path: row.folder_path, uid: row.uid, ...sealMailHeaders(keys, headers) })
  }

  if (resealed.length) {
    // One statement per row: four columns of different types, few rows, once.
    await sql.begin(async (tx) => {
      for (const row of resealed) {
        await tx`
          UPDATE app.mail_messages
          SET headers_enc = ${row.headers_enc}, message_key = ${row.message_key},
              attachment_count = ${row.attachment_count}, search_tokens = ${row.search_tokens}::bigint[]
          WHERE instance_id = ${instance.id} AND folder_path = ${row.folder_path} AND uid = ${row.uid}`
      }
    })
  }
  for (const [path, uids] of unopenable) {
    await sql`
      DELETE FROM app.mail_messages
      WHERE instance_id = ${instance.id} AND folder_path = ${path} AND uid = ANY(${uids}::bigint[])`
    await sql`
      UPDATE app.mail_folders
      SET last_uid = 0, oldest_uid = NULL, highest_modseq = NULL, backfill_complete = false, backfill_stopped = NULL
      WHERE instance_id = ${instance.id} AND path = ${path}`
  }
  const dropped = [...unopenable.values()].reduce((n, uids) => n + uids.length, 0)
  if (dropped) {
    console.warn(`[imap-sync] connection ${instance.id}: ${dropped} row(s) sealed with a key that isn't configured; fetching their headers again`)
  }
  if (stale.length < RESEAL_BATCH && !dropped) {
    console.info(`[imap-sync] connection ${instance.id}: every row is sealed with the current key${resealed.length ? ` (re-sealed ${resealed.length} this run)` : ''}`)
  }
  return false
}

/**
 * The same for stored email text: opened and sealed again with its tokens
 * (made from the subject too, so the headers are opened alongside). Text that
 * won't open has its row deleted, which makes the message pending again: the
 * text phase downloads it anew.
 */
async function resealBodies(instance: AppInstance, keys: AccountKeys): Promise<boolean> {
  const sql = await appDb()
  const current = keys.current.id
  const stale = await sql<Array<{ folder_path: string, uid: string, body_enc: Buffer, headers_enc: Buffer }>>`
    SELECT b.folder_path, b.uid::text AS uid, b.body_enc, m.headers_enc
    FROM app.mail_bodies b
    JOIN app.mail_messages m ON m.instance_id = b.instance_id AND m.folder_path = b.folder_path AND m.uid = b.uid
    WHERE b.instance_id = ${instance.id} AND b.state = 'stored'
      AND substring(b.body_enc FROM ${KEY_ID_SQL_START}::int FOR ${KEY_ID_BYTES}::int) <> ${current}
    LIMIT ${RESEAL_BATCH}`
  if (!stale.length) return true

  const resealed: Array<{ folder_path: string, uid: string } & SealedBodyColumns> = []
  const unopenable: Array<{ folder_path: string, uid: string }> = []
  for (const row of stale) {
    let body: MailBody
    let subject: string
    try {
      body = openMailBody(keys, row.body_enc)
      subject = openMailHeaders(keys, row.headers_enc).subject
    }
    catch {
      unopenable.push(row)
      continue
    }
    resealed.push({ folder_path: row.folder_path, uid: row.uid, ...sealMailBody(keys, subject, body) })
  }

  await sql.begin(async (tx) => {
    for (const row of resealed) {
      await tx`
        UPDATE app.mail_bodies
        SET body_enc = ${row.body_enc}, body_tokens = ${row.body_tokens}::bigint[], body_bytes = ${row.body_bytes}
        WHERE instance_id = ${instance.id} AND folder_path = ${row.folder_path} AND uid = ${row.uid} AND state = 'stored'`
    }
    for (const row of unopenable) {
      await tx`
        DELETE FROM app.mail_bodies
        WHERE instance_id = ${instance.id} AND folder_path = ${row.folder_path} AND uid = ${row.uid}`
    }
  })
  if (unopenable.length) {
    console.warn(`[imap-sync] connection ${instance.id}: ${unopenable.length} stored email text(s) sealed with a key that isn't configured; fetching them again`)
  }
  if (stale.length < RESEAL_BATCH && !unopenable.length) {
    console.info(`[imap-sync] connection ${instance.id}: all stored email text is sealed with the current key (re-sealed ${resealed.length} this run)`)
  }
  return false
}

/** Answers the error code of the first folder that failed, or nothing when none did. */
async function syncFolders(
  instance: AppInstance,
  client: ImapFlow,
  lease: Lease,
  deadline: number,
  probeBodySearch: boolean,
): Promise<string | undefined> {
  const sql = await appDb()
  const listed = uniqueFolders(await client.list())

  const folders = listed.map(folder => ({
    path: folder.path,
    name: folder.name,
    delimiter: folder.delimiter || undefined,
    special_use: folder.specialUse,
    synced: isSyncable(folder),
  }))

  if (folders.length) {
    await sql`
      INSERT INTO app.mail_folders ${sql(folders.map(f => ({ instance_id: instance.id, ...f })))}
      ON CONFLICT (instance_id, path) DO UPDATE
      SET name = EXCLUDED.name, delimiter = EXCLUDED.delimiter,
          special_use = EXCLUDED.special_use, synced = EXCLUDED.synced`
  }
  // A folder the server no longer lists takes its rows with it (cascade).
  await sql`
    DELETE FROM app.mail_folders
    WHERE instance_id = ${instance.id} AND NOT (path = ANY(${folders.map(f => f.path)}::text[]))`
  // A folder that stopped being synced (newly marked Junk) keeps no rows.
  await sql`
    DELETE FROM app.mail_messages m USING app.mail_folders f
    WHERE f.instance_id = ${instance.id} AND m.instance_id = f.instance_id
      AND m.folder_path = f.path AND NOT f.synced`

  // INBOX first, then Sent, then the rest: when the budget runs out, the
  // folders people ask about are the ones that are current.
  const order = (f: { path: string, special_use?: string }) =>
    f.path.toUpperCase() === 'INBOX' ? 0 : f.special_use === '\\Sent' ? 1 : 2
  const toSync = folders.filter(f => f.synced).sort((a, b) => order(a) - order(b) || a.path.localeCompare(b.path))

  let failed: string | undefined
  for (const folder of toSync) {
    if (Date.now() > deadline) break
    try {
      await syncFolder(instance, client, folder.path, lease, deadline)
    }
    catch (cause) {
      // One unreadable folder must not stop the rest. A connection-level
      // failure will fail the next folder too and end the run there.
      if (!client.usable) throw cause
      const code = describeImapError(cause).code
      console.error(`[imap-sync] connection ${instance.id}: a folder failed (${code})`, cause)
      failed ??= code
    }
    // Straight after INBOX, which syncs first: on a new connection that is
    // the first run, a minute after connecting, and the probe has rows to use.
    if (folder.path.toUpperCase() === 'INBOX') await checkBodySearch(instance, client, probeBodySearch)
  }
  return failed
}

/**
 * Messages whose text is fetched per batch, and at most per run. A batch is a
 * few FETCH commands (`downloadTextParts`), not one per message, so a run gets
 * through the per-run cap in well under its budget on most servers.
 */
const BODY_BATCH = 50
const BODY_RUN_MAX = 1000
/**
 * Run time the header sync leaves for storing text, when the owner turned it
 * on: without it a long header backfill would take every run's whole budget,
 * and no text would be stored until it finished.
 */
const BODY_RESERVE_MS = 60_000
/** What one message's text part may download, before HTML conversion and clipping. */
const BODY_DOWNLOAD_MAX = 512 * 1024

interface BodyCandidate {
  folder_path: string
  uidvalidity: string
  uid: string
  text_part?: string
  html_part?: string
  received_at: string
  headers_enc: Buffer
  /** `sameMessageSql`: equal for copies of one message, unique otherwise. */
  same_message: string
}

interface BodyRowInsert {
  instance_id: string
  folder_path: string
  uid: string
  state: 'stored' | 'empty' | 'failed'
  body_enc: Buffer | null
  body_tokens: string[]
  body_bytes: number
  received_at: string
}

/**
 * Store the text of synced messages, newest first, for a connection whose
 * owner turned email text storage on (#331, imap-body-store.ts has the rules).
 *
 * On the sync's own logged-in client, after the headers: text parts are
 * fetched with BODY.PEEK a batch at a time (`downloadTextParts`; one message
 * at a time through `downloadTextPart`, as `read-email` does, only for what a
 * batch did not hand over), HTML converted, clipped, sealed and indexed
 * before anything is written. A message
 * filed in several folders is fetched once (`sameMessageSql`), its INBOX copy
 * first. Each looked-at message gets a row — `empty` and `failed` too — so
 * nothing is fetched every run. Over the organization's limit, the oldest
 * stored text is dropped (`evictBodies`).
 *
 * Never fails the run, and never logs a word of what it stored: counts, codes
 * and error classes only.
 */
async function storeBodies(instance: AppInstance, client: ImapFlow, keys: AccountKeys, deadline: number): Promise<void> {
  const counts = { stored: 0, empty: 0, failed: 0 }
  /** Folders that would not open this run: their messages wait for the next. */
  const skip = new Set<string>()
  let attempted = 0
  try {
    while (attempted < BODY_RUN_MAX && Date.now() < deadline && client.usable) {
      let usage = await orgBodyUsage(instance.org)
      if (usage.limit !== undefined && usage.used > usage.limit) {
        await evictBodies(instance.org, usage.limit)
        usage = await orgBodyUsage(instance.org)
      }
      const plan = bodyStoreHorizon(usage)
      if (!plan.store) break
      const candidates = await pendingBodies(instance, plan.horizon, [...skip], Math.min(BODY_BATCH, BODY_RUN_MAX - attempted))
      if (!candidates.length) break
      attempted += candidates.length
      const rows = await fetchBodies(instance, client, keys, candidates, skip, deadline)
      for (const row of rows) counts[row.state]++
      await insertBodies(instance, rows)
      // The scan behind an eviction is skipped while the batch still fits. Another
      // mailbox filling the same store meanwhile is caught by the next read of `usage`.
      const added = rows.reduce((sum, row) => sum + row.body_bytes, 0)
      if (usage.limit !== undefined && usage.used + added > usage.limit) await evictBodies(instance.org, usage.limit)
    }
  }
  catch (cause) {
    // Code and error class only: an IMAP error carries the server's reply.
    const kind = cause instanceof Error ? cause.name : typeof cause
    console.error(`[imap-sync] connection ${instance.id}: storing email text stopped (${describeImapError(cause).code}, ${kind})`)
  }
  if (counts.stored || counts.empty || counts.failed) {
    console.info(`[imap-sync] connection ${instance.id}: email text stored for ${counts.stored} message(s)`
      + `, ${counts.empty} without text, ${counts.failed} not handed over`)
  }
}

/**
 * Messages whose text has not been looked at — or was dropped for room —
 * newest first, INBOX first among equals, one copy per message: a message
 * with any copy already looked at is skipped. Copies are one message only when
 * `sameMessageSql` says so (Message-ID, arrival time and size), never by
 * Message-ID alone, which the sender writes: a forged duplicate must not keep
 * a real message's text from being stored, nor borrow it. `horizon` (a full
 * store) keeps to mail newer than the oldest text kept.
 */
async function pendingBodies(instance: AppInstance, horizon: string | undefined, skip: string[], limit: number): Promise<BodyCandidate[]> {
  const sql = await appDb()
  const rows = await sql<BodyCandidate[]>`
    SELECT m.folder_path, m.uidvalidity::text AS uidvalidity, m.uid::text AS uid, m.text_part, m.html_part,
           m.received_at, m.headers_enc, ${sameMessageSql(sql, 'm')} AS same_message
    FROM app.mail_messages m
    LEFT JOIN app.mail_bodies b ON b.instance_id = m.instance_id AND b.folder_path = m.folder_path AND b.uid = m.uid
    WHERE m.instance_id = ${instance.id}
      AND (b.uid IS NULL OR b.state = 'evicted')
      AND (m.message_key IS NULL OR m.size IS NULL OR NOT EXISTS (
        SELECT 1 FROM app.mail_messages o
        JOIN app.mail_bodies ob ON ob.instance_id = o.instance_id AND ob.folder_path = o.folder_path AND ob.uid = o.uid
        WHERE o.instance_id = m.instance_id AND o.message_key = m.message_key
          AND o.received_at = m.received_at AND o.size = m.size AND ob.state <> 'evicted'))
      ${horizon ? sql`AND m.received_at > ${horizon}` : sql``}
      ${skip.length ? sql`AND NOT (m.folder_path = ANY(${skip}::text[]))` : sql``}
    ORDER BY m.received_at DESC, (m.folder_path = 'INBOX') DESC, m.folder_path, m.uid DESC
    LIMIT ${limit}`
  // Two copies of one message in the same batch: the first (INBOX first) speaks.
  const seen = new Set<string>()
  return rows.filter((row) => {
    if (seen.has(row.same_message)) return false
    seen.add(row.same_message)
    return true
  })
}

/** Download, convert, clip and seal each candidate's text, folder by folder. */
async function fetchBodies(
  instance: AppInstance,
  client: ImapFlow,
  keys: AccountKeys,
  candidates: BodyCandidate[],
  skip: Set<string>,
  deadline: number,
): Promise<BodyRowInsert[]> {
  const rows: BodyRowInsert[] = []
  const row = (candidate: BodyCandidate, state: BodyRowInsert['state'], sealed?: SealedBodyColumns): BodyRowInsert => ({
    instance_id: instance.id,
    folder_path: candidate.folder_path,
    uid: candidate.uid,
    state,
    body_enc: sealed?.body_enc ?? null,
    body_tokens: sealed?.body_tokens ?? [],
    body_bytes: sealed?.body_bytes ?? 0,
    received_at: candidate.received_at,
  })

  const byFolder = new Map<string, BodyCandidate[]>()
  for (const candidate of candidates) {
    if (!candidate.text_part && !candidate.html_part) {
      rows.push(row(candidate, 'empty'))
      continue
    }
    byFolder.set(candidate.folder_path, [...(byFolder.get(candidate.folder_path) ?? []), candidate])
  }

  for (const [path, inFolder] of byFolder) {
    if (Date.now() > deadline || !client.usable) break
    let lock
    try {
      lock = await client.getMailboxLock(path, { readOnly: true, acquireTimeout: 30_000 })
    }
    catch (cause) {
      if (!client.usable) throw cause
      skip.add(path)
      continue
    }
    try {
      // Renumbered since the header sync: its UIDs may name other messages.
      // The next header sync resets the folder, and its rows with it.
      const uidvalidity = uidValidityOf(client.mailbox)
      if (inFolder.some(candidate => candidate.uidvalidity !== uidvalidity)) {
        skip.add(path)
        continue
      }
      const requests = inFolder.map(candidate => ({
        uid: Number(candidate.uid),
        part: (candidate.text_part ?? candidate.html_part)!,
        source: candidate.text_part ? 'text' as const : 'html' as const,
      }))
      let batch = new Map<number, { text: string }>()
      try {
        batch = await downloadTextParts(client, requests, BODY_DOWNLOAD_MAX)
      }
      catch (cause) {
        // The server refused the batch (one bad message can fail a whole
        // FETCH): each is asked alone below. A dropped connection ends the phase.
        if (!client.usable) throw cause
      }
      for (const [index, candidate] of inFolder.entries()) {
        if (Date.now() > deadline) break
        const request = requests[index]!
        const downloaded = batch.get(request.uid)
          ?? await downloadTextPart(client, candidate.uid, request.part, request.source, BODY_DOWNLOAD_MAX).catch((cause: unknown) => {
            // The server refused this one message; a dropped connection ends the phase.
            if (!client.usable) throw cause
            return undefined
          })
        if (!downloaded) {
          rows.push(row(candidate, 'failed'))
          continue
        }
        const clipped = clipBodyText(downloaded.text)
        if (!clipped.text) {
          rows.push(row(candidate, 'empty'))
          continue
        }
        let subject: string
        try {
          subject = openMailHeaders(keys, candidate.headers_enc).subject
        }
        catch {
          // Headers sealed with a removed key: repairSealedRows refetches the
          // row, and the text is stored after it.
          continue
        }
        rows.push(row(candidate, 'stored', sealMailBody(keys, subject, clipped)))
      }
    }
    finally {
      lock.release()
    }
  }
  return rows
}

/**
 * Write looked-at messages, only while storage is still on: the switch is
 * read under a share lock on the sync state row, which turning it off updates
 * before deleting the text — so a batch written as it is turned off is
 * deleted with the rest, never left behind.
 */
async function insertBodies(instance: AppInstance, rows: BodyRowInsert[]): Promise<void> {
  if (!rows.length) return
  const sql = await appDb()
  await sql.begin(async (tx) => {
    const [state] = await tx<Array<{ store_bodies: boolean }>>`
      SELECT store_bodies FROM app.mail_sync_state WHERE instance_id = ${instance.id} FOR SHARE`
    if (!state?.store_bodies) return
    await tx`
      INSERT INTO app.mail_bodies ${tx(rows)}
      ON CONFLICT (instance_id, folder_path, uid) DO UPDATE
      SET state = EXCLUDED.state, body_enc = EXCLUDED.body_enc, body_tokens = EXCLUDED.body_tokens,
          body_bytes = EXCLUDED.body_bytes, received_at = EXCLUDED.received_at, stored_at = now()
      WHERE app.mail_bodies.state = 'evicted'`
  })
}

/**
 * Drop the oldest stored text across the organization until the rest fits
 * `limit`: a running total, newest first, and every row past the limit keeps
 * its place (`evicted`) but none of its content.
 */
async function evictBodies(org: string, limit: number): Promise<void> {
  const sql = await appDb()
  const result = await sql`
    UPDATE app.mail_bodies b
    SET state = 'evicted', body_enc = NULL, body_tokens = '{}', body_bytes = 0
    FROM (
      SELECT r.instance_id, r.folder_path, r.uid,
             sum(r.body_bytes) OVER (ORDER BY r.received_at DESC, r.instance_id, r.folder_path, r.uid DESC
                                     ROWS UNBOUNDED PRECEDING) AS running
      FROM app.mail_bodies r JOIN app.instances i ON i.id = r.instance_id
      WHERE i.org = ${org} AND r.state = 'stored'
    ) ranked
    WHERE b.instance_id = ranked.instance_id AND b.folder_path = ranked.folder_path AND b.uid = ranked.uid
      AND ranked.running > ${limit}`
  if (result.count) console.info(`[imap-sync] organization ${org}: dropped the stored text of ${result.count} older email(s) to stay under its limit`)
}

/**
 * One entry per path. Some servers (Lark Mail) list the same folder more than
 * once, and a batch upsert naming one key twice fails outright with 21000
 * (`ON CONFLICT DO UPDATE command cannot affect row a second time`) — the
 * whole sync, not one folder. Where copies disagree, a selectable one wins over
 * a `\Noselect` one, then one carrying a special-use flag.
 */
function uniqueFolders(listed: ListResponse[]): ListResponse[] {
  const rank = (f: ListResponse) =>
    (f.flags.has('\\Noselect') || f.flags.has('\\NonExistent') ? 0 : 2) + (f.specialUse ? 1 : 0)
  const byPath = new Map<string, ListResponse>()
  for (const folder of listed) {
    const seen = byPath.get(folder.path)
    if (!seen || rank(folder) > rank(seen)) byPath.set(folder.path, folder)
  }
  if (byPath.size < listed.length) {
    console.warn(`[imap-sync] the mail server listed ${listed.length - byPath.size} folder(s) more than once; kept one of each`)
  }
  return [...byPath.values()]
}

function isSyncable(folder: ListResponse): boolean {
  if (folder.flags.has('\\Noselect') || folder.flags.has('\\NonExistent')) return false
  return !(folder.specialUse && SKIPPED_SPECIAL_USE.has(folder.specialUse))
}

/** What a run learned about a folder's history; absent fields are left as they were. */
interface BackfillOutcome {
  complete?: boolean
  stopped?: 'days' | 'count' | null
}

interface FolderStateRow {
  uidvalidity?: string
  last_uid: string
  oldest_uid?: string
  highest_modseq?: string
}

async function syncFolder(instance: AppInstance, client: ImapFlow, path: string, lease: Lease, deadline: number): Promise<void> {
  const sql = await appDb()
  const limits = mailSyncLimits()
  const cutoff = new Date(Date.now() - limits.days * 86_400_000)

  const lock = await client.getMailboxLock(path, { readOnly: true, acquireTimeout: 30_000 })
  try {
    const mailbox = client.mailbox
    if (!mailbox) return
    const uidvalidity = uidValidityOf(mailbox)
    if (uidvalidity === undefined) {
      // No UIDVALIDITY (#432): the server keeps no persistent UIDs here, so
      // nothing read from this folder could be verified later. Recorded and
      // left alone; the run goes on and stored rows stay. Logged once, when
      // the folder turns unsyncable, not every run.
      const marked = await sql`
        UPDATE app.mail_folders SET unsyncable = 'no_uidvalidity'
        WHERE instance_id = ${instance.id} AND path = ${path} AND unsyncable IS DISTINCT FROM 'no_uidvalidity'
        RETURNING 1`
      if (marked.length) {
        console.warn(`[imap-sync] connection ${instance.id}: the server reports no UIDVALIDITY for a folder; not syncing it`)
      }
      return
    }

    const [stored] = await sql<FolderStateRow[]>`
      SELECT uidvalidity::text AS uidvalidity, last_uid::text AS last_uid, oldest_uid::text AS oldest_uid,
             highest_modseq::text AS highest_modseq
      FROM app.mail_folders WHERE instance_id = ${instance.id} AND path = ${path}`
    let state: FolderStateRow = stored ?? { last_uid: '0' }

    if (state.uidvalidity !== undefined && state.uidvalidity !== uidvalidity) {
      console.warn(`[imap-sync] connection ${instance.id}: a folder was renumbered (UIDVALIDITY changed); resyncing it`)
      await sql`DELETE FROM app.mail_messages WHERE instance_id = ${instance.id} AND folder_path = ${path}`
      state = { last_uid: '0' }
      await sql`
        UPDATE app.mail_folders
        SET last_uid = 0, oldest_uid = NULL, highest_modseq = NULL, backfill_complete = false, backfill_stopped = NULL
        WHERE instance_id = ${instance.id} AND path = ${path}`
    }

    const save = (values: Record<string, unknown>) => sql`
      UPDATE app.mail_folders SET ${sql(values)}
      WHERE instance_id = ${instance.id} AND path = ${path}`

    let lastUid = Number(state.last_uid)
    let oldestUid = state.oldest_uid === undefined ? undefined : Number(state.oldest_uid)

    // ── first sight of this folder: the newest chunk inside the age limit ──
    const topUid = Number(mailbox.uidNext) - 1
    if (oldestUid === undefined) {
      const recent = await uidSearchWindowed(client, mailbox.exists, { since: cutoff }, 1, topUid, { descending: true, enough: BACKFILL_CHUNK })
      const newest = recent.sort((a, b) => b - a).slice(0, BACKFILL_CHUNK)
      await storeMessages(instance, client, path, uidvalidity, newest)
      lastUid = Math.max(newest[0] ?? 0, topUid, 0)
      oldestUid = newest.length ? newest[newest.length - 1]! : lastUid + 1
      await save({ uidvalidity, last_uid: lastUid, oldest_uid: oldestUid })
    }
    // ── new mail since the last run ──
    else if (topUid > lastUid) {
      const fresh = (await uidSearchWindowed(client, mailbox.exists, {}, lastUid + 1, topUid, { enough: NEW_CHUNK }))
        .filter(uid => uid > lastUid)
        .sort((a, b) => a - b)
        .slice(0, NEW_CHUNK)
      await storeMessages(instance, client, path, uidvalidity, fresh)
      if (fresh.length) lastUid = fresh[fresh.length - 1]!
      // Nothing above lastUid any more (they were expunged before we saw them).
      if (fresh.length < NEW_CHUNK) lastUid = Math.max(lastUid, topUid)
      await save({ uidvalidity, last_uid: lastUid })
    }

    // ── flag changes ──
    await refreshFlags(instance, client, path, state.highest_modseq, lastUid)

    // ── expunged messages ──
    const [counted] = await sql<Array<{ count: string }>>`
      SELECT count(*) FROM app.mail_messages WHERE instance_id = ${instance.id} AND folder_path = ${path}`
    let storedCount = Number(counted?.count ?? 0)
    if (lease.runs % EXPUNGE_EVERY === 0 || storedCount > mailbox.exists) {
      storedCount -= await deleteExpunged(instance, client, path, mailbox.exists)
    }

    // ── backfill, newest first, inside the limits ──
    //
    // Whether the folder is complete is decided by **date, never by UID
    // position**. UIDs follow arrival order, and arrival is not sending: mail
    // imported or migrated into a folder lands old messages at its highest
    // UIDs. Reaching UID 1 therefore does not mean nothing older was skipped,
    // and a folder that said "complete" over a year of skipped mail would tell
    // the model there is no older mail when there is.
    const finished = async (): Promise<BackfillOutcome> =>
      (await uidSearchWindowed(client, mailbox.exists, { before: cutoff }, 1, topUid, { enough: 1 })).length
        ? { complete: false, stopped: 'days' }
        : { complete: true, stopped: null }

    let backfill: BackfillOutcome = {}
    if (oldestUid > 1 && Date.now() < deadline) {
      const older = (await uidSearchWindowed(client, mailbox.exists, { since: cutoff }, 1, oldestUid - 1, { descending: true, enough: BACKFILL_CHUNK }))
        .sort((a, b) => b - a)
      if (older.length && storedCount >= limits.max) {
        backfill = { complete: false, stopped: 'count' }
      }
      else if (older.length) {
        const chunk = older.slice(0, Math.min(BACKFILL_CHUNK, limits.max - storedCount))
        await storeMessages(instance, client, path, uidvalidity, chunk)
        oldestUid = chunk[chunk.length - 1]!
        await save({ oldest_uid: oldestUid })
      }
      else {
        backfill = await finished()
      }
    }
    else if (oldestUid <= 1) {
      backfill = await finished()
    }

    await save({
      server_messages: mailbox.exists,
      highest_modseq: mailbox.highestModseq === undefined ? null : String(mailbox.highestModseq),
      last_synced_at: new Date(),
      unsyncable: null,
      ...(backfill.complete !== undefined && { backfill_complete: backfill.complete }),
      ...(backfill.stopped !== undefined && { backfill_stopped: backfill.stopped }),
    })
  }
  finally {
    lock.release()
  }
}

/** UIDs per SEARCH: at most 50,000 numbers of up to 11 bytes, about half the client's 1 MiB line cap. */
const SEARCH_UID_WINDOW = 50_000

/**
 * The first `enough` or so UIDs matching `query` in `from`..`to`, asked in UID
 * windows so no single answer can outgrow the line cap openImap sets. A server
 * answers SEARCH on one line, and an unbounded `ALL` or `BEFORE` on a large
 * folder would fail the connection (LineTooLarge) and stop the folder's sync.
 * Walks the windows upward, or downward with `descending`. A missing UIDNEXT
 * falls back to one open-ended search.
 *
 * `enough` is required: `exists` and `to` are the server's claims, so it is
 * the only bound on what the windows add up to (GHSA-45v7-j48h-hc52). Work
 * over a whole folder goes window by window instead, as `deleteExpunged` does.
 *
 * A folder holding no more than one window's worth of messages (`exists`, from
 * the SELECT) is searched in one round trip whatever its UID range: an answer
 * cannot list more UIDs than the folder holds, and UID ranges are sparse — a
 * long-lived folder's UIDNEXT runs into the millions, which would otherwise be
 * dozens of searches per run for a few thousand messages. A server answering
 * with more than it holds meets the cap in `boundedUidSearch`.
 */
async function uidSearchWindowed(
  client: ImapFlow,
  exists: number,
  query: SearchObject,
  from: number,
  to: number,
  options: { descending?: boolean, enough: number },
): Promise<number[]> {
  if (!Number.isFinite(to)) return boundedUidSearch(client, { ...query, uid: `${from}:*` })
  const found: number[] = []
  if (to < from) return found
  if (exists <= SEARCH_UID_WINDOW) return boundedUidSearch(client, query, { low: from, high: to })
  const windows = Math.ceil((to - from + 1) / SEARCH_UID_WINDOW)
  for (let i = 0; i < windows; i++) {
    const low = from + (options.descending ? windows - 1 - i : i) * SEARCH_UID_WINDOW
    const high = Math.min(to, low + SEARCH_UID_WINDOW - 1)
    for (const uid of await boundedUidSearch(client, query, { low, high })) found.push(uid)
    if (found.length >= options.enough) break
  }
  return found
}

/**
 * Delete the rows whose message the server no longer has; answers how many.
 *
 * One window at a time, each deleted before the next is asked for, so memory
 * holds one window's UIDs however large the folder is or claims to be. Windows
 * come from the rows stored here, not from UIDNEXT: one with no rows has
 * nothing to delete. A run cut off partway has deleted only what the server
 * had already answered for.
 */
async function deleteExpunged(instance: AppInstance, client: ImapFlow, path: string, exists: number): Promise<number> {
  const sql = await appDb()
  // A folder that fits one answer is one window, as in `uidSearchWindowed`.
  const windows = exists <= SEARCH_UID_WINDOW
    ? await sql<Array<{ low?: string, high?: string }>>`
        SELECT min(uid)::text AS low, max(uid)::text AS high
        FROM app.mail_messages WHERE instance_id = ${instance.id} AND folder_path = ${path}`
    : await sql<Array<{ low?: string, high?: string }>>`
        SELECT min(uid)::text AS low, max(uid)::text AS high
        FROM app.mail_messages WHERE instance_id = ${instance.id} AND folder_path = ${path}
        GROUP BY uid / ${SEARCH_UID_WINDOW}::bigint ORDER BY min(uid)`

  let deleted = 0
  for (const window of windows) {
    // No rows at all: `min` over nothing.
    if (window.low === undefined || window.high === undefined) continue
    const present = await boundedUidSearch(client, {}, { low: Number(window.low), high: Number(window.high) })
    const result = await sql`
      DELETE FROM app.mail_messages
      WHERE instance_id = ${instance.id} AND folder_path = ${path}
        AND uid BETWEEN ${window.low}::bigint AND ${window.high}::bigint
        AND NOT (uid = ANY(${present}::bigint[]))`
    deleted += result.count
  }
  return deleted
}

/**
 * Re-read flags. With CONDSTORE the server says what changed since the last
 * run; without it, the newest messages are re-read, which is where a person's
 * reading and flagging happens. Older flags may then lag — read state on a
 * year-old message is rarely the question.
 *
 * Written as they arrive, never collected whole: how many rows answer a FETCH
 * is the server's choice, whatever was asked for (GHSA-45v7-j48h-hc52).
 * imapflow reads no further while a row is being handled, so a slow write
 * holds the server back rather than piling rows up.
 */
async function refreshFlags(
  instance: AppInstance,
  client: ImapFlow,
  path: string,
  highestModseq: string | undefined,
  lastUid: number,
): Promise<void> {
  if (lastUid < 1) return
  const sql = await appDb()

  let messages: ReturnType<ImapFlow['fetch']>
  if (client.enabled.has('CONDSTORE') && highestModseq) {
    messages = client.fetch(`1:${lastUid}`, { uid: true, flags: true }, { uid: true, changedSince: BigInt(highestModseq) })
  }
  else {
    const rows = await sql<Array<{ uid: string }>>`
      SELECT uid::text AS uid FROM app.mail_messages
      WHERE instance_id = ${instance.id} AND folder_path = ${path}
      ORDER BY uid DESC LIMIT ${FLAG_REFRESH}`
    if (!rows.length) return
    messages = client.fetch(rows.map(r => Number(r.uid)), { uid: true, flags: true }, { uid: true })
  }

  let batch: FlagUpdate[] = []
  let size = 0
  for await (const message of messages) {
    // IMAP flags are atoms — no spaces — so a space-joined string round-trips.
    const flags = flagList(message.flags).join(' ')
    batch.push({ uid: message.uid, flags })
    size += flags.length
    if (batch.length >= FLAG_BATCH || size >= FLAG_BATCH_CHARS) {
      await storeFlags(instance, path, batch)
      batch = []
      size = 0
    }
  }
  await storeFlags(instance, path, batch)
}

interface FlagUpdate {
  uid: number
  /** Space-joined. */
  flags: string
}

async function storeFlags(instance: AppInstance, path: string, updates: FlagUpdate[]): Promise<void> {
  if (!updates.length) return
  const sql = await appDb()
  // Unchanged rows are skipped: Postgres writes a new row version even when the
  // value is equal, and without CONDSTORE nearly every row here is unchanged —
  // 500 rewrites per folder every run (#201). The comparison is order-sensitive,
  // which is why `flagList` sorts.
  await sql`
    UPDATE app.mail_messages m SET flags = string_to_array(v.flags, ' ')
    FROM unnest(${updates.map(u => u.uid)}::bigint[], ${updates.map(u => u.flags)}::text[]) AS v(uid, flags)
    WHERE m.instance_id = ${instance.id} AND m.folder_path = ${path} AND m.uid = v.uid
      AND m.flags IS DISTINCT FROM string_to_array(v.flags, ' ')`
}

/**
 * A message's flags in a fixed order. imapflow hands them over as a Set in the
 * server's order, which a server may vary between fetches; stored unsorted, the
 * unchanged-flags check in `refreshFlags` would read a reshuffle as a change.
 */
function flagList(flags: Set<string> | undefined): string[] {
  return [...(flags ?? [])].sort()
}

/** Fetch headers for `uids` in batches and upsert them. Bodies are not fetched. */
async function storeMessages(
  instance: AppInstance,
  client: ImapFlow,
  path: string,
  uidvalidity: string,
  uids: number[],
): Promise<void> {
  if (!uids.length) return
  const keys = contentKeysFor(instance.id)

  for (let i = 0; i < uids.length; i += 100) {
    const batch = uids.slice(i, i + 100)
    // Keyed by UID: a server answering one UID twice would otherwise fail the
    // batch with 21000, as a duplicated folder does above; the later answer wins.
    // Only UIDs asked for, so it holds a batch at most whatever the server sends.
    const asked = new Set(batch)
    const byUid = new Map<number, MailRowInsert>()
    for await (const message of client.fetch(batch, {
      uid: true,
      envelope: true,
      flags: true,
      bodyStructure: true,
      internalDate: true,
      size: true,
      headers: ['references'],
    }, { uid: true })) {
      if (!asked.has(message.uid)) continue
      const row = toRow(keys, path, uidvalidity, message)
      byUid.set(row.uid, row)
    }
    if (!byUid.size) continue
    const rows = [...byUid.values()]

    try {
      await upsertMessages(rows)
    }
    catch (cause) {
      if (!isDataError(cause)) throw cause
      // One row the database refuses must not fail the other 99, and must not
      // hold the folder's cursor behind it: the next run would select the
      // same UIDs and fail on the same row, so no later mail in the folder
      // would ever be stored (GHSA-89q9-r9vm-6vp2). Each row on its own, then
      // a refused one again with every sender-chosen field dropped.
      let degraded = 0
      for (const row of rows) {
        try {
          await upsertMessages([row])
        }
        catch (rowCause) {
          if (!isDataError(rowCause)) throw rowCause
          await upsertMessages([degradedRow(keys, row)])
          degraded++
        }
      }
      if (degraded) {
        console.error(`[imap-sync] connection ${instance.id}: stored ${degraded} message(s) without their headers, which the database refused`, cause)
      }
    }
  }
}

async function upsertMessages(rows: MailRowInsert[]): Promise<void> {
  const sql = await appDb()
  await sql`
    INSERT INTO app.mail_messages ${sql(rows)}
    ON CONFLICT (instance_id, folder_path, uid) DO UPDATE
    SET uidvalidity = EXCLUDED.uidvalidity, headers_enc = EXCLUDED.headers_enc,
        message_key = EXCLUDED.message_key, attachment_count = EXCLUDED.attachment_count,
        search_tokens = EXCLUDED.search_tokens,
        sent_at = EXCLUDED.sent_at, received_at = EXCLUDED.received_at, flags = EXCLUDED.flags,
        size = EXCLUDED.size, text_part = EXCLUDED.text_part, html_part = EXCLUDED.html_part`
}

/**
 * SQLSTATE class 22 (data exception: bad json, bad encoding, value too long):
 * the row's content, not the database, is at fault, so the row can be retried
 * alone. Anything else — the database gone, a constraint — fails the batch.
 */
function isDataError(cause: unknown): boolean {
  const code = (cause as { code?: unknown })?.code
  return typeof code === 'string' && code.startsWith('22')
}

/** Headers with nothing in them, for a row the database refused with its own. */
const NO_HEADERS: MailHeaders = { refs: [], subject: '', from: [], to: [], cc: [], attachments: [] }

/**
 * A message kept with only what the server, not the sender, decided: its UID,
 * dates, flags, size and body part numbers. Listed with no subject or sender
 * rather than left out, and its body still readable through `read-email`.
 */
function degradedRow(keys: AccountKeys, row: MailRowInsert): MailRowInsert {
  return {
    ...row,
    ...sealMailHeaders(keys, NO_HEADERS),
    flags: row.flags.filter(flag => /^[\x21-\x7e]+$/.test(flag)),
  }
}

type MailRowInsert = SealedHeaderColumns & {
  instance_id: string
  folder_path: string
  uidvalidity: string
  uid: number
  sent_at?: Date
  received_at: Date
  flags: string[]
  size?: number
  text_part?: string
  html_part?: string
}

/**
 * One message's row. Everything the sender wrote — subject, addresses,
 * Message-ID and References, attachment names — is sealed into
 * `headers_enc` here, before anything is written; only the server's
 * bookkeeping goes in plain columns.
 */
function toRow(keys: AccountKeys, path: string, uidvalidity: string, message: FetchMessageObject): MailRowInsert {
  const envelope = message.envelope ?? {}
  const parts = messagePartsOf(message.bodyStructure)
  const received = validDate(message.internalDate) ?? validDate(envelope.date) ?? new Date()

  return {
    instance_id: keys.accountId,
    folder_path: path,
    uidvalidity,
    uid: message.uid,
    ...sealMailHeaders(keys, {
      messageId: cleanText(envelope.messageId, 998),
      inReplyTo: cleanText(envelope.inReplyTo, 998),
      refs: parseReferences(message.headers),
      subject: cleanText(envelope.subject, 2000) ?? '',
      from: addresses(envelope.from),
      to: addresses(envelope.to),
      cc: addresses(envelope.cc),
      attachments: parts.attachments,
    }),
    sent_at: validDate(envelope.date),
    received_at: received,
    flags: flagList(message.flags),
    size: message.size,
    text_part: parts.textPart,
    html_part: parts.htmlPart,
  }
}

/** At most 50 addresses per header: a mass mailing's To line is not worth a megabyte. */
function addresses(list: MessageAddressObject[] | undefined) {
  return (list ?? []).slice(0, 50).flatMap((entry) => {
    const name = cleanText(entry.name, 200)
    const address = cleanText(entry.address, 320)
    return name || address ? [{ ...(name && { name }), ...(address && { address }) }] : []
  })
}

function validDate(value: Date | string | undefined): Date | undefined {
  if (!value) return undefined
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? undefined : date
}

/** `References:` as a list of message ids, capped — threads can carry hundreds. */
function parseReferences(headers: Buffer | undefined): string[] {
  if (!headers) return []
  const ids = headers.toString('utf8').replace(/\0/g, '').match(/<[^<>\s]+>/g) ?? []
  return ids.slice(-50)
}
