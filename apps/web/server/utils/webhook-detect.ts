import type { AppInstance } from './app-db'
import type { InboundMessageRef } from './evolution-db'
import { assertNever } from '#shared/connection'

/**
 * Noticing new messages for outgoing webhooks (#272).
 *
 * **The message database is the fact, Evolution's event only a hint**, as with
 * disconnect alerts: the event is unsigned and can be lost. Both ways in end in
 * the same read (`scanMessages`), and the unique (webhook, message id) in the
 * queue makes reading a message twice harmless.
 *
 * - `hintNewMessage`: a message arrived. Read from its send time on, at once.
 *   Late messages after a reconnect carry old send times, so this finds them.
 * - `detectNewMessages`, every minute: read on from where the last pass stopped,
 *   overlapping. Once an hour the whole look-back, for a late message whose hint
 *   was lost: rows can only be found by send time, so nothing else would see it.
 *
 * Only messages sent after a webhook's `starts_at` are queued, so a history
 * import sends nothing older than the webhook. Turning a webhook back on, adding
 * chats to it (webhook-settings.ts) and an upgrade (`restartLapsedWebhooks`) all
 * move `starts_at` to now: otherwise the hourly read sends up to three days of
 * what it was not meant to get.
 */

const PAGE = 1000
/** A scan stops starting pages here; a sweep goes on from there next time. */
const SCAN_BUDGET_MS = 30_000
/** Budget plus one statement at the background pool's own timeout. */
const SCAN_DEADLINE_MS = 100_000
/** Less than the task's interval, so each tick finds the last one's claim expired. */
const CLAIM_SECONDS = 50

interface ActiveWebhook {
  id: string
  sources?: string[]
  starts_at: string
}

/** Whether the connection has a webhook that may send. Decides if Evolution is asked for message events. */
export async function hasActiveWebhook(instanceId: string): Promise<boolean> {
  return (await activeWebhooks(instanceId)).length > 0
}

async function activeWebhooks(instanceId: string): Promise<ActiveWebhook[]> {
  const sql = await appDb()
  return await sql<ActiveWebhook[]>`
    SELECT w.id, w.sources, w.starts_at
    FROM app.webhooks w
    JOIN app.instances i ON i.id = w.instance
    JOIN app.organizations o ON o.id = i.org
    WHERE w.instance = ${instanceId} AND w.status = 'active' AND ${webhookWithinPlan(sql)}
  `
}

export interface ScanResult {
  queued: number
  /** Set when the budget ran out: the send time (epoch ms) reached. */
  stoppedAt?: number
}

/** Queue every message sent since `since` (epoch ms) for the webhooks that want it, and start sending. */
export async function scanMessages(instance: AppInstance, since: number): Promise<ScanResult> {
  const kind = instanceKind(instance)
  switch (kind) {
    case 'whatsapp':
      return await scanWhatsapp(instance, since)
    // Nothing detects messages for these yet (#272).
    case 'telegram':
    case 'imap':
    case 'postgres':
      return { queued: 0 }
    default:
      return assertNever(kind)
  }
}

async function scanWhatsapp(instance: AppInstance, since: number): Promise<ScanResult> {
  // No message database to read: nothing to find, and not an error every minute.
  if (!canReadMessages(instance)) return { queued: 0 }
  const webhooks = (await activeWebhooks(instance.id)).map(webhook => ({
    ...webhook,
    // WhatsApp's times are whole seconds: the second it was created in counts.
    startsAt: Math.floor(Date.parse(webhook.starts_at) / 1000),
    chats: webhook.sources && new Set(webhook.sources),
  }))
  if (!webhooks.length) return { queued: 0 }

  const from = Math.max(Math.floor(since / 1000), Math.min(...webhooks.map(webhook => webhook.startsAt)))
  const chats = webhooks.every(webhook => webhook.sources)
    ? [...new Set(webhooks.flatMap(webhook => webhook.sources!))]
    : undefined

  const stopAt = Date.now() + SCAN_BUDGET_MS
  let queued = 0
  let cursor: InboundMessageRef | undefined
  while (true) {
    const page = await listInboundMessageRefs(instance, { since: from, chats, cursor, limit: PAGE })
    for (const webhook of webhooks) {
      const added = await queueWebhookEvents(webhook.id, page
        .filter(ref => ref.ts >= webhook.startsAt && (!webhook.chats || webhook.chats.has(ref.jid)))
        .map(ref => ({
          type: 'message.received' as const,
          // The id alone: one chat can be stored under a LID and a phone number.
          key: ref.id,
          source: ref.jid,
          messageId: ref.id,
          occurredAt: new Date(ref.ts * 1000).toISOString(),
        })))
      if (added) sendSoon(webhook.id)
      queued += added
    }
    cursor = page.at(-1)
    if (!cursor || page.length < PAGE) return { queued }
    if (Date.now() >= stopAt) return { queued, stoppedAt: cursor.ts * 1000 }
  }
}

// ── the sweep ──────────────────────────────────────────────────────────────

