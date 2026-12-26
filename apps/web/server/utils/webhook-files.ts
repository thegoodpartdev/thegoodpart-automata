import { createHash, timingSafeEqual } from 'node:crypto'
import type { AppInstance, AppWebhook, AppWebhookDelivery } from './app-db'
import type { WebhookAttachment } from './webhook-rules'

/**
 * Download links in webhook payloads (#272), for a webhook that asks for them
 * (`file_url_hours`). Followed at `/mcp-media/webhook/<blob>`.
 *
 * - **Holding the link is enough**, unless the webhook has a custom header:
 *   then the download must carry the same one. A receiver such as n8n has no
 *   other credential of ours.
 * - **Everything is asked again when it is followed**: the webhook still wants
 *   links and this chat, its creator still manages the connection, the plan
 *   still covers it. So switching the option off, or deleting the webhook, ends
 *   its links at once.
 * - **The claim names a delivery**, not a chat and message: those are read from
 *   the delivery log, which outlives the longest link.
 * - **Nothing is stored.** The file is fetched from WhatsApp on each download.
 */

const PURPOSE = 'automata:webhook-file:v1'

/** Requests for one webhook's files in a minute, wrong headers included: what bounds guessing the header. */
const REQUESTS_PER_MINUTE = 60

interface WebhookFileRef {
  v: 1
  /** Delivery id. */
  d: string
  /** The webhook had a header when this was made: removing it must not open old links. */
  h: boolean
  /** Expiry, unix seconds. */
  e: number
}

/** The link for one attachment, or nothing when the webhook has none or the file is over what this server fetches. */
export function webhookFileLink(
  webhook: Pick<AppWebhook, 'file_url_hours' | 'header_name'>,
  deliveryId: string,
  file: WebhookAttachment,
  now = Date.now(),
): { url: string, urlExpiresAt: string } | undefined {
  if (!webhook.file_url_hours || mediaLinkBlocker()) return undefined
  if (file.size !== undefined && file.size > mediaMaxBytes()) return undefined
  const expires = Math.floor(now / 1000) + webhook.file_url_hours * 3600
  const claim: WebhookFileRef = { v: 1, d: deliveryId, h: Boolean(webhook.header_name), e: expires }
  return {
    url: mediaLinkUrl(`webhook/${sealRef(PURPOSE, claim)}`),
    urlExpiresAt: new Date(expires * 1000).toISOString(),
  }
}

/**
 * What a followed link may fetch. Throws 404 for a link that is not ours or no
 * longer allowed, without saying which; 410 for an expired one; 401 for a
 * missing or wrong header; 429 past the request budget.
 */
export async function resolveWebhookFile(
  blob: string | undefined,
  header: (name: string) => string | undefined,
  now = Date.now(),
): Promise<{ instance: AppInstance, chat: string, messageId: string }> {
  const ref = openRef(PURPOSE, blob) as WebhookFileRef | undefined
  if (ref?.v !== 1 || typeof ref.d !== 'string' || typeof ref.e !== 'number') throw notFound()
  if (ref.e * 1000 <= now) throw createError({ statusCode: 410, statusMessage: 'This download link has expired.' })

  const sql = await appDb()
  const [delivery] = await sql<Pick<AppWebhookDelivery, 'webhook' | 'source' | 'message_id'>[]>`
    SELECT webhook, source, message_id FROM app.webhook_deliveries WHERE id = ${ref.d}
  `
  if (!delivery) throw notFound()

  const refusal = await takeMcpBudget([
    { scope: 'connection', key: `whf:${delivery.webhook}`, perMinute: REQUESTS_PER_MINUTE, cost: 1 },
  ])
  if (refusal) throw fileBudgetError(refusal.retryAfterMs)

  const standing = await webhookStanding(delivery.webhook)
  if (!standing?.allowed) throw notFound()
  const { webhook } = standing
  if (!webhook.file_url_hours || (webhook.sources && !webhook.sources.includes(delivery.source))) throw notFound()

  if (ref.h || webhook.header_name) {
    const given = webhook.header_name && header(webhook.header_name)
    if (!given || !webhook.header_value || !sameText(given, webhook.header_value)) {
      throw createError({ statusCode: 401, statusMessage: 'This download needs the header set on the webhook.' })
    }
  }
  const instance = await getRow<AppInstance>('instances', webhook.instance)
  if (!instance) throw notFound()
  return { instance, chat: delivery.source, messageId: delivery.message_id }
}

export function fileBudgetError(retryAfterMs: number) {
  const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000))
  return Object.assign(
    createError({ statusCode: 429, statusMessage: `Too many downloads. Try again in ${seconds} seconds.` }),
    { retryAfter: seconds },
  )
}

function sameText(a: string, b: string): boolean {
  const digest = (value: string) => createHash('sha256').update(value).digest()
  return timingSafeEqual(digest(a), digest(b))
}

function notFound() {
  return createError({ statusCode: 404, statusMessage: 'Not Found' })
}
