import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto'

/**
 * Encryption at rest for message content, and the keyed blind index that lets
 * SQL search it without the database ever holding a word (#254).
 *
 * No imports but `node:crypto`, and no Nuxt: the tests load it into plain Node,
 * and the Telegram bridge and the Evolution fork are meant to vendor this file
 * as is. `test/vectors/message-crypto.json` is the contract between them — a
 * tokenizer that drifts in one of them silently stops matching what the other
 * wrote, so every copy runs those vectors.
 *
 * - **One master key** (`NUXT_ENCRYPTION_MASTER_KEY`), never in the database.
 *   Each account gets two subkeys from it by HKDF, one to encrypt and one to
 *   hash search tokens, keyed on the account id. Same word, different account =
 *   different token: frequencies can't be compared across tenants, and a GIN
 *   posting list belongs to one account.
 * - **Sealed value** = `version(1) ‖ key id(4) ‖ nonce(12) ‖ AES-256-GCM
 *   ciphertext ‖ tag(16)`, with the account id as associated data, so a value
 *   copied onto another account's row does not open. The key id names the
 *   master key, so an old and a new one can both open values while rows are
 *   re-sealed (rotation).
 * - **Search tokens**: every word plus every prefix of 3+ characters, tagged
 *   with the field they came from, HMAC'd and kept as 8-byte integers. A query
 *   word becomes one token that must be present (`tokens @> query`), so a
 *   match means "this field has a word equal to or starting with each query
 *   word" — exact in SQL, which keeps counts and paging exact too. Not any
 *   substring: that would need trigram tokens, whose matches have to be
 *   decrypted and re-checked before a page can be drawn.
 *
 * Changing anything the tokens are made from (normalization, word rules, the
 * hash input) changes every token: bump `TOKENIZER_VERSION` and rebuild every
 * row's tokens. Never edit it in place.
 */

export const SEALED_VERSION = 1
export const TOKENIZER_VERSION = 1

const KEY_BYTES = 32
export const KEY_ID_BYTES = 4
const NONCE_BYTES = 12
const TAG_BYTES = 16
const HEADER_BYTES = 1 + KEY_ID_BYTES + NONCE_BYTES

/**
 * Where the key id starts in a sealed value, counted from 1 as SQL's
 * `substring(… FROM … FOR KEY_ID_BYTES)` counts: byte 1 is the version. For
 * queries that find rows sealed with some other key without opening them.
 */
export const KEY_ID_SQL_START = 2

/** Longest word, in code points, the tokenizer keeps; longer words are cut here on both sides. */
export const MAX_TOKEN_WORD = 32
/** Shortest prefix emitted. A query word shorter than this matches whole words only. */
export const MIN_PREFIX = 3

/**
 * Which field a token came from. `from: "acme"` must not match a subject, so
 * the tag is part of what is hashed. `b` is reserved for stored bodies (#331),
 * `m` for Message-ID equality keys.
 */
export type TokenField = 's' | 'f' | 't' | 'b' | 'm'

export interface MasterKey {
  /** First 4 bytes of HMAC(key, "automata key id"): names the key inside every sealed value. */
  id: Buffer
  key: Buffer
}

export interface Keyring {
  /** Seals everything new; tokens are written with it. */
  current: MasterKey
  /** Still open old values and still answer searches, while rotation re-seals their rows. */
  previous: MasterKey[]
}

export interface AccountKey {
  id: Buffer
  enc: Buffer
  tok: Buffer
}

export interface AccountKeys {
  accountId: string
  current: AccountKey
  previous: AccountKey[]
}

export class ContentCryptoError extends Error {
  readonly reason: 'format' | 'unknown-key' | 'auth' | 'config'

  // No parameter properties: this file runs under Node's type stripping.
  constructor(message: string, reason: ContentCryptoError['reason']) {
    super(message)
    this.name = 'ContentCryptoError'
    this.reason = reason
  }
}

/**
 * One master key from its text: 32 bytes as 64 hex characters or as base64
 * (standard or URL-safe). Anything else throws — a typo must fail loudly, not
 * become a different key. The message never repeats the value.
 */
export function parseMasterKey(text: string, name = 'encryption key'): Buffer {
  const value = text.trim()
  let key: Buffer | undefined
  if (/^[0-9a-f]{64}$/i.test(value)) key = Buffer.from(value, 'hex')
  else if (/^[A-Za-z0-9+/_-]{43}=?$/.test(value)) key = Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
  if (!key || key.length !== KEY_BYTES) {
    throw new ContentCryptoError(`${name} must be 32 bytes, written as base64 (e.g. \`openssl rand -base64 32\`) or 64 hex characters`, 'config')
  }
  return key
}

