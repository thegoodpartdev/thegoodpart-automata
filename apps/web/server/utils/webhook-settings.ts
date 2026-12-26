import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { H3Event } from 'h3'
import type { AppInstance, AppWebhook, AppWebhookDelivery, Db } from './app-db'
import type { Actor } from './org'
import type { WebhookAnswer, WebhookMessage } from './webhook-rules'

/**
 * What a connection's manager does with its outgoing webhooks (#272): create,
 * change, pause, test. Sending is `webhooks.ts`.
 *
 * - **Secrets go one way.** The signing secret is answered once, when made. The
 *   custom header's value is never answered, and does not follow a webhook to
 *   another address: a second manager could otherwise read it by pointing the
 *   webhook at a server of their own.
 * - **Whoever chose the address answers for it.** `created_by` moves to the
 *   person who changes the URL or turns the webhook back on, since sending stops
 *   when that person no longer manages the connection (`mayStillSend`).
 * - **Turned back on, or given more chats, it starts from now** (`starts_at`):
 *   the hourly look-back would otherwise send up to three days of old messages.
 */

/** Per connection. Each one multiplies every message, so "unlimited" stops here. */
const MAX_PER_CONNECTION = 20
const RECENT_DELIVERIES = 50
const TEST_GAP_MS = 5_000

const settings = {
  url: z.string().trim().min(1),
  /** `null` = every chat. */
  sources: z.array(z.string().trim().min(3).max(200).regex(/@/, 'not a chat id')).min(1, 'choose at least one chat').max(1000).nullable(),
  textOnly: z.boolean(),
  includeText: z.boolean(),
  /** Hours a file's download link works; `null` = no links. */
  fileUrlHours: z.number().int().min(1).max(24).nullable(),
  /** `null` = none. A missing `value` keeps the stored one. */
  header: z.object({ name: z.string().trim(), value: z.string().trim().optional() }).nullable(),
}

export const webhookCreateSchema = z.object({
  url: settings.url,
  sources: settings.sources.default(null),
  textOnly: settings.textOnly.default(false),
  includeText: settings.includeText.default(true),
  fileUrlHours: settings.fileUrlHours.default(null),
  header: settings.header.default(null),
})
export const webhookPatchSchema = z.object({ ...settings, status: z.enum(['active', 'paused']) }).partial()

export interface PublicWebhook {
  id: string
  url: string
  sources: string[] | null
  textOnly: boolean
  includeText: boolean
  fileUrlHours: number | null
  /** The value is never answered. */
  headerName?: string
  status: AppWebhook['status']
  statusReason?: AppWebhook['status_reason']
  /** False: the organization's plan does not cover it, so nothing is sent. */
  withinPlan: boolean
  failingSince?: string
  lastDeliveredAt?: string
}

type WebhookRow = AppWebhook & { within_plan: boolean }

function toPublicWebhook(row: WebhookRow): PublicWebhook {
  return {
    id: row.id,
    url: row.url,
    sources: row.sources ?? null,
    textOnly: row.text_only,
    includeText: row.include_text,
    fileUrlHours: row.file_url_hours ?? null,
    headerName: row.header_name,
    status: row.status,
    statusReason: row.status_reason,
    withinPlan: row.within_plan,
    failingSince: row.failing_since,
    lastDeliveredAt: row.last_delivered_at,
  }
}

async function readWebhooks(db: Db, instanceId: string, webhookId?: string): Promise<WebhookRow[]> {
  return await db<WebhookRow[]>`
    SELECT w.*, ${webhookWithinPlan(db)} AS within_plan
    FROM app.webhooks w
    JOIN app.instances i ON i.id = w.instance
    JOIN app.organizations o ON o.id = i.org
    WHERE w.instance = ${instanceId} ${webhookId === undefined ? db`` : db`AND w.id = ${webhookId}`}
    ORDER BY w.created, w.id
  `
}

/** The connection of a webhook route. WhatsApp only so far (#272), and managers only. */
export async function requireWebhookInstance(event: H3Event) {
  return await requireManagedInstanceOfKind(event, getRouterParam(event, 'id'), 'whatsapp')
}

function notFound() {
  return createError({ statusCode: 404, statusMessage: 'Not found' })
}

function refused(message: string) {
  return createError({ statusCode: 422, statusMessage: message })
}

async function requireWebhook(db: Db, instance: AppInstance, webhookId: string | undefined): Promise<WebhookRow> {
  const [row] = webhookId ? await readWebhooks(db, instance.id, webhookId) : []
  if (!row) throw notFound()
  return row
}

/** Refused here rather than at the first message, where nobody is looking. Asked again on every send. */
async function assertUsableUrl(url: string): Promise<void> {
  const problem = webhookUrlProblem(url, webhookHttpAllowed())
  if (problem) throw refused(problem)
  await assertPublicUrl(url, 'Webhook URL')
}

function assertUsableHeader(name: string, value: string | undefined): void {
  const problem = headerProblem(name, value ?? '')
  if (problem) throw refused(problem)
}

