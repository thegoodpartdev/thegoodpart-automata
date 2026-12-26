// Rules for storing email text so it can be searched (server/utils/imap-body-store.ts, #331).
//
//   pnpm test:imap-body-store
//
// Node loads the .ts module directly (type stripping, Node >= 22.18); it has no imports.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  BODY_STORE_MAX_TOKENS,
  BODY_STORE_REFILL_BELOW,
  BODY_TOKEN_BYTES,
  bodyStoreHorizon,
  capBodyTokens,
  clipBodyText,
  decodeCharset,
  decodeTransferEncoding,
  storedBodyBytes,
} from '../server/utils/imap-body-store.ts'

// ── the text ───────────────────────────────────────────────────────────────

test('clipBodyText keeps words and drops layout', () => {
  const { text, clipped } = clipBodyText('  Hello\t\tthere \r\n\r\n\r\n\r\n  Second   line\r\nthird\n')
  assert.equal(text, 'Hello there\n\nSecond line\nthird')
  assert.equal(clipped, false)
})

test('clipBodyText removes what Postgres refuses', () => {
  const { text } = clipBodyText('a\0b \uD800 c')
  assert.ok(!text.includes('\0'))
  assert.ok(text.isWellFormed())
})

test('clipBodyText clips by code point, never inside a pair', () => {
  const { text, clipped } = clipBodyText('😀'.repeat(10), 4)
  assert.equal(text, '😀'.repeat(4))
  assert.equal(clipped, true)
  assert.ok(text.isWellFormed())
})

test('clipBodyText leaves text at the limit alone', () => {
  assert.deepEqual(clipBodyText('abcd', 4), { text: 'abcd', clipped: false })
  assert.deepEqual(clipBodyText('', 4), { text: '', clipped: false })
})

test('capBodyTokens keeps the first tokens', () => {
  const tokens = Array.from({ length: BODY_STORE_MAX_TOKENS + 5 }, (_, i) => String(i))
  const capped = capBodyTokens(tokens)
  assert.equal(capped.tokens.length, BODY_STORE_MAX_TOKENS)
  assert.equal(capped.tokens[0], '0')
  assert.equal(capped.clipped, true)
  assert.deepEqual(capBodyTokens(['1', '2']), { tokens: ['1', '2'], clipped: false })
})

test('storedBodyBytes counts the sealed text and every token', () => {
  assert.equal(storedBodyBytes(1000, 10), 1000 + 10 * BODY_TOKEN_BYTES)
})

// ── how far back ───────────────────────────────────────────────────────────

const OLDEST = '2026-01-01T00:00:00.000Z'

test('no limit: everything, no horizon', () => {
  assert.deepEqual(bodyStoreHorizon({ used: 10 ** 12, evicted: true, oldestStored: OLDEST }), { store: true })
})

test('a limit of zero stores nothing', () => {
  assert.deepEqual(bodyStoreHorizon({ limit: 0, used: 0, evicted: false }), { store: false })
})

test('filling up for the first time: no horizon, even past the limit', () => {
  // Nothing dropped yet: the next batch goes over, then the oldest is dropped.
  assert.deepEqual(bodyStoreHorizon({ limit: 100, used: 150, evicted: false, oldestStored: OLDEST }), { store: true })
})

test('full after dropping: only mail newer than the oldest stored text', () => {
  assert.deepEqual(
    bodyStoreHorizon({ limit: 100, used: 99, evicted: true, oldestStored: OLDEST }),
    { store: true, horizon: OLDEST },
  )
  assert.deepEqual(
    bodyStoreHorizon({ limit: 100, used: 100 * BODY_STORE_REFILL_BELOW, evicted: true, oldestStored: OLDEST }),
    { store: true, horizon: OLDEST },
  )
})

test('room freed or limit raised: the backfill resumes', () => {
  assert.deepEqual(
    bodyStoreHorizon({ limit: 1000, used: 99, evicted: true, oldestStored: OLDEST }),
    { store: true },
  )
})

test('dropped everything: nothing stored, no horizon to keep to', () => {
  assert.deepEqual(bodyStoreHorizon({ limit: 100, used: 0, evicted: true }), { store: true })
})

// ── decoding a part fetched raw ────────────────────────────────────────────

const bytes = (text, encoding = 'latin1') => new Uint8Array(Buffer.from(text, encoding))
const asText = (decoded) => Buffer.from(decoded).toString('latin1')

test('quoted-printable: escapes, soft breaks with CRLF, LF and trailing blanks', () => {
  assert.equal(asText(decodeTransferEncoding(bytes('caf=C3=A9 =3D sign'), 'quoted-printable')), 'caf\xC3\xA9 = sign')
  assert.equal(asText(decodeTransferEncoding(bytes('long li=\r\nne'), 'quoted-printable')), 'long line')
  assert.equal(asText(decodeTransferEncoding(bytes('long li=\nne'), 'quoted-printable')), 'long line')
  assert.equal(asText(decodeTransferEncoding(bytes('long li=  \r\nne'), 'Quoted-Printable')), 'long line')
})

test('quoted-printable: a cut escape is dropped, a stray = kept', () => {
  assert.equal(asText(decodeTransferEncoding(bytes('end=C'), 'quoted-printable')), 'end')
  assert.equal(asText(decodeTransferEncoding(bytes('end='), 'quoted-printable')), 'end')
  assert.equal(asText(decodeTransferEncoding(bytes('end= '), 'quoted-printable')), 'end')
  assert.equal(asText(decodeTransferEncoding(bytes('a =zz b'), 'quoted-printable')), 'a =zz b')
})

test('base64: line breaks skipped, a cut last quartet decodes what it holds', () => {
  const encoded = Buffer.from('hello world, this is base64').toString('base64')
  const wrapped = `${encoded.slice(0, 12)}\r\n${encoded.slice(12)}`
  assert.equal(Buffer.from(decodeTransferEncoding(bytes(wrapped), 'BASE64')).toString('utf8'), 'hello world, this is base64')
  const cut = encoded.slice(0, 10)
  assert.ok('hello world, this is base64'.startsWith(Buffer.from(decodeTransferEncoding(bytes(cut), 'base64')).toString('utf8')))
})

test('7bit, 8bit, binary and unknown encodings pass through', () => {
  for (const encoding of ['7bit', '8bit', 'binary', undefined, 'x-unknown']) {
    assert.equal(asText(decodeTransferEncoding(bytes('as is =41'), encoding)), 'as is =41')
  }
})

test('charsets: utf-8 by default, legacy labels resolve, unknown reads as utf-8', () => {
  assert.equal(decodeCharset(bytes('caf\xC3\xA9'), undefined), 'café')
  assert.equal(decodeCharset(bytes('caf\xE9'), 'iso-8859-1'), 'café')
  assert.equal(decodeCharset(bytes('caf\xE9'), '"ISO-8859-1"'), 'café')
  assert.equal(decodeCharset(bytes('\x93quoted\x94'), 'windows-1252'), '\u201Cquoted\u201D')
  assert.equal(decodeCharset(bytes('plain'), 'us-ascii'), 'plain')
  assert.equal(decodeCharset(new Uint8Array([0xC4, 0xE3, 0xBA, 0xC3]), 'gb2312'), '你好')
  assert.equal(decodeCharset(bytes('caf\xC3\xA9'), 'x-no-such-charset'), 'café')
})