export function masterKeyOf(key: Buffer): MasterKey {
  return { id: createHmac('sha256', key).update('automata key id').digest().subarray(0, KEY_ID_BYTES), key }
}

/**
 * The current key and any previous ones (comma-separated). A previous key equal
 * to the current one is dropped; two different keys with the same id would make
 * sealed values ambiguous, so that throws.
 */
export function parseKeyring(current: string, previous = ''): Keyring {
  const head = masterKeyOf(parseMasterKey(current, 'NUXT_ENCRYPTION_MASTER_KEY'))
  const seen = new Map([[head.id.toString('hex'), head.key]])
  const rest: MasterKey[] = []
  for (const text of previous.split(',').map(part => part.trim()).filter(Boolean)) {
    const entry = masterKeyOf(parseMasterKey(text, 'a key in NUXT_ENCRYPTION_PREVIOUS_KEYS'))
    const id = entry.id.toString('hex')
    const known = seen.get(id)
    if (known) {
      if (known.equals(entry.key)) continue
      throw new ContentCryptoError('two different encryption keys share a key id; generate a new key', 'config')
    }
    seen.set(id, entry.key)
    rest.push(entry)
  }
  return { current: head, previous: rest }
}

function deriveAccountKey(master: MasterKey, accountId: string): AccountKey {
  const derive = (label: string) =>
    Buffer.from(hkdfSync('sha256', master.key, 'automata-v1', `${label}\0${accountId}`, KEY_BYTES))
  return { id: master.id, enc: derive('enc'), tok: derive('tok') }
}

/** The account's subkeys under every key in the ring, current first. */
export function deriveAccountKeys(keyring: Keyring, accountId: string): AccountKeys {
  if (!accountId) throw new ContentCryptoError('an account id is required', 'config')
  return {
    accountId,
    current: deriveAccountKey(keyring.current, accountId),
    previous: keyring.previous.map(master => deriveAccountKey(master, accountId)),
  }
}

/** `nonce` is for test vectors only; everything else gets a random one. */
export function seal(keys: AccountKeys, plaintext: Buffer | string, nonce: Buffer = randomBytes(NONCE_BYTES)): Buffer {
  if (nonce.length !== NONCE_BYTES) throw new ContentCryptoError('nonce must be 12 bytes', 'format')
  const cipher = createCipheriv('aes-256-gcm', keys.current.enc, nonce)
  cipher.setAAD(Buffer.from(keys.accountId, 'utf8'))
  const body = Buffer.concat([cipher.update(typeof plaintext === 'string' ? Buffer.from(plaintext, 'utf8') : plaintext), cipher.final()])
  return Buffer.concat([Buffer.from([SEALED_VERSION]), keys.current.id, nonce, body, cipher.getAuthTag()])
}

/** The id of the master key a sealed value was made with. */
export function sealedKeyId(value: Uint8Array): Buffer {
  return Buffer.from(value.subarray(1, 1 + KEY_ID_BYTES))
}

/**
 * Open a sealed value with whichever key in the ring made it. Throws on a
 * malformed value, a key the ring doesn't hold, or a value that fails
 * authentication — tampered, or sealed for another account.
 */
export function open(keys: AccountKeys, sealed: Uint8Array): Buffer {
  const value = Buffer.from(sealed)
  if (value.length < HEADER_BYTES + TAG_BYTES || value[0] !== SEALED_VERSION) {
    throw new ContentCryptoError('not a sealed value this version can read', 'format')
  }
  const id = value.subarray(1, 1 + KEY_ID_BYTES)
  const key = [keys.current, ...keys.previous].find(candidate => candidate.id.equals(id))
  if (!key) throw new ContentCryptoError(`sealed with key ${id.toString('hex')}, which is not configured`, 'unknown-key')
  const decipher = createDecipheriv('aes-256-gcm', key.enc, value.subarray(1 + KEY_ID_BYTES, HEADER_BYTES))
  decipher.setAAD(Buffer.from(keys.accountId, 'utf8'))
  decipher.setAuthTag(value.subarray(value.length - TAG_BYTES))
  try {
    return Buffer.concat([decipher.update(value.subarray(HEADER_BYTES, value.length - TAG_BYTES)), decipher.final()])
  }
  catch {
    throw new ContentCryptoError('sealed value failed authentication', 'auth')
  }
}

export function sealJson(keys: AccountKeys, value: unknown, nonce?: Buffer): Buffer {
  return seal(keys, JSON.stringify(value), nonce)
}

