// Checks for which Telegram bridges count as this deployment's
// (server/utils/telegram-bridges.ts).
//
//   pnpm test:telegram-bridges
//
// Node loads the .ts module directly (type stripping, Node >= 22.18); it
// imports nothing, for this reason.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  describeTelegramBridges,
  findTelegramBridge,
  newSessionTelegramBridge,
  parseTelegramBridges,
} from '../server/utils/telegram-bridges.ts'

const ADMIN = 'a'.repeat(48)
const primary = {
  url: 'http://telegram.internal:8095',
  adminKey: 'p'.repeat(48),
  databaseUrl: 'postgresql://postgres:secret1@db1.internal:5432/telegram',
}
const tg2 = {
  name: 'tg2',
  url: 'http://telegram-2.internal:8095',
  adminKey: ADMIN,
  databaseUrl: 'postgresql://postgres:secret2@db2.internal:5432/telegram',
}
const extra = (...entries) => JSON.stringify(entries)

test('unset: the primary alone, taking new sessions (self-hosted)', () => {
  const bridges = parseTelegramBridges(primary, '')
  assert.equal(bridges.length, 1)
  assert.equal(bridges[0].name, 'default')
  assert.equal(bridges[0].newSessions, true)
  assert.equal(newSessionTelegramBridge(bridges)?.name, 'default')
})

test('whitespace only counts as unset', () => {
  assert.equal(parseTelegramBridges(primary, '  \n').length, 1)
})

test('no primary and no extras: no bridges (bring-your-own only)', () => {
  assert.deepEqual(parseTelegramBridges({ url: '', adminKey: '', databaseUrl: '' }, ''), [])
})

test('an extra without newSessions: primary keeps new sessions', () => {
  const bridges = parseTelegramBridges(primary, extra(tg2))
  assert.deepEqual(bridges.map(b => b.name), ['default', 'tg2'])
  assert.equal(newSessionTelegramBridge(bridges)?.name, 'default')
  assert.equal(bridges[1].newSessions, false)
})

test('an extra with newSessions takes them from the primary', () => {
  const bridges = parseTelegramBridges(primary, extra({ ...tg2, newSessions: true }))
  assert.equal(newSessionTelegramBridge(bridges)?.name, 'tg2')
  assert.equal(bridges[0].newSessions, false)
  assert.equal(bridges.filter(b => b.newSessions).length, 1)
})

test('newSessions: false is accepted and means not taking them', () => {
  const bridges = parseTelegramBridges(primary, extra({ ...tg2, newSessions: false }))
  assert.equal(newSessionTelegramBridge(bridges)?.name, 'default')
})

test('matching a row to its bridge by origin', () => {
  const bridges = parseTelegramBridges(primary, extra(tg2))
  assert.equal(findTelegramBridge(bridges, 'http://telegram-2.internal:8095')?.name, 'tg2')
  assert.equal(findTelegramBridge(bridges, 'http://TELEGRAM-2.internal:8095/')?.name, 'tg2')
  assert.equal(findTelegramBridge(bridges, 'http://telegram.internal:8095/x')?.name, 'default')
  // A different port or host is a different bridge: bring-your-own.
  assert.equal(findTelegramBridge(bridges, 'http://telegram-2.internal:8096'), undefined)
  assert.equal(findTelegramBridge(bridges, 'https://telegram-2.internal:8095'), undefined)
  assert.equal(findTelegramBridge(bridges, 'http://bridge.example.com'), undefined)
  assert.equal(findTelegramBridge(bridges, ''), undefined)
  assert.equal(findTelegramBridge(bridges, undefined), undefined)
})

const refuses = (raw, pattern, p = primary) =>
  assert.throws(() => parseTelegramBridges(p, raw), err => {
    assert.match(err.message, /^NUXT_TELEGRAM_EXTRA_BRIDGES: /)
    assert.match(err.message, pattern)
    // Never echo a secret back into a log.
    for (const secret of [ADMIN, primary.adminKey, 'secret1', 'secret2']) assert.ok(!err.message.includes(secret), `leaked ${secret}`)
    return true
  })

test('refuses: bad JSON, not an array, not an object', () => {
  refuses('[{', /not valid JSON/)
  refuses('{}', /JSON array/)
  refuses('[1]', /entry 1 is not an object/)
  refuses('[[]]', /entry 1 is not an object/)
})

test('refuses: extras without a primary', () => {
  refuses(extra(tg2), /NUXT_TELEGRAM_URL/, { url: '', adminKey: '', databaseUrl: '' })
})

test('refuses: unknown field (a typo must not do nothing)', () => {
  refuses(extra({ ...tg2, newSession: true }), /unknown field "newSession"/)
})

test('refuses: bad or reserved name', () => {
  refuses(extra({ ...tg2, name: 'TG2' }), /"name"/)
  refuses(extra({ ...tg2, name: '' }), /"name"/)
  refuses(extra({ ...tg2, name: 'x'.repeat(21) }), /"name"/)
  refuses(extra({ ...tg2, name: 'default' }), /may not be "default"/)
  refuses(extra({ ...tg2, name: undefined }), /"name"/)
})

test('refuses: bad url, short admin key, bad database url, non-boolean newSessions', () => {
  refuses(extra({ ...tg2, url: 'telegram-2:8095' }), /"url"/)
  refuses(extra({ ...tg2, url: 'ftp://telegram-2.internal' }), /"url"/)
  refuses(extra({ ...tg2, adminKey: 'short' }), /"adminKey"/)
  refuses(extra({ ...tg2, databaseUrl: '' }), /"databaseUrl"/)
  refuses(extra({ ...tg2, databaseUrl: 'mysql://x@y/z' }), /"databaseUrl"/)
  refuses(extra({ ...tg2, newSessions: 'true' }), /"newSessions"/)
})

test('refuses: duplicate names, URLs or databases', () => {
  refuses(extra(tg2, { ...tg2, url: 'http://telegram-3.internal:8095', databaseUrl: 'postgresql://p:x@db3/telegram' }), /named "tg2"/)
  refuses(extra({ ...tg2, url: 'http://TELEGRAM.internal:8095/' }), /same URL/)
  refuses(extra({ ...tg2, databaseUrl: 'postgresql://other:pw@db1.internal/telegram' }), /same database/)
})

test('two extras may not both take new sessions', () => {
  const tg3 = { ...tg2, name: 'tg3', url: 'http://telegram-3.internal:8095', databaseUrl: 'postgresql://p:x@db3/telegram' }
  refuses(extra({ ...tg2, newSessions: true }, { ...tg3, newSessions: true }), /only one bridge may set "newSessions"/)
  const bridges = parseTelegramBridges(primary, extra(tg2, { ...tg3, newSessions: true }))
  assert.equal(newSessionTelegramBridge(bridges)?.name, 'tg3')
})

test('the boot line names hosts, never keys or database URLs', () => {
  const line = describeTelegramBridges(parseTelegramBridges(primary, extra({ ...tg2, newSessions: true })))
  assert.equal(line, 'default=telegram.internal:8095, tg2=telegram-2.internal:8095 [new connections]')
  for (const secret of [ADMIN, primary.adminKey, 'secret1', 'secret2', 'postgres']) assert.ok(!line.includes(secret))
})
