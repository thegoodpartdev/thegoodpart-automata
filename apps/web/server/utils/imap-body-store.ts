/**
 * Rules for storing email text so it can be searched (#331). The IMAP half —
 * downloading a message's text part — lives in imap-client.ts
 * (`downloadTextPart`); the sync runs the phase (`storeBodies` in
 * imap-sync.ts); search reads it (imap-db.ts). This file holds the arithmetic,
 * with no imports, so `pnpm test:imap-body-store` can load it into plain Node.
 *
 * Why it exists: some mail servers (Lark Suite) cannot search inside messages
 * (#330), so `search-emails`' `text` had nothing to ask. An owner who turns on
 * **email text storage** has each synced message's text downloaded once,
 * sealed (message-crypto.ts, the same key and format as the headers) and
 * indexed under the blind-index tag `b`; `text` then searches that index.
 * Rules easy to undo:
 *
 * - **Off unless the owner turns it on**, per connection. Turning it off
 *   deletes every stored body of the connection at once.
 * - **Text only, sealed.** The plain-text part, or the HTML part converted to
 *   text; never HTML, never attachments, never plaintext in a column.
 * - **Bounded per message** by characters and by tokens, both sender-chosen:
 *   a body of random words would otherwise index into megabytes.
 * - **Bounded per organization** by `organizations.max_storage_bytes` (the
 *   cloud service writes it; NULL = unlimited). Full means the oldest stored
 *   text is dropped (`evicted`) so the newest stays searchable — and the
 *   backfill then stops at a horizon instead of fetching old mail only to
 *   drop it again (`bodyStoreHorizon`).
 */

/** Characters of one message's text that are stored and indexed. */
export const BODY_STORE_MAX_CHARS = 65_536

/** Search tokens kept for one message; the text's first words win. */
export const BODY_STORE_MAX_TOKENS = 10_000

/** What a token costs: one `bigint` in `body_tokens`. */
export const BODY_TOKEN_BYTES = 8

/**
 * Once an organization has dropped text for room, older mail is fetched again
 * only while it uses less than this share of its limit — so a full store does
 * not fetch old mail every run only to drop it, and an upgrade or a deleted
 * connection (usage falling well below) lets the backfill resume.
 *
 * Churn-free because dropping leaves usage within one message of the limit,
 * and one message stores well under 1 MB (`BODY_STORE_MAX_CHARS` sealed plus
 * `BODY_STORE_MAX_TOKENS` tokens) — far inside 20% of any limit a plan sets
 * (100 MB and up). A limit near one message's size would refetch every run.
 */
export const BODY_STORE_REFILL_BELOW = 0.8

/**
 * The text to store, from a downloaded (and, for HTML, converted) body: made
 * safe for Postgres (no NUL, no unpaired surrogate), runs of blank space
 * collapsed — search needs words, not layout — and clipped to `max`
 * characters, counted by code point so the cut cannot split a pair.
 */
export function clipBodyText(raw: string, max = BODY_STORE_MAX_CHARS): { text: string, clipped: boolean } {
  const cleaned = raw
    .toWellFormed()
    .replace(/\0/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v\u00a0]+/g, ' ')
    .replace(/ ?\n[ \n]*/g, match => (match.split('\n').length > 2 ? '\n\n' : '\n'))
    .trim()
  if (cleaned.length <= max) return { text: cleaned, clipped: false }
  let end = 0
  let count = 0
  for (const point of cleaned) {
    if (count === max) return { text: cleaned.slice(0, end).trimEnd(), clipped: true }
    end += point.length
    count++
  }
  return { text: cleaned, clipped: false }
}

/** The first `max` tokens, and whether any were left out. */
export function capBodyTokens(tokens: string[], max = BODY_STORE_MAX_TOKENS): { tokens: string[], clipped: boolean } {
  return tokens.length > max ? { tokens: tokens.slice(0, max), clipped: true } : { tokens, clipped: false }
}

/**
 * What one stored body counts against the organization's storage: the sealed
 * text plus its tokens. Kept in a plain integer column so a usage sum never
 * reads the sealed values themselves.
 */
export function storedBodyBytes(sealedBytes: number, tokenCount: number): number {
  return sealedBytes + tokenCount * BODY_TOKEN_BYTES
}

export interface BodyStoreUsage {
  /** Bytes the organization may store; undefined = unlimited. */
  limit?: number
  /** Bytes stored across every connection of the organization. */
  used: number
  /** `received_at` of the oldest stored body in the organization. */
  oldestStored?: string
  /** Some body in the organization was dropped for room. */
  evicted: boolean
}