function assertFileLinksPossible(hours: number | null | undefined): void {
  const missing = hours ? mediaLinkBlocker() : undefined
  if (missing) throw refused(`This server cannot make download links: its operator has not set ${missing}.`)
}

/** `included`: whether the organization's plan allows any at all. `fileLinks`: whether this server can make download links. */
export async function listWebhooks(instance: AppInstance): Promise<{ webhooks: PublicWebhook[], included: boolean, fileLinks: boolean }> {
  const sql = await appDb()
  const [rows, limits] = await Promise.all([readWebhooks(sql, instance.id), loadOrgLimits(sql, instance.org)])
  return { webhooks: rows.map(toPublicWebhook), included: limits?.max_webhooks !== 0, fileLinks: !mediaLinkBlocker() }
}

export async function createWebhook(
  instance: AppInstance,
  actor: Actor,
  input: z.output<typeof webhookCreateSchema>,
): Promise<{ webhook: PublicWebhook, secret: string }> {
  if (!canReadMessages(instance)) {
    throw refused('This account\'s messages cannot be read here yet. Set its message database URL first.')
  }
  if (input.header) assertUsableHeader(input.header.name, input.header.value)
  assertFileLinksPossible(input.fileUrlHours)
  await assertUsableUrl(input.url)

  const secret = mintWebhookSecret()
  const sql = await appDb()
  const created = await sql.begin(async (tx) => {
    // Locks the organization row, so the count below is safe too.
    await assertCanAdd(tx, actor.org.id, 'webhook')
    const existing = await tx`SELECT 1 FROM app.webhooks WHERE instance = ${instance.id}`
    if (existing.length >= MAX_PER_CONNECTION) {
      throw refused(`A connection can have ${MAX_PER_CONNECTION} webhooks. Delete one first.`)
    }
    const [row] = await tx<{ id: string }[]>`
      INSERT INTO app.webhooks ${tx({
        instance: instance.id,
        created_by: actor.user.id,
        url: input.url,
        sources: input.sources && [...new Set(input.sources)],
        text_only: input.textOnly,
        include_text: input.includeText,
        file_url_hours: input.fileUrlHours,
        signing_secret: secret,
        header_name: input.header?.name ?? null,
        header_value: input.header?.value ?? null,
      })}
      RETURNING id
    `
    return await requireWebhook(tx, instance, row!.id)
  })
  requestMessageEvents(instance)
  return { webhook: toPublicWebhook(created), secret }
}

export async function updateWebhook(
  instance: AppInstance,
  actor: Actor,
  webhookId: string | undefined,
  patch: z.output<typeof webhookPatchSchema>,
): Promise<PublicWebhook> {
  assertFileLinksPossible(patch.fileUrlHours)
  if (patch.url !== undefined) await assertUsableUrl(patch.url)

  const sql = await appDb()
  const { before, after } = await sql.begin(async (tx) => {
    await tx`SELECT 1 FROM app.webhooks WHERE id = ${webhookId ?? null} AND instance = ${instance.id} FOR UPDATE`
    const before = await requireWebhook(tx, instance, webhookId)

    const url = patch.url ?? before.url
    const urlChanged = url !== before.url
    const header = patch.header === undefined
      ? before.header_name ? { name: before.header_name, value: undefined } : null
      : patch.header
    if (header) {
      if (header.value === undefined && before.header_value && new URL(url).origin !== new URL(before.url).origin) {
        throw refused('Enter the header value again: it is not sent on to a new address.')
      }
      assertUsableHeader(header.name, header.value ?? before.header_value)
    }

    const resumed = patch.status === 'active' && before.status !== 'active'
    const paused = patch.status === 'paused' && before.status === 'active'
    if (resumed && !before.within_plan) throw await webhookPlanError(tx, instance.org)

    const sources = patch.sources === undefined ? before.sources ?? null : patch.sources && [...new Set(patch.sources)]
    const held = before.sources && new Set(before.sources)
    const moreChats = Boolean(held && (!sources || sources.some(source => !held.has(source))))
    // Something that may fix a failing endpoint: what is waiting goes now.
    const fixed = urlChanged || patch.header !== undefined

    await tx`
      UPDATE app.webhooks SET
        url = ${url},
        sources = ${sources},
        text_only = ${patch.textOnly ?? before.text_only},
        include_text = ${patch.includeText ?? before.include_text},
        file_url_hours = ${patch.fileUrlHours === undefined ? before.file_url_hours ?? null : patch.fileUrlHours},
        header_name = ${header?.name ?? null},
        header_value = ${header ? header.value ?? before.header_value ?? null : null},
        created_by = ${urlChanged || resumed ? actor.user.id : before.created_by ?? null},
        status = ${resumed ? 'active' : paused ? 'paused' : before.status},
        status_reason = ${resumed ? null : paused ? 'user' : before.status_reason ?? null},
        starts_at = ${resumed || moreChats ? tx`now()` : tx`starts_at`},
        failing_since = ${resumed || fixed ? null : tx`failing_since`},
        -- A run under way loses its lease, so it cannot go on with what it read before.
        lease_id = ${resumed || paused ? null : tx`lease_id`},
        lease_until = ${resumed || paused ? null : tx`lease_until`},
        updated = now()
      WHERE id = ${before.id}
    `
    if (resumed || paused) await dropPendingEvents(tx, before.id)
    else if (fixed) {
      await tx`UPDATE app.webhook_deliveries SET next_attempt_at = now() WHERE webhook = ${before.id} AND status = 'pending'`
    }
    return { before, after: await requireWebhook(tx, instance, before.id) }
  })

  if (after.status !== before.status) requestMessageEvents(instance)
  if (after.status === 'active') sendSoon(after.id)
  return toPublicWebhook(after)
}