export function openJson<T>(keys: AccountKeys, sealed: Uint8Array): T {
  return JSON.parse(open(keys, sealed).toString('utf8')) as T
}

// ---------------------------------------------------------------------------
// Tokenizer

/**
 * Scripts written without spaces between words (and Hangul, kept with them as
 * the Telegram search does): a run of them gives each character and each
 * adjacent pair. A query run must have all its pairs somewhere in the field —
 * not necessarily side by side, so this one case can match a little more than
 * the phrase asked for.
 */
const UNSPACED = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\p{Script=Thai}'
const SEGMENT = new RegExp(
  `(\\p{Extended_Pictographic})|([${UNSPACED}]+)|((?:(?![${UNSPACED}])[\\p{L}\\p{M}\\p{N}])+)`,
  'gu',
)

/**
 * NFKC (full-width letters, ligatures, ① → 1), lower case with ß as ss (what
 * German writes when it can't: Groß / Gross), and Latin, Greek and Cyrillic
 * accents removed — only the combining marks U+0300–036F, so Thai and
 * Devanagari vowel signs, which are marks too, stay part of their words.
 */
export function normalizeForTokens(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/ß/g, 'ss').normalize('NFD').replace(/[̀-ͯ]/g, '').normalize('NFC')
}

interface Segment { kind: 'emoji' | 'unspaced' | 'word', chars: string[] }

function segments(text: string): Segment[] {
  const out: Segment[] = []
  for (const match of normalizeForTokens(text).matchAll(SEGMENT)) {
    if (match[1]) out.push({ kind: 'emoji', chars: [match[1]] })
    else if (match[2]) out.push({ kind: 'unspaced', chars: Array.from(match[2]) })
    else if (match[3]) out.push({ kind: 'word', chars: Array.from(match[3]).slice(0, MAX_TOKEN_WORD) })
  }
  return out
}

function pairs(chars: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i + 1 < chars.length; i++) out.push(chars[i]! + chars[i + 1]!)
  return out
}

/** What a stored field is indexed under, before hashing: distinct, first-seen order. */
export function documentTokens(text: string): string[] {
  const out = new Set<string>()
  for (const segment of segments(text)) {
    const { chars } = segment
    if (segment.kind === 'emoji') out.add(chars[0]!)
    else if (segment.kind === 'unspaced') {
      for (const char of chars) out.add(char)
      for (const pair of pairs(chars)) out.add(pair)
    }
    else if (chars.length < MIN_PREFIX) out.add(chars.join(''))
    else for (let n = MIN_PREFIX; n <= chars.length; n++) out.add(chars.slice(0, n).join(''))
  }
  return [...out]
}

/**
 * What a query must find, before hashing: one token per word (equal to, or the
 * start of, a stored word), a lone unspaced character, or every pair of an
 * unspaced run. Empty when the text has no letters, digits or emoji — the
 * caller refuses that rather than reading it as "matches everything".
 */
export function queryTokens(text: string): string[] {
  const out = new Set<string>()
  for (const segment of segments(text)) {
    if (segment.kind === 'unspaced' && segment.chars.length > 1) for (const pair of pairs(segment.chars)) out.add(pair)
    else out.add(segment.chars.join(''))
  }
  return [...out]
}

/** One token's hash under one account key, as a decimal int64 (what Postgres `bigint` takes and returns). */
export function tokenHash(key: AccountKey, field: TokenField, token: string): string {
  return createHmac('sha256', key.tok).update(`v${TOKENIZER_VERSION}\0${field}\0${token}`).digest().readBigInt64BE(0).toString()
}

/** A field's stored tokens, under the current key. */
export function blindTokens(keys: AccountKeys, field: TokenField, text: string): string[] {
  return [...new Set(documentTokens(text).map(token => tokenHash(keys.current, field, token)))]
}

/**
 * A query's tokens under every key in the ring, current first: rows not yet
 * re-sealed after a rotation still carry the old key's tokens, so a search
 * matches either set. Empty arrays when the text has nothing to search.
 */
export function blindQuery(keys: AccountKeys, field: TokenField, text: string): string[][] {
  const words = queryTokens(text)
  if (!words.length) return []
  return [keys.current, ...keys.previous].map(key => [...new Set(words.map(word => tokenHash(key, field, word)))])
}

/** Equality key for an exact value (a Message-ID): no normalization beyond trimming. */
export function equalityKey(key: AccountKey, value: string): string {
  return tokenHash(key, 'm', value.trim())
}