export type BodyStorePlan =
  | { store: false }
  | { store: true, horizon?: string }

/**
 * Whether to fetch more text this run, and how far back.
 *
 * Unlimited: everything. A limit of zero or less: nothing. Otherwise mail is
 * fetched newest first until the store is over the limit, the oldest is
 * dropped, and from then on only mail newer than the oldest stored text is
 * fetched (`horizon`) — unless usage has fallen below
 * `BODY_STORE_REFILL_BELOW` of the limit, which is a raised limit or freed
 * room, and the backfill resumes.
 */
export function bodyStoreHorizon(usage: BodyStoreUsage): BodyStorePlan {
  if (usage.limit === undefined) return { store: true }
  if (!(usage.limit > 0)) return { store: false }
  if (usage.evicted && usage.oldestStored && usage.used >= usage.limit * BODY_STORE_REFILL_BELOW) {
    return { store: true, horizon: usage.oldestStored }
  }
  return { store: true }
}

// ── decoding a part fetched raw ───────────────────────────────────────────

/**
 * A body part's bytes as the server sent them, with the transfer encoding
 * undone. The sync fetches many messages' text parts in one FETCH
 * (`downloadTextParts` in imap-client.ts) rather than one `client.download`
 * each — one round trip per message made storing a large mailbox take an
 * hour — so it decodes what imapflow would have.
 *
 * The bytes may be cut at the fetch's byte cap, mid-escape or mid-quartet:
 * an escape cut short is dropped, never turned into a wrong byte. An unknown
 * encoding passes through as it is, as 7bit/8bit/binary do.
 */
export function decodeTransferEncoding(raw: Uint8Array, encoding: string | undefined): Uint8Array {
  switch (encoding?.trim().toLowerCase()) {
    case 'base64':
      // Whitespace and line breaks are skipped; a cut last quartet decodes
      // to what it holds.
      return Buffer.from(Buffer.from(raw).toString('latin1'), 'base64')
    case 'quoted-printable':
      return decodeQuotedPrintable(raw)
    default:
      return raw
  }
}

function hexValue(byte: number | undefined): number {
  if (byte === undefined) return -1
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30
  if (byte >= 0x41 && byte <= 0x46) return byte - 0x37
  if (byte >= 0x61 && byte <= 0x66) return byte - 0x57
  return -1
}

/** RFC 2045 §6.7, leniently: a stray `=` is kept as it is. */
function decodeQuotedPrintable(raw: Uint8Array): Uint8Array {
  const out = new Uint8Array(raw.length)
  let n = 0
  for (let i = 0; i < raw.length; i++) {
    const byte = raw[i]!
    if (byte !== 0x3D) {
      out[n++] = byte
      continue
    }
    // A soft line break: `=`, maybe trailing blanks, then the line end.
    let j = i + 1
    while (raw[j] === 0x20 || raw[j] === 0x09) j++
    if (raw[j] === 0x0D && raw[j + 1] === 0x0A) {
      i = j + 1
      continue
    }
    if (raw[j] === 0x0A) {
      i = j
      continue
    }
    // `=` (and blanks) at the very end: the cut fell inside a soft break.
    if (j >= raw.length) break
    const high = hexValue(raw[i + 1])
    const low = hexValue(raw[i + 2])
    if (high >= 0 && low >= 0) {
      out[n++] = high * 16 + low
      i += 2
      continue
    }
    // `=4` at the very end: an escape cut short.
    if (i + 2 >= raw.length) break
    out[n++] = byte
  }
  return out.subarray(0, n)
}

/**
 * Decoded bytes as text, in the part's declared charset. WHATWG labels
 * (`us-ascii`, `latin1`, `gb2312`, `ks_c_5601-1987`, … all resolve); a
 * charset `TextDecoder` does not know is read as UTF-8 rather than refused —
 * stored text is for search, and most of it will still match. Bytes that
 * aren't valid in the charset become U+FFFD.
 */
export function decodeCharset(bytes: Uint8Array, charset: string | undefined): string {
  const label = charset?.trim().replace(/^["']|["']$/g, '').toLowerCase() || 'utf-8'
  let decoder: TextDecoder
  try {
    decoder = new TextDecoder(label)
  }
  catch {
    decoder = new TextDecoder('utf-8')
  }
  return decoder.decode(bytes)
}
