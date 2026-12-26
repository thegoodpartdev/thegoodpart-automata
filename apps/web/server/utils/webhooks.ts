import { randomUUID } from 'node:crypto'
import type { AppInstance, AppWebhook, AppWebhookDelivery, Db, OrgRole, WebhookStatusReason } from './app-db'
import type { WebhookAnswer } from './webhook-rules'
import { webhookStoppedEmail } from '../emails/account'

/**
 * Outgoing webhooks (#272): the queue and the worker that empties it.
 *
 * Whatever notices a new message (`webhook-detect.ts`) calls
 * `queueWebhookEvents`, then `sendSoon` to send at once. The one-minute
 * `webhooks:deliver` task sends anything that was not, retries included.
 *
 * - **At least once, order not promised.** A crash between the endpoint's 200
 *   and our write sends the event again, under the same id.
 * - **One sender per webhook**, by lease. A run stops starting sends well inside
 *   the lease (`RUN_BUDGET_MS`), so a second replica cannot join a live one.
 * - **Asked again before every send**: still active, still ours to send, the
 *   creator still manages the connection, the plan still covers it, the chat is
 *   still chosen. Never decided once per run: a pause or a revoked colleague
 *   must stop the next message, not the next batch.
 * - **Our faults are not the endpoint's.** A database we could not read leaves
 *   the event queued with no attempt counted.
 */

const LEASE_SECONDS = 180
/** No send starts after this. What one send and one read may still take fits in the rest of the lease. */
const RUN_BUDGET_MS = 60_000
const BATCH = 20
/** Between sends to one endpoint, so a burst arrives as a stream. */
const SEND_GAP_MS = 100
/** Failures in a row that end a run: the endpoint is down, and the rest would only wait out timeouts. */
const FAILURES_TO_STOP = 3
/** Webhooks sent to at once by the scheduled pass. */
const WEBHOOK_CONCURRENCY = 8
/** Rows also stop a message being queued twice, so they must outlive `SCAN_LOOKBACK_MS` (webhook-rules.ts). */
const LOG_DAYS = 7

const EXPIRES_SECONDS = EVENT_EXPIRES_MS / 1000

export interface WebhookEvent {
  type: 'message.received'
  /** Unique within the connection. */
  key: string
  /** The chat it is in. */
  source: string
  messageId: string
  occurredAt: string
}

/** Queue events for one webhook. An event it already has is left as it is. Answers how many were new. */
export async function queueWebhookEvents(webhookId: string, events: WebhookEvent[]): Promise<number> {
  if (!events.length) return 0
  const sql = await appDb()
  const rows = events.map(event => ({
    webhook: webhookId,
    event_type: event.type,
    event_key: event.key,
    source: event.source,
    message_id: event.messageId,
    occurred_at: event.occurredAt,
  }))
  const inserted = await sql`
    INSERT INTO app.webhook_deliveries ${sql(rows)}
    ON CONFLICT (webhook, event_key) DO NOTHING
    RETURNING id
  `
  return inserted.length
}

/** The scheduled pass: every active webhook with something due that nobody is sending. */
export async function deliverDueWebhooks(): Promise<{ webhooks: number, delivered: number, failed: number }> {
  const sql = await appDb()
  const due = await sql<{ id: string }[]>`
    SELECT w.id FROM app.webhooks w
    JOIN app.instances i ON i.id = w.instance
    JOIN app.organizations o ON o.id = i.org
    WHERE w.status = 'active'
      AND (w.lease_until IS NULL OR w.lease_until < now())
      AND ${webhookWithinPlan(sql)}
      AND EXISTS (
        SELECT 1 FROM app.webhook_deliveries d
        WHERE d.webhook = w.id AND d.status = 'pending' AND d.next_attempt_at <= now()
          AND d.created > now() - make_interval(secs => ${EXPIRES_SECONDS})
      )
    ORDER BY w.last_delivered_at NULLS FIRST, w.id
  `
  const totals = { webhooks: due.length, delivered: 0, failed: 0 }
  await forEachBounded(due, {
    concurrency: WEBHOOK_CONCURRENCY,
    // Bounded by the lease: a run that outlives it has lost its right to send.
    deadlineMs: LEASE_SECONDS * 1000,
    what: ({ id }) => `sending webhook ${id}`,
    onError: ({ id }, error) => console.error(`[webhooks] could not send for webhook ${id}:`, error),
  }, async ({ id }) => {
    const result = await deliverWebhook(id)
    totals.delivered += result.delivered
    totals.failed += result.failed
  })
  return totals
}

