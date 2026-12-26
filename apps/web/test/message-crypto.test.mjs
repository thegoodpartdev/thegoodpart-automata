// Content encryption and the blind-index tokenizer (server/utils/message-crypto.ts, #254).
//
//   pnpm test:crypto
//   UPDATE_VECTORS=1 pnpm test:crypto    rewrite test/vectors/message-crypto.json
//
// The vectors are the contract every copy of message-crypto.ts runs (web app,
// later the Telegram bridge and the Evolution fork). Rewriting them means the
// tokens or the sealed format changed: bump TOKENIZER_VERSION or
// SEALED_VERSION and rebuild every row's tokens — never only the file.
//
// Node loads the .ts module directly (type stripping, Node >= 22.18); its only
// import is node:crypto.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  blindQuery,
  blindTokens,
  deriveAccountKeys,
  documentTokens,
  equalityKey,
  masterKeyOf,
  open,
  openJson,
  parseKeyring,
  parseMasterKey,
  queryTokens,
  seal,
  sealedKeyId,
  sealJson,
  SEALED_VERSION,
  TOKENIZER_VERSION,
} from '../server/utils/message-crypto.ts'

const vectorsPath = fileURLToPath(new URL('./vectors/message-crypto.json', import.meta.url))
const update = process.env.UPDATE_VECTORS === '1'

const MASTER = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f'
const PREVIOUS = 'ZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmY='
const ACCOUNT = '8c1f2a4e-1b7d-4a32-9a0c-5e6f7a8b9c0d'
const NONCE = Buffer.from('a0a1a2a3a4a5a6a7a8a9aaab', 'hex')

const DOCUMENTS = [
  ['s', 'Re: Café Meeting @ 3pm — Q4 budget'],
  ['f', 'María José García maria.jose@acme-corp.example'],
  ['t', 'Jürgen Groß <jurgen.gross@example.de>, ops@example.com'],
  ['s', '東京駅で会いましょう 👍🏽'],
  ['s', 'ＦＵＬＬ－ＷＩＤＴＨ ① İstanbul ŞEHİR'],
  ['s', 'antidisestablishmentarianism-pneumonoultramicroscopicsilicovolcanoconiosis'],
  ['s', 'ok @ #'],
  ['b', 'สวัสดีครับ Привет мир नमस्ते'],
]
const QUERIES = [['s', 'Meet'], ['f', 'acme.com'], ['s', '東京駅'], ['s', '駅'], ['s', '@#'], ['t', 'GROSS jürgen']]
const EQUALITY = ['<CAF=abc123@mail.example.com>']
const SEALED = ['{"subject":"Hello"}']

function computeVectors() {
  const ring = parseKeyring(MASTER)
  const keys = deriveAccountKeys(ring, ACCOUNT)
  return {
    description: 'Contract for message-crypto.ts (#254). Every copy of it (web app, Telegram bridge, Evolution fork) '
      + 'must reproduce these exactly. A change here is a tokenizer or format change: bump TOKENIZER_VERSION / '
      + 'SEALED_VERSION and rebuild stored tokens.',
    tokenizerVersion: TOKENIZER_VERSION,
    sealedVersion: SEALED_VERSION,
    masterKey: MASTER,
    previousKey: PREVIOUS,
    accountId: ACCOUNT,
    keyId: ring.current.id.toString('hex'),
    previousKeyId: masterKeyOf(parseMasterKey(PREVIOUS)).id.toString('hex'),
    encKey: keys.current.enc.toString('hex'),
    tokKey: keys.current.tok.toString('hex'),
    documents: DOCUMENTS.map(([field, text]) => ({ field, text, tokens: documentTokens(text), hashes: blindTokens(keys, field, text) })),
    queries: QUERIES.map(([field, text]) => ({ field, text, tokens: queryTokens(text), hashes: blindQuery(keys, field, text)[0] ?? [] })),
    equality: EQUALITY.map(value => ({ value, key: equalityKey(keys.current, value) })),
    sealed: SEALED.map(plaintext => ({ plaintext, nonce: NONCE.toString('hex'), value: seal(keys, plaintext, NONCE).toString('base64') })),
  }
}

if (update) writeFileSync(vectorsPath, `${JSON.stringify(computeVectors(), null, 2)}\n`)
const vectors = JSON.parse(readFileSync(vectorsPath, 'utf8'))

// ── the contract ───────────────────────────────────────────────────────────

test('the vectors still describe this code (UPDATE_VECTORS=1 only with a version bump)', () => {
  assert.deepEqual(computeVectors(), vectors)
})

