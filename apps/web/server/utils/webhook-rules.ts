import { createHmac, randomBytes } from 'node:crypto'

/**
 * The rules of outgoing webhooks that need no database and no network: signing,
 * the custom header, the retry schedule, what an answer means, and the payload.
 * Imports only node:crypto, so `pnpm test:webhooks` loads it in plain Node.
 */

// ── signing (Standard Webhooks) ────────────────────────────────────────────

const SECRET_PREFIX = 'whsec_'

export function mintWebhookSecret(): string {
  return SECRET_PREFIX + randomBytes(32).toString('base64')
}

/**
 * The Standard Webhooks headers for one attempt. `id` stays the same on every
 * retry of an event, which is what receivers deduplicate on; the timestamp, and
 * so the signature, is the attempt's own.
 */
export function signatureHeaders(secret: string, id: string, body: string, at: Date): Record<string, string> {
  const timestamp = String(Math.floor(at.getTime() / 1000))
  const key = Buffer.from(secret.slice(SECRET_PREFIX.length), 'base64')
  const signature = createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64')
  return {
    'webhook-id': id,
    'webhook-timestamp': timestamp,
    'webhook-signature': `v1,${signature}`,
  }
}

// ── the custom header ──────────────────────────────────────────────────────

/** Headers the request itself owns: letting one be replaced would break framing or forge a signature. */
const RESERVED_HEADERS = new Set([
  'accept-encoding', 'connection', 'content-encoding', 'content-length', 'content-type', 'expect', 'host',
  'keep-alive', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'user-agent',
])

export const MAX_HEADER_VALUE = 2000

/** Why a custom header cannot be sent, or `undefined` when it can. */
export function headerProblem(name: string, value: string): string | undefined {
  if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,100}$/.test(name)) return 'The header name may only hold letters, digits and dashes.'
  const lower = name.toLowerCase()
  if (RESERVED_HEADERS.has(lower) || lower.startsWith('webhook-')) return `The ${name} header is set by Automata. Use another name.`
  if (!value) return 'The header needs a value.'
  if (value.length > MAX_HEADER_VALUE) return `The header value is longer than ${MAX_HEADER_VALUE} characters.`
  if (!/^[\x21-\x7E](?:[\x20-\x7E]*[\x21-\x7E])?$/.test(value)) return 'The header value may only hold plain characters, with no line breaks.'
  return undefined
}

