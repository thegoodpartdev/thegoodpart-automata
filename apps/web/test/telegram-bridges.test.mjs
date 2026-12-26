// Checks for which Telegram bridges count as this deployment's
// (server/utils/telegram-bridges.ts).
//
//   pnpm test:telegram-bridges
//
// Node loads the .ts modules directly (type stripping, Node >= 22.18); they
// import nothing from Nuxt, for this reason.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseTelegramBridges, telegramBridgesDeprecation } from '../server/utils/telegram-bridges.ts'
import {
  backendsForNewConnections,
  countConnectionsByBackend,
  describeBackendLoad,
  describeDeploymentBackends,
  findDeploymentBackend,
  placeOnDeployment,
  rankBackendsForNewConnections,
} from '../server/utils/deployment-backends.ts'

// The first backend new connections would go to, before any are counted.
const firstChoice = bridges => rankBackendsForNewConnections(bridges, new Map())[0]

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

test('unset: the primary alone, taking new connections (self-hosted)', () => {
  const bridges = parseTelegramBridges(primary, '')
  assert.equal(bridges.length, 1)
  assert.equal(bridges[0].name, 'default')
  assert.equal(bridges[0].weight, 1)
  assert.equal(firstChoice(bridges)?.name, 'default')
})

test('whitespace only counts as unset', () => {
  assert.equal(parseTelegramBridges(primary, '  \n').length, 1)
})

test('no primary and no extras: no bridges (bring-your-own only)', () => {
  assert.deepEqual(parseTelegramBridges({ url: '', adminKey: '', databaseUrl: '' }, ''), [])
})

test('an extra: it and the primary both take new connections', () => {
  const bridges = parseTelegramBridges(primary, extra(tg2))
  assert.deepEqual(bridges.map(b => b.name), ['default', 'tg2'])
  assert.deepEqual(backendsForNewConnections(bridges).map(b => b.name), ['default', 'tg2'])
  assert.deepEqual(bridges.map(b => b.weight), [1, 1])
})

test('newSessions is deprecated: accepted, ignored, and named at boot', () => {
  for (const newSessions of [true, false]) {
    const bridges = parseTelegramBridges(primary, extra({ ...tg2, newSessions }))
    assert.deepEqual(backendsForNewConnections(bridges).map(b => b.name), ['default', 'tg2'])
    assert.ok(!('newSessions' in bridges[1]))
  }
  const warning = telegramBridgesDeprecation(extra(tg2, { ...tg2, name: 'tg3', newSessions: true }))
  assert.match(warning, /^NUXT_TELEGRAM_EXTRA_BRIDGES: "newSessions" is ignored \(set on "tg3"\)/)
  assert.match(warning, /NUXT_TELEGRAM_URL included/)
  for (const secret of [ADMIN, 'secret2']) assert.ok(!warning.includes(secret))
  assert.equal(telegramBridgesDeprecation(extra(tg2)), undefined)
  assert.equal(telegramBridgesDeprecation(''), undefined)
  assert.equal(telegramBridgesDeprecation('[{'), undefined)
})