/**
 * Plan check as SQL, over `w`, `i` and `o`: the organization's oldest
 * `max_webhooks` webhooks may send. NULL, always on a self-hosted deployment, is
 * unlimited. Past it nothing is deleted, so an upgrade resumes them, from new
 * messages on (`restartLapsedWebhooks`).
 */
export function webhookWithinPlan(sql: Db) {
  return sql`(o.max_webhooks IS NULL OR (
    SELECT count(*) FROM app.webhooks older JOIN app.instances oi ON oi.id = older.instance
    WHERE oi.org = i.org AND (older.created, older.id) < (w.created, w.id)
  ) < o.max_webhooks)`
}

/**
 * Keep webhooks the plan does not cover starting from now, every minute, and
 * give up what they had queued. An upgrade then sends what arrives after it,
 * not up to three days of what arrived while the plan was lower.
 */
export async function restartLapsedWebhooks(): Promise<void> {
  const sql = await appDb()
  await sql`
    WITH lapsed AS (
      UPDATE app.webhooks w SET starts_at = now()
      FROM app.instances i JOIN app.organizations o ON o.id = i.org
      WHERE i.id = w.instance AND w.status = 'active' AND NOT ${webhookWithinPlan(sql)}
      RETURNING w.id
    )
    UPDATE app.webhook_deliveries SET status = 'failed', last_error = 'plan_limit'
    WHERE webhook IN (SELECT id FROM lapsed) AND status = 'pending'
  `
}

/** Give up everything still queued for one webhook: turned back on, it starts from new messages. */
export async function dropPendingEvents(db: Db, webhookId: string): Promise<void> {
  await db`
    UPDATE app.webhook_deliveries SET status = 'failed', last_error = COALESCE(last_error, 'webhook_stopped')
    WHERE webhook = ${webhookId} AND status = 'pending'
  `
}

/** Webhooks this process is sending for, and whether more was queued meanwhile. */
const sending = new Map<string, { again: boolean }>()

/**
 * Send for one webhook without waiting. Events queued while it is already
 * sending are picked up by one more run: `deliverWebhook` alone would find the
 * lease taken and leave them to the next minute.
 */
export function sendSoon(webhookId: string): void {
  const current = sending.get(webhookId)
  if (current) {
    current.again = true
    return
  }
  const state = { again: true }
  sending.set(webhookId, state)
  void (async () => {
    try {
      while (state.again) {
        state.again = false
        await deliverWebhook(webhookId)
      }
    }
    catch (error) {
      console.error(`[webhooks] could not send for webhook ${webhookId}; the next pass tries again:`, error)
    }
    finally {
      sending.delete(webhookId)
    }
  })()
}

/** Send everything due for one webhook, unless someone already is. */
export async function deliverWebhook(webhookId: string): Promise<{ delivered: number, failed: number }> {
  const sql = await appDb()
  const leaseId = randomUUID()
  const startedAt = Date.now()
  const totals = { delivered: 0, failed: 0 }

  const [claimed] = await sql<{ instance: string }[]>`
    UPDATE app.webhooks
    SET lease_id = ${leaseId}, lease_until = now() + make_interval(secs => ${LEASE_SECONDS})
    WHERE id = ${webhookId} AND status = 'active' AND (lease_until IS NULL OR lease_until < now())
    RETURNING instance
  `
  if (!claimed) return totals

  try {
    const instance = await getRow<AppInstance>('instances', claimed.instance)
    if (!instance) return totals

    let failuresInARow = 0
    while (Date.now() - startedAt < RUN_BUDGET_MS) {
      const batch = await sql<AppWebhookDelivery[]>`
        SELECT * FROM app.webhook_deliveries
        WHERE webhook = ${webhookId} AND status = 'pending' AND next_attempt_at <= now()
          AND created > now() - make_interval(secs => ${EXPIRES_SECONDS})
        ORDER BY next_attempt_at, occurred_at, id LIMIT ${BATCH}
      `
      if (!batch.length) return totals
      if (!await mayStillSend(webhookId, leaseId, instance)) return totals
      const content = await readWebhookContent(instance, batch)

      for (const delivery of batch) {
        if (Date.now() - startedAt >= RUN_BUDGET_MS) return totals
        const webhook = await mayStillSend(webhookId, leaseId, instance)
        if (!webhook) return totals

        const message = content.get(delivery.id)
        if (!message || !wantsMessage(webhook, delivery.source, message)) {
          await sql`
            UPDATE app.webhook_deliveries SET status = 'skipped', last_error = ${message ? 'filtered' : 'message_gone'}
            WHERE id = ${delivery.id} AND status = 'pending'
          `
          continue
        }

        const body = JSON.stringify(webhookPayload(delivery, webhookConnection(instance), message, {
          includeText: webhook.include_text,
          fileLink: file => webhookFileLink(webhook, delivery.id, file),
        }))
        const answer = await postWebhook(webhook, delivery.id, body)
        if (verdictOf(answer) === 'delivered') {
          await recordSuccess(webhook, delivery, answer)
          totals.delivered++
          failuresInARow = 0
        }
        else {
          totals.failed++
          failuresInARow++
          if (await recordFailure(instance, webhook, delivery, answer) || failuresInARow >= FAILURES_TO_STOP) return totals
        }
        await new Promise(resolve => setTimeout(resolve, SEND_GAP_MS))
      }
    }
    return totals
  }
  finally {
    // Only our own lease: one that ran out may be someone else's by now.
    await sql`UPDATE app.webhooks SET lease_id = NULL, lease_until = NULL WHERE id = ${webhookId} AND lease_id = ${leaseId}`
      .catch(error => console.error(`[webhooks] could not release webhook ${webhookId}; its lease runs out by itself:`, error))
  }
}