export async function deleteWebhook(instance: AppInstance, webhookId: string | undefined): Promise<void> {
  const sql = await appDb()
  const [row] = await sql`
    DELETE FROM app.webhooks WHERE id = ${webhookId ?? null} AND instance = ${instance.id} RETURNING id
  `
  if (!row) throw notFound()
  requestMessageEvents(instance)
}

/** The old secret stops signing at once. */
export async function rotateWebhookSecret(instance: AppInstance, webhookId: string | undefined): Promise<string> {
  const secret = mintWebhookSecret()
  const sql = await appDb()
  const [row] = await sql`
    UPDATE app.webhooks SET signing_secret = ${secret}, updated = now()
    WHERE id = ${webhookId ?? null} AND instance = ${instance.id} RETURNING id
  `
  if (!row) throw notFound()
  return secret
}

const lastTested = new Map<string, number>()

/** Fixed, so a test never shows a real conversation to an address nobody has checked yet. */
const SAMPLE: WebhookMessage = {
  plainText: true,
  chat: { id: '12025550123@s.whatsapp.net', name: 'Test contact', type: 'direct' },
  message: {
    id: 'TEST',
    sender: { name: 'Test contact' },
    text: 'This is a test from Automata.',
    attachments: [],
  },
}

/** Post one sample event now, whatever the webhook's status, so a fix can be tried before it is turned back on. */
export async function testWebhook(instance: AppInstance, webhookId: string | undefined): Promise<WebhookAnswer & { ok: boolean }> {
  const sql = await appDb()
  const webhook = await requireWebhook(sql, instance, webhookId)
  if (!webhook.within_plan) throw await webhookPlanError(sql, instance.org)

  const now = Date.now()
  if (now - (lastTested.get(webhook.id) ?? 0) < TEST_GAP_MS) {
    throw createError({ statusCode: 429, statusMessage: 'A test was just sent. Wait a few seconds.' })
  }
  rememberBounded(lastTested, webhook.id, now, 10_000)

  const at = new Date(now).toISOString()
  const id = `evt_test_${randomUUID().replaceAll('-', '')}`
  const body = webhookPayload(
    { id, event_type: 'webhook.test', occurred_at: at, created: at },
    webhookConnection(instance),
    { ...SAMPLE, message: { ...SAMPLE.message, timestamp: at } },
    { includeText: webhook.include_text },
  )
  const { status, error } = await postWebhook(webhook, id, JSON.stringify(body))
  return { ok: verdictOf({ status, error }) === 'delivered', status, error }
}

export interface PublicDelivery {
  id: string
  status: AppWebhookDelivery['status']
  attempts: number
  /** When the message was sent. */
  occurredAt: string
  /** Only while it is still waiting. */
  nextAttemptAt?: string
  lastStatus?: number
  lastError?: string
}

export async function listWebhookDeliveries(instance: AppInstance, webhookId: string | undefined): Promise<PublicDelivery[]> {
  const sql = await appDb()
  const webhook = await requireWebhook(sql, instance, webhookId)
  const rows = await sql<AppWebhookDelivery[]>`
    SELECT * FROM app.webhook_deliveries WHERE webhook = ${webhook.id}
    ORDER BY created DESC, id LIMIT ${RECENT_DELIVERIES}
  `
  return rows.map(row => ({
    id: row.id,
    status: row.status,
    attempts: row.attempts,
    occurredAt: row.occurred_at,
    nextAttemptAt: row.status === 'pending' ? row.next_attempt_at : undefined,
    lastStatus: row.last_status,
    lastError: row.last_error,
  }))
}

async function webhookPlanError(db: Db, orgId: string) {
  return limitError('webhook', (await loadOrgLimits(db, orgId))?.max_webhooks ?? 0)
}

/**
 * Ask Evolution for message events, or stop asking, now that this connection's
 * webhooks changed. Not waited for: the hourly registration repeats it, and
 * the minute sweep finds messages without it.
 */
function requestMessageEvents(instance: AppInstance): void {
  void registerConnectionWebhook(instance).catch(error =>
    console.warn(`[webhooks] could not update the events Evolution sends for connection ${instance.id}; the hourly pass tries again:`, error))
}