test('matching a row to its bridge by origin', () => {
  const bridges = parseTelegramBridges(primary, extra(tg2))
  assert.equal(findDeploymentBackend(bridges, 'http://telegram-2.internal:8095')?.name, 'tg2')
  assert.equal(findDeploymentBackend(bridges, 'http://TELEGRAM-2.internal:8095/')?.name, 'tg2')
  assert.equal(findDeploymentBackend(bridges, 'http://telegram.internal:8095/x')?.name, 'default')
  // A different port or host is a different bridge: bring-your-own.
  assert.equal(findDeploymentBackend(bridges, 'http://telegram-2.internal:8096'), undefined)
  assert.equal(findDeploymentBackend(bridges, 'https://telegram-2.internal:8095'), undefined)
  assert.equal(findDeploymentBackend(bridges, 'http://bridge.example.com'), undefined)
  assert.equal(findDeploymentBackend(bridges, ''), undefined)
  assert.equal(findDeploymentBackend(bridges, undefined), undefined)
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
  // newSessions is ignored, but a value that was never valid still is not.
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

const tg3 = { ...tg2, name: 'tg3', url: 'http://telegram-3.internal:8095', adminKey: 'c'.repeat(48), databaseUrl: 'postgresql://p:x@db3/telegram' }
const tg4 = { ...tg2, name: 'tg4', url: 'http://telegram-4.internal:8095', adminKey: 'd'.repeat(48), databaseUrl: 'postgresql://p:x@db4/telegram' }

test('weight: a number from 0 to 100, 1 when unset', () => {
  const bridges = parseTelegramBridges(primary, extra({ ...tg3, weight: 2.5 }, { ...tg4, weight: 0 }))
  assert.deepEqual(bridges.map(b => b.weight), [1, 2.5, 0])
  assert.deepEqual(backendsForNewConnections(bridges).map(b => b.name), ['default', 'tg3'])
  refuses(extra({ ...tg3, weight: -1 }), /bridge "tg3": "weight" must be a number from 0 to 100/)
  refuses(extra({ ...tg3, weight: '2' }), /"weight" must be/)
  refuses(extra({ ...tg3, weight: 101 }), /"weight" must be/)
  refuses(extra({ ...tg3, weight: null }), /"weight" must be/)
})

const withWeight = weight => ({ ...primary, weight })

test('the primary\'s weight: NUXT_TELEGRAM_WEIGHT, text or number, blank is 1', () => {
  const weights = w => parseTelegramBridges(withWeight(w), extra(tg3)).map(b => b.weight)
  assert.deepEqual(weights(undefined), [1, 1])
  assert.deepEqual(weights(''), [1, 1])
  assert.deepEqual(weights(' 0.5 '), [0.5, 1])
  assert.deepEqual(weights(3), [3, 1])
  assert.deepEqual(weights('0'), [0, 1])
  for (const bad of ['abc', '-1', '101', true]) {
    assert.throws(() => parseTelegramBridges(withWeight(bad), extra(tg3)), /^Error: NUXT_TELEGRAM_WEIGHT: must be a number from 0 to 100$/)
  }
})

test('the primary at weight 0 drains: it takes no new connections, keeps its own', () => {
  const bridges = parseTelegramBridges(withWeight('0'), extra(tg3))
  assert.deepEqual(rankBackendsForNewConnections(bridges, new Map([['tg3', 500]])).map(b => b.name), ['tg3'])
  assert.equal(findDeploymentBackend(bridges, primary.url)?.name, 'default')
})

test('refuses: nowhere for new connections to go', () => {
  assert.throws(() => parseTelegramBridges(withWeight(0), ''), /^Error: NUXT_TELEGRAM_WEIGHT: 0 leaves no bridge for new connections$/)
  refuses(extra({ ...tg3, weight: 0 }), /every bridge has weight 0 \(with NUXT_TELEGRAM_WEIGHT\)/, withWeight(0))
  // Alone, any weight above 0 is the whole share.
  assert.equal(parseTelegramBridges(withWeight(0.1), '')[0].weight, 0.1)
})

test('rank: every bridge, the primary included, fewest connections first, ties in list order', () => {
  const bridges = parseTelegramBridges(primary, extra(tg2, tg3, tg4))
  const rank = counts => rankBackendsForNewConnections(bridges, new Map(Object.entries(counts))).map(b => b.name)
  assert.deepEqual(rank({}), ['default', 'tg2', 'tg3', 'tg4'])
  assert.deepEqual(rank({ default: 249, tg2: 300, tg3: 2, tg4: 2 }), ['tg3', 'tg4', 'default', 'tg2'])
  // The primary losing connections over time wins them back.
  assert.deepEqual(rank({ default: 180, tg2: 250, tg3: 249, tg4: 249 }), ['default', 'tg3', 'tg4', 'tg2'])
})

test('rank: weight divides the count; weight 0 is never offered', () => {
  const bridges = parseTelegramBridges(withWeight(0), extra({ ...tg2, weight: 0 }, tg3, { ...tg4, weight: 2 }))
  const rank = counts => rankBackendsForNewConnections(bridges, new Map(Object.entries(counts))).map(b => b.name)
  // tg4 holds twice the connections of tg3 at the same load: a tie, so list order.
  assert.deepEqual(rank({ tg3: 10, tg4: 20 }), ['tg3', 'tg4'])
  assert.deepEqual(rank({ tg3: 10, tg4: 19 }), ['tg4', 'tg3'])
  // The emptiest bridges have weight 0, so they are never offered.
  assert.deepEqual(rank({ default: 0, tg2: 0, tg3: 9, tg4: 7 }), ['tg4', 'tg3'])
  assert.equal(describeBackendLoad(rankBackendsForNewConnections(bridges, new Map([['tg3', 10], ['tg4', 19]])), new Map([['tg3', 10], ['tg4', 19]])),
    'tg4=19 (weight 2), tg3=10')
})

test('one bridge taking new connections: always that one, whatever the counts', () => {
  const bridges = parseTelegramBridges(withWeight(0), extra({ ...tg2, weight: 0 }, tg3))
  assert.deepEqual(rankBackendsForNewConnections(bridges, new Map([['tg3', 1000]])).map(b => b.name), ['tg3'])
  assert.deepEqual(rankBackendsForNewConnections(parseTelegramBridges(primary, ''), new Map()).map(b => b.name), ['default'])
})

test('counts: grouped base_url rows land on the right bridge by origin', () => {
  const bridges = parseTelegramBridges(primary, extra(tg2, tg3))
  const counts = countConnectionsByBackend(bridges, [
    { base_url: 'http://telegram-3.internal:8095', connections: 4 },
    // Stored with a cosmetic difference: still tg3.
    { base_url: 'http://TELEGRAM-3.internal:8095/', connections: 1 },
    // Rows from before base_url was stored are the primary's.
    { base_url: undefined, connections: 2 },
    { base_url: primary.url, connections: 3 },
    // A URL that is none of ours is not counted for anyone.
    { base_url: 'http://bridge.example.com', connections: 50 },
  ])
  assert.deepEqual(Object.fromEntries(counts), { tg3: 5, default: 5 })
})

test('the boot line names hosts, never keys or database URLs', () => {
  const line = describeDeploymentBackends(parseTelegramBridges(primary, extra(tg2)))
  assert.equal(line, 'default=telegram.internal:8095, tg2=telegram-2.internal:8095')
  for (const secret of [ADMIN, primary.adminKey, 'secret1', 'secret2', 'postgres']) assert.ok(!line.includes(secret))
  const weighted = describeDeploymentBackends(parseTelegramBridges(withWeight(0), extra(tg2, tg3, { ...tg4, weight: 2 })))
  assert.equal(weighted, 'default=telegram.internal:8095 [no new connections], tg2=telegram-2.internal:8095, tg3=telegram-3.internal:8095, tg4=telegram-4.internal:8095 [weight 2]')
})

test('a row is placed by its admin key, then its base_url, by origin', () => {
  const bridges = parseTelegramBridges(primary, '')
  // Its own admin key: bring-your-own whatever the URL says.
  assert.deepEqual(placeOnDeployment(bridges, { admin_key: 'k', base_url: primary.url }), { ours: false, backend: undefined })
  // No base_url: the primary, as it always was.
  assert.equal(placeOnDeployment(bridges, {}).backend?.name, 'default')
  assert.equal(placeOnDeployment(bridges, { base_url: `${primary.url}/` }).ours, true)
  assert.deepEqual(placeOnDeployment(bridges, { base_url: 'http://bridge.example.com' }), { ours: false, backend: undefined })
  // Nothing configured: a row without its own key still counts as ours.
  assert.deepEqual(placeOnDeployment([], { base_url: 'http://bridge.example.com' }), { ours: true, backend: undefined })
  assert.equal(placeOnDeployment([], { admin_key: 'k' }).ours, false)
})