/**
 * A webhook, and whether both its plan and its creator still stand behind it.
 * Sending and following its file links ask the same.
 */
export async function webhookStanding(webhookId: string): Promise<{
  webhook: AppWebhook
  withinPlan: boolean
  allowed: boolean
} | undefined> {
  const sql = await appDb()
  const [row] = await sql<(AppWebhook & {
    within_plan: boolean
    instance_org: string
    instance_created_by?: string
    creator_role?: OrgRole
    creator_org?: string
    creator_assigned: boolean
  })[]>`
    SELECT w.*, ${webhookWithinPlan(sql)} AS within_plan, i.org AS instance_org, i.created_by AS instance_created_by,
           m.role AS creator_role, m.org AS creator_org,
           EXISTS (SELECT 1 FROM app.instance_assignments a
                   WHERE a.instance = w.instance AND a.user_id = w.created_by) AS creator_assigned
    FROM app.webhooks w
    JOIN app.instances i ON i.id = w.instance
    JOIN app.organizations o ON o.id = i.org
    LEFT JOIN app.memberships m ON m.user_id = w.created_by
    WHERE w.id = ${webhookId}
  `
  if (!row) return undefined

  const { created_by: userId, creator_role: role, creator_org: orgId } = row
  const managed = Boolean(userId && role && orgId)
    && managesInstance(
      { role: role!, userId: userId! },
      { created_by: row.instance_created_by },
      authorizesInstance({ role: role!, orgId: orgId! }, row.instance_org, row.creator_assigned),
    )
  return { webhook: row, withinPlan: row.within_plan, allowed: row.within_plan && managed }
}

/**
 * The webhook as it is now, when it may still send; `undefined` when it may not.
 *
 * Pauses it, and tells the managers, when its creator no longer manages the
 * connection: messages must not keep flowing to an address chosen by someone
 * who was removed. A plan that stopped covering it changes nothing on the row.
 */
async function mayStillSend(webhookId: string, leaseId: string, instance: AppInstance): Promise<AppWebhook | undefined> {
  const standing = await webhookStanding(webhookId)
  if (!standing || standing.webhook.lease_id !== leaseId || standing.webhook.status !== 'active') return undefined
  if (standing.allowed) return standing.webhook
  // Within the plan and still not allowed: its creator no longer manages the connection.
  if (standing.withinPlan) await stopWebhook(instance, standing.webhook, 'creator_lost_access')
  return undefined
}

async function recordSuccess(webhook: AppWebhook, delivery: AppWebhookDelivery, answer: WebhookAnswer): Promise<void> {
  const sql = await appDb()
  await sql.begin(async (tx) => {
    await tx`
      UPDATE app.webhook_deliveries
      SET status = 'delivered', attempts = attempts + 1, delivered_at = now(),
          last_status = ${answer.status ?? null}, last_error = NULL
      WHERE id = ${delivery.id}
    `
    await tx`UPDATE app.webhooks SET last_delivered_at = now(), failing_since = NULL WHERE id = ${webhook.id}`
    // Back up: what is waiting out a long retry goes now, not hours from now.
    if (webhook.failing_since) {
      await tx`
        UPDATE app.webhook_deliveries SET next_attempt_at = now()
        WHERE webhook = ${webhook.id} AND status = 'pending' AND next_attempt_at > now()
      `
    }
  })
}