/** The scheduled pass over every connection with an active webhook. */
export async function detectNewMessages(): Promise<{ connections: number, queued: number }> {
  const sql = await appDb()
  await restartLapsedWebhooks()
  // A first scan starts where the oldest webhook does, whatever delayed it.
  await sql`
    INSERT INTO app.webhook_scans (instance, scanned_to)
    SELECT instance, min(starts_at) FROM app.webhooks WHERE status = 'active' GROUP BY instance
    ON CONFLICT (instance) DO NOTHING
  `
  const due = await sql<{ instance: string }[]>`
    SELECT s.instance FROM app.webhook_scans s
    WHERE EXISTS (SELECT 1 FROM app.webhooks w WHERE w.instance = s.instance AND w.status = 'active')
    ORDER BY s.claimed_at NULLS FIRST, s.instance
  `
  const totals = { connections: 0, queued: 0 }
  await forEachBounded(due, {
    concurrency: CONNECTION_WORK_CONCURRENCY,
    deadlineMs: SCAN_DEADLINE_MS,
    what: ({ instance }) => `looking for new messages on connection ${instance}`,
    onError: ({ instance }, error) => reportScanFailure(instance, error),
  }, async ({ instance: id }) => {
    const queued = await sweepConnection(id)
    if (queued === undefined) return
    totals.connections++
    totals.queued += queued
  })
  return totals
}

/** One connection's turn; `undefined` when another replica has it. */
async function sweepConnection(instanceId: string): Promise<number | undefined> {
  const sql = await appDb()
  const [scan] = await sql<{ scanned_to: string, deep_at: string }[]>`
    UPDATE app.webhook_scans SET claimed_at = now()
    WHERE instance = ${instanceId}
      AND (claimed_at IS NULL OR claimed_at < now() - make_interval(secs => ${CLAIM_SECONDS}))
    RETURNING scanned_to, deep_at
  `
  if (!scan) return undefined
  const instance = await getRow<AppInstance>('instances', instanceId)
  if (!instance) return undefined

  const startedAt = Date.now()
  const { since, deep } = scanStart(scan, startedAt)
  const { queued, stoppedAt } = await scanMessages(instance, since)
  // Only after a scan that worked, so an outage is read over once it ends. One
  // that ran out of time goes on from there, a deep one included.
  await sql`
    UPDATE app.webhook_scans
    SET scanned_to = ${new Date(stoppedAt ?? startedAt)}, deep_at = ${deep ? sql`now()` : sql`deep_at`}
    WHERE instance = ${instanceId}
  `
  return queued
}

// ── hints ──────────────────────────────────────────────────────────────────

/** From the first hint to the scan, so a burst is one read. */
const HINT_DELAY_MS = 250
/** Between two scans of one connection. */
const HINT_GAP_MS = 2_000
/** Connections with a hint in hand. The route can be open to anyone, so bounded; the sweep covers the rest. */
const MAX_HINTED = 1000
/** Longer than any name this app gives an instance; the name comes from the network and is kept as a key. */
const MAX_NAME_LENGTH = 200

const hinted = new Map<string, { since?: number }>()

/**
 * A message sent at `at` (epoch ms) arrived on the connection Evolution calls
 * `name`. Never waits and never throws. However many arrive, and whoever sends
 * them, one connection is read at most once per `HINT_GAP_MS`.
 */
export function hintNewMessage(name: string, at: number): void {
  const waiting = hinted.get(name)
  if (waiting) {
    waiting.since = Math.min(waiting.since ?? at, at)
    return
  }
  if (hinted.size >= MAX_HINTED || name.length > MAX_NAME_LENGTH) return
  const entry: { since?: number } = { since: at }
  hinted.set(name, entry)
  void followHints(name, entry)
}

async function followHints(name: string, entry: { since?: number }): Promise<void> {
  while (entry.since !== undefined) {
    await sleep(HINT_DELAY_MS)
    const { since } = entry
    entry.since = undefined
    await withDeadline(scanHinted(name, since), SCAN_DEADLINE_MS, 'looking for a new message')
      .catch(error => reportScanFailure(name, error))
    // After a failure too: a database that is down must not be asked per message.
    await sleep(HINT_GAP_MS)
  }
  hinted.delete(name)
}

async function scanHinted(name: string, since: number): Promise<void> {
  const sql = await appDb()
  const [instance] = await sql<AppInstance[]>`SELECT * FROM app.instances WHERE name = ${name} AND kind = 'whatsapp'`
  if (instance) await scanMessages(instance, since)
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

// ── failures ───────────────────────────────────────────────────────────────

const FAILURE_LOG_QUIET_MS = 10 * 60_000
const lastReported = new Map<string, number>()

/** Logged, at most every ten minutes per connection: a message database that is down fails every minute. */
function reportScanFailure(connection: string, error: unknown): void {
  const now = Date.now()
  if (now - (lastReported.get(connection) ?? 0) < FAILURE_LOG_QUIET_MS) return
  rememberBounded(lastReported, connection, now, 1000)
  console.error(`[webhooks] could not look for new messages on connection ${connection}; trying again:`, error)
}