test('the vectors are read back from the file, not recomputed', () => {
  // An implementation elsewhere has only the file: keys, tokens and the sealed
  // value must be checkable from it alone.
  const keys = deriveAccountKeys(parseKeyring(vectors.masterKey), vectors.accountId)
  assert.equal(keys.current.id.toString('hex'), vectors.keyId)
  assert.equal(keys.current.enc.toString('hex'), vectors.encKey)
  assert.equal(keys.current.tok.toString('hex'), vectors.tokKey)
  for (const sealed of vectors.sealed) {
    assert.equal(open(keys, Buffer.from(sealed.value, 'base64')).toString('utf8'), sealed.plaintext)
  }
})

// ── keys ───────────────────────────────────────────────────────────────────

test('a master key is 32 bytes as hex or base64, nothing else', () => {
  assert.equal(parseMasterKey(MASTER).length, 32)
  assert.equal(parseMasterKey(PREVIOUS).length, 32)
  assert.equal(parseMasterKey(PREVIOUS.replace(/=$/, '')).length, 32)
  assert.deepEqual(parseMasterKey(Buffer.alloc(32, 0xfb).toString('base64url')), Buffer.alloc(32, 0xfb))
  for (const bad of ['', 'secret', 'a'.repeat(63), 'a'.repeat(65), Buffer.alloc(16, 0xff).toString('base64'), Buffer.alloc(48, 0xff).toString('base64')]) {
    assert.throws(() => parseMasterKey(bad), /32 bytes/)
  }
})

test('a refused key is never quoted in the error', () => {
  const secret = 'not-a-key-but-maybe-a-password-123'
  assert.throws(() => parseKeyring(secret), error => !String(error.message).includes(secret))
})

test('previous keys: the current one repeated is dropped, blanks ignored', () => {
  const ring = parseKeyring(MASTER, ` ${PREVIOUS} , ,${MASTER}`)
  assert.equal(ring.previous.length, 1)
  assert.equal(ring.previous[0].id.toString('hex'), vectors.previousKeyId)
})

test('accounts get different keys from one master key', () => {
  const ring = parseKeyring(MASTER)
  const a = deriveAccountKeys(ring, 'account-a')
  const b = deriveAccountKeys(ring, 'account-b')
  assert.notDeepEqual(a.current.enc, b.current.enc)
  assert.notDeepEqual(a.current.tok, b.current.tok)
  assert.notDeepEqual(a.current.enc, a.current.tok)
  assert.notDeepEqual(blindTokens(a, 's', 'invoice'), blindTokens(b, 's', 'invoice'))
  assert.throws(() => deriveAccountKeys(ring, ''), /account id/)
})

// ── sealing ────────────────────────────────────────────────────────────────

test('seal and open round-trip, with a fresh nonce each time', () => {
  const keys = deriveAccountKeys(parseKeyring(MASTER), ACCOUNT)
  const value = { subject: 'Quarterly — ünïcödé ✓', from: [{ address: 'a@b.example' }] }
  const one = sealJson(keys, value)
  const two = sealJson(keys, value)
  assert.notDeepEqual(one, two)
  assert.deepEqual(openJson(keys, one), value)
  assert.equal(one[0], SEALED_VERSION)
  assert.equal(sealedKeyId(one).toString('hex'), vectors.keyId)
})

test('a value does not open under another account', () => {
  const ring = parseKeyring(MASTER)
  const sealed = seal(deriveAccountKeys(ring, 'account-a'), 'hello')
  assert.throws(() => open(deriveAccountKeys(ring, 'account-b'), sealed), error => error.reason === 'auth')
})

test('a tampered or truncated value does not open', () => {
  const keys = deriveAccountKeys(parseKeyring(MASTER), ACCOUNT)
  const sealed = seal(keys, 'hello')
  for (const index of [20, sealed.length - 1]) {
    const bad = Buffer.from(sealed)
    bad[index] ^= 1
    assert.throws(() => open(keys, bad), error => error.reason === 'auth')
  }
  assert.throws(() => open(keys, sealed.subarray(0, 20)), error => error.reason === 'format')
  const otherVersion = Buffer.from(sealed)
  otherVersion[0] = 9
  assert.throws(() => open(keys, otherVersion), error => error.reason === 'format')
})

test('rotation: old values open under the new ring; a removed key is named as unknown', () => {
  const old = deriveAccountKeys(parseKeyring(PREVIOUS), ACCOUNT)
  const sealed = seal(old, 'kept')
  const rotating = deriveAccountKeys(parseKeyring(MASTER, PREVIOUS), ACCOUNT)
  assert.equal(open(rotating, sealed).toString(), 'kept')
  assert.equal(sealedKeyId(seal(rotating, 'new')).toString('hex'), vectors.keyId)
  assert.throws(() => open(deriveAccountKeys(parseKeyring(MASTER), ACCOUNT), sealed), error => error.reason === 'unknown-key')
})