/** Record a failed attempt. Answers whether it stopped the webhook. */
async function recordFailure(
  instance: AppInstance,
  webhook: AppWebhook,
  delivery: AppWebhookDelivery,
  answer: WebhookAnswer,
): Promise<boolean> {
  const verdict = verdictOf(answer)
  const delay = verdict === 'retry' ? retryDelay(delivery.attempts + 1, answer.retryAfterMs) : undefined

  const sql = await appDb()
  const failingSince = await sql.begin(async (tx) => {
    await tx`
      UPDATE app.webhook_deliveries
      SET attempts = attempts + 1, last_status = ${answer.status ?? null}, last_error = ${answer.error ?? null},
          status = ${delay === undefined ? 'failed' : 'pending'},
          next_attempt_at = now() + make_interval(secs => ${(delay ?? 0) / 1000})
      -- Given up while this attempt was out (paused, plan lapsed): stays given up.
      WHERE id = ${delivery.id} AND status = 'pending'
    `
    // An event too big for the endpoint says nothing about whether it works.
    if (verdict === 'rejected') return undefined
    const [row] = await tx<{ failing_since: string }[]>`
      UPDATE app.webhooks SET failing_since = COALESCE(failing_since, now()) WHERE id = ${webhook.id}
      RETURNING failing_since
    `
    return row?.failing_since
  })

  if (verdict === 'gone') return await stopWebhook(instance, webhook, 'gone')
  if (failingSince && Date.now() - Date.parse(failingSince) >= DISABLE_AFTER_MS) {
    return await stopWebhook(instance, webhook, 'failing')
  }
  return false
}

/**
 * Stop a webhook and tell whoever manages the connection. Conditional on it
 * still being active, so one stop sends one round of mail. What was queued is
 * given up: turned back on, it starts from new messages.
 */
async function stopWebhook(
  instance: AppInstance,
  webhook: AppWebhook,
  reason: Exclude<WebhookStatusReason, 'user'>,
): Promise<boolean> {
  const sql = await appDb()
  const stopped = await sql.begin(async (tx) => {
    const [row] = await tx`
      UPDATE app.webhooks
      SET status = ${reason === 'creator_lost_access' ? 'paused' : 'disabled'}, status_reason = ${reason}, updated = now()
      WHERE id = ${webhook.id} AND status = 'active'
      RETURNING id
    `
    if (!row) return false
    await dropPendingEvents(tx, webhook.id)
    return true
  })
  if (!stopped) return false

  const host = webhookHost(webhook.url)
  console.warn(`[webhooks] stopped webhook ${webhook.id} (${host}) on connection ${instance.id}: ${reason}`)
  // Never awaited: the lease is held, and mail that fails changes nothing here.
  void notifyWebhookStopped(instance, host, reason).catch(error =>
    console.error(`[webhooks] could not mail about webhook ${webhook.id}:`, error))
  return true
}

async function notifyWebhookStopped(
  instance: AppInstance,
  host: string,
  reason: Exclude<WebhookStatusReason, 'user'>,
): Promise<void> {
  const [org, emails] = await Promise.all([
    getRow<{ name: string }>('organizations', instance.org),
    managerEmails(instance),
  ])
  const brand = emailBrand()
  const mail = webhookStoppedEmail({
    connectionName: instance.label || instance.name,
    orgName: org?.name ?? '',
    host,
    reason,
    url: brand.appUrl && `${brand.appUrl}/instances/${instance.id}`,
  }, brand)
  await Promise.all(emails.map(to => sendAppEmail({ to, subject: mail.subject, text: mail.text, html: mail.html })))
}

/** Give up on events past their retries, and drop log rows nothing needs any more. */
export async function pruneWebhookDeliveries(): Promise<{ expired: number, pruned: number }> {
  const sql = await appDb()
  const expired = await sql`
    UPDATE app.webhook_deliveries SET status = 'failed', last_error = COALESCE(last_error, 'expired')
    WHERE status = 'pending' AND created < now() - make_interval(secs => ${EXPIRES_SECONDS})
  `
  const pruned = await sql`
    DELETE FROM app.webhook_deliveries WHERE created < now() - make_interval(days => ${LOG_DAYS})
  `
  return { expired: expired.count, pruned: pruned.count }
}