/** Why a URL cannot be a webhook's, or `undefined`. Where it points is `net-guard`'s question, asked on every send. */
export function webhookUrlProblem(raw: string, allowHttp: boolean): string | undefined {
  if (raw.length > 2000) return 'The URL is longer than 2,000 characters.'
  let url: URL
  try {
    url = new URL(raw)
  }
  catch {
    return 'That is not a valid URL.'
  }
  if (url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:')) return 'The URL must start with https://.'
  if (url.username || url.password) return 'Put credentials in the custom header, not in the URL.'
  return undefined
}

// ── retries ────────────────────────────────────────────────────────────────

const MINUTE = 60_000
const HOUR = 60 * MINUTE

/** The wait after each failed attempt; about 22 hours in all, so eight attempts. */
const RETRY_DELAYS = [MINUTE, 5 * MINUTE, 15 * MINUTE, HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR]

/** A receiver's `Retry-After` is honoured up to here, so it cannot park an event past its schedule. */
const MAX_RETRY_AFTER = HOUR

/**
 * How long an endpoint may fail with no success before the webhook is turned
 * off. Just under the whole schedule, so an event's last attempt can be what
 * crosses it even when it is the only event there is. The UI names the number
 * (`webhookState` in app/utils/webhooks.ts): change both.
 */
export const DISABLE_AFTER_MS = 22 * HOUR

/** An event still unsent this long after it was queued is given up. Past the schedule plus its jitter. */
export const EVENT_EXPIRES_MS = 25 * HOUR

/**
 * How long until the next attempt, or `undefined` when there is none left.
 * Jitter only ever adds: many events failing together must not come back as
 * one burst.
 */
export function retryDelay(attempts: number, retryAfterMs = 0, random = Math.random()): number | undefined {
  const base = RETRY_DELAYS[attempts - 1]
  if (base === undefined) return undefined
  return Math.round(Math.max(base * (1 + 0.05 * random), Math.min(retryAfterMs, MAX_RETRY_AFTER)))
}

/** `Retry-After` in milliseconds: seconds or an HTTP date. 0 when absent or unreadable. */
export function parseRetryAfter(value: string | undefined, now: number): number {
  if (!value) return 0
  if (/^\d{1,9}$/.test(value.trim())) return Number(value.trim()) * 1000
  const at = Date.parse(value)
  return Number.isFinite(at) ? Math.max(0, at - now) : 0
}

export type WebhookError = 'timeout' | 'unreachable' | 'refused_address'

export interface WebhookAnswer {
  /** The HTTP status, when the endpoint answered at all. */
  status?: number
  error?: WebhookError
  retryAfterMs?: number
}

/**
 * What an answer means:
 *
 * - `delivered`: any 2xx.
 * - `gone`: 410, the receiver's way of saying stop. Turns the webhook off.
 * - `rejected`: 413, this event is too big and always will be.
 * - `retry`: everything else, 4xx included. A redirect is not followed. n8n
 *   answers 404 while a workflow is switched off, and an expired header value
 *   is a 401, so both are faults someone fixes, not verdicts on the event.
 */
export function verdictOf(answer: WebhookAnswer): 'delivered' | 'gone' | 'rejected' | 'retry' {
  const { status } = answer
  if (status === undefined) return 'retry'
  if (status >= 200 && status < 300) return 'delivered'
  if (status === 410) return 'gone'
  if (status === 413) return 'rejected'
  return 'retry'
}

// ── the payload ────────────────────────────────────────────────────────────

/** A message that reached us this long after it was sent is marked `delayed`. */
const DELAYED_AFTER_MS = 5 * MINUTE

/** A file on a message: what it is, never the bytes. */
export interface WebhookAttachment {
  /** `image`, `video`, `video-note`, `audio`, `voice`, `document` or `sticker`, whatever the kind calls them. */
  type: string
  name?: string
  mimeType?: string
  size?: number
  /** Length of a video or audio file. */
  durationSeconds?: number
  /** Pixels. Both or neither. */
  width?: number
  height?: number
  /** Where to download it, when the webhook asks for links. Added at sending (`webhook-files.ts`). */
  url?: string
  urlExpiresAt?: string
}

/**
 * What a kind's reader hands over for one event: ids always, the rest where
 * known. One shape for every kind, so nothing here may be named after one
 * service. A kind with more to say (an email's subject and recipients) adds a
 * block of its own beside `message`; one without chats leaves `chat` out.
 *
 * A message always has `text`, an attachment or `unreadable`: an empty one
 * would read as a fault.
 */
export interface WebhookMessage {
  /**
   * A plain text message. Not "no attachments": those are files that can be
   * downloaded, and a view-once photo is not one. Never sent.
   */
  plainText: boolean
  /** `id` is what the kind calls it: a WhatsApp jid. */
  chat: { id: string, name?: string, type: 'direct' | 'group' | 'channel' }
  message: {
    id: string
    timestamp?: string
    /** No `id` in a direct chat, where the chat's says who it is. */
    sender?: { id?: string, name?: string }
    /** What the sender wrote, a file's caption included. Never a placeholder of ours. */
    text?: string
    /** Why there is nothing to show: content that exists and is not in `text` or `attachments`. */
    unreadable?: string
    attachments: WebhookAttachment[]
  }
}

/** The connection an event came from. `name` is the owner's own label for it, absent when blank. */
export interface WebhookConnection {
  id: string
  type: string
  name?: string
}

/**
 * The body posted for one event. The outer fields are the same for every kind.
 *
 * `includeText: false` is the "IDs only" switch: nothing anybody typed or named
 * leaves, so chat and sender names and file names go with the text. The connection's
 * name stays: it is the owner's label, and says which account to look at. So does
 * a file's link, which has a switch of its own.
 */
export function webhookPayload(
  event: { id: string, event_type: string, occurred_at: string, created: string },
  connection: WebhookConnection,
  content: WebhookMessage,
  options: { includeText: boolean, fileLink?: (file: WebhookAttachment) => Pick<WebhookAttachment, 'url' | 'urlExpiresAt'> | undefined },
) {
  const { chat } = content
  const message = {
    ...content.message,
    attachments: content.message.attachments.map(file => ({ ...file, ...options.fileLink?.(file) })),
  }
  const delayed = Date.parse(event.created) - Date.parse(event.occurred_at) > DELAYED_AFTER_MS
  const base = { id: event.id, type: event.event_type, connection, ...(delayed && { delayed: true }) }
  if (options.includeText) return { ...base, chat, message }
  const { text: _text, sender, attachments, ...ids } = message
  return {
    ...base,
    chat: { id: chat.id, type: chat.type },
    message: {
      ...ids,
      ...(sender?.id && { sender: { id: sender.id } }),
      attachments: attachments.map(({ name: _name, ...file }) => file),
    },
  }
}

/**
 * Whether a webhook wants this message, by its chat list and "text only"
 * switch. `sources` are literal ids, like a token's chat list. "Text only"
 * drops everything else, a captioned file included.
 */
export function wantsMessage(
  webhook: { sources?: string[], text_only: boolean },
  source: string,
  content: Pick<WebhookMessage, 'plainText'>,
): boolean {
  if (webhook.sources && !webhook.sources.includes(source)) return false
  return !webhook.text_only || content.plainText
}

// ── detection ──────────────────────────────────────────────────────────────

/**
 * How long after it was sent a message can still be found. Must stay below the
 * delivery log's retention (webhooks.ts): the log is what stops a second send.
 */
export const SCAN_LOOKBACK_MS = 72 * HOUR

/**
 * Re-read on every pass, since a message is stored a little after it was sent
 * and rows are found by send time only.
 */
export const SCAN_OVERLAP_MS = 10 * MINUTE

/** How often the whole look-back is read again, for late messages whose hint was lost. */
const DEEP_SCAN_EVERY_MS = HOUR

/** Where a sweep starts reading (epoch ms), and whether it covers the whole look-back. */
export function scanStart(scan: { scanned_to: string, deep_at: string }, now: number): { since: number, deep: boolean } {
  const oldest = now - SCAN_LOOKBACK_MS
  if (now - Date.parse(scan.deep_at) >= DEEP_SCAN_EVERY_MS) return { since: oldest, deep: true }
  return { since: Math.max(oldest, Math.min(now, Date.parse(scan.scanned_to)) - SCAN_OVERLAP_MS), deep: false }
}

/**
 * When the message in a `messages.upsert` delivery was sent (epoch ms), or
 * `undefined` when it cannot be one we want. The delivery is unsigned, so this
 * only decides how far back to look, within the look-back: what is sent comes
 * from the database.
 */
export function hintedAt(data: unknown, now: number): number | undefined {
  const { key, messageTimestamp } = (data && typeof data === 'object' ? data : {}) as {
    key?: { fromMe?: unknown, remoteJid?: unknown }
    messageTimestamp?: unknown
  }
  if (!key || key.fromMe === true || key.remoteJid === 'status@broadcast') return undefined
  const at = Number(messageTimestamp) * 1000
  if (!Number.isFinite(at) || at <= 0) return now
  return Math.min(now, Math.max(at, now - SCAN_LOOKBACK_MS))
}