test('rotation: a query matches tokens written under either key', () => {
  const old = deriveAccountKeys(parseKeyring(PREVIOUS), ACCOUNT)
  const rotating = deriveAccountKeys(parseKeyring(MASTER, PREVIOUS), ACCOUNT)
  const [current, previous] = blindQuery(rotating, 's', 'budget')
  assert.ok(blindTokens(rotating, 's', 'Q4 budget').includes(current[0]))
  assert.ok(blindTokens(old, 's', 'Q4 budget').includes(previous[0]))
})

// ── tokenizer ──────────────────────────────────────────────────────────────

/** Whether a stored field would match a query, in the SQL's terms (`@>`). */
function matches(storedText, queryText, field = 's') {
  const keys = deriveAccountKeys(parseKeyring(MASTER), ACCOUNT)
  const stored = new Set(blindTokens(keys, field, storedText))
  const [query] = blindQuery(keys, field, queryText)
  return query !== undefined && query.every(token => stored.has(token))
}

test('a word matches whole or by its start (3+ letters), never from the middle', () => {
  assert.ok(matches('Quarterly meeting notes', 'meeting'))
  assert.ok(matches('Quarterly meeting notes', 'meet'))
  assert.ok(matches('Quarterly meeting notes', 'mee'))
  assert.ok(!matches('Quarterly meeting notes', 'me'))
  assert.ok(!matches('Quarterly meeting notes', 'eting'))
  assert.ok(!matches('Quarterly meeting notes', 'meetings'))
})

test('every query word must be there', () => {
  assert.ok(matches('Quarterly meeting notes', 'notes quart'))
  assert.ok(!matches('Quarterly meeting notes', 'notes budget'))
})

test('short words match whole only', () => {
  assert.ok(matches('ok then', 'ok'))
  assert.ok(!matches('okay then', 'ok'))
  assert.ok(matches('Q4 plan', 'q4'))
})

test('case, accents, width and ß don\'t matter', () => {
  assert.ok(matches('Café Résumé', 'cafe resume'))
  assert.ok(matches('cafe resume', 'CAFÉ'))
  assert.ok(matches('ＦＵＬＬ－ＷＩＤＴＨ', 'full width'))
  assert.ok(matches('Jürgen Groß', 'jurgen gross', 't'))
  assert.ok(matches('İstanbul', 'istanbul'))
})

test('addresses split into words', () => {
  assert.ok(matches('maria.jose@acme-corp.example', 'acme', 'f'))
  assert.ok(matches('maria.jose@acme-corp.example', 'acme-corp.example', 'f'))
  assert.ok(matches('maria.jose@acme-corp.example', 'maria.jose@acme-corp.example', 'f'))
  assert.ok(!matches('maria.jose@acme-corp.example', 'cme', 'f'))
})

test('a field tag keeps fields apart', () => {
  const keys = deriveAccountKeys(parseKeyring(MASTER), ACCOUNT)
  assert.notDeepEqual(blindTokens(keys, 's', 'acme'), blindTokens(keys, 'f', 'acme'))
})

test('unspaced scripts: characters and pairs', () => {
  assert.ok(matches('東京駅で会いましょう', '東京'))
  assert.ok(matches('東京駅で会いましょう', '駅'))
  assert.ok(matches('東京駅で会いましょう', '会いましょう'))
  assert.ok(!matches('東京駅で会いましょう', '大阪'))
  assert.ok(matches('สวัสดีครับ', 'สวัสดี', 'b'))
})

test('emoji are tokens of their own; skin tones are not', () => {
  assert.ok(matches('Thanks 👍🏽', '👍'))
  assert.deepEqual(documentTokens('👍🏽'), ['👍'])
})

test('a query with no letters, digits or emoji has no tokens', () => {
  assert.deepEqual(queryTokens('@ # — ...'), [])
  const keys = deriveAccountKeys(parseKeyring(MASTER), ACCOUNT)
  assert.deepEqual(blindQuery(keys, 's', '@#'), [])
})

test('long words are cut at 32 characters on both sides', () => {
  const word = 'pneumonoultramicroscopicsilicovolcanoconiosis'
  assert.ok(documentTokens(word).every(token => [...token].length <= 32))
  assert.ok(matches(word, word))
  assert.ok(matches(word, word.slice(0, 20)))
})

test('Message-ID equality keys are exact, not normalized', () => {
  const keys = deriveAccountKeys(parseKeyring(MASTER), ACCOUNT)
  assert.equal(equalityKey(keys.current, ' <a@b> '), equalityKey(keys.current, '<a@b>'))
  assert.notEqual(equalityKey(keys.current, '<A@b>'), equalityKey(keys.current, '<a@b>'))
  assert.match(equalityKey(keys.current, '<a@b>'), /^-?\d+$/)
})
