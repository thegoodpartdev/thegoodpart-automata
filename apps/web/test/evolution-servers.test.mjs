// Checks for which Evolution servers count as this deployment's
// (server/utils/evolution-servers.ts). The rules it shares with Telegram
// bridges are covered in full by telegram-bridges.test.mjs; here: that they
// apply under Evolution's names, and what is Evolution's own.
//
//   pnpm test:evolution-servers
//
// Node loads the .ts modules directly (type stripping, Node >= 22.18); they
// import nothing from Nuxt, for this reason.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  evolutionServerDatabaseSetting,
  evolutionServerPoolKey,
  evolutionServersDeprecation,
  evolutionServiceLabel,
  parseEvolutionServers,
} from '../server/utils/evolution-servers.ts'
import {
  backendsForNewConnections,
  describeDeploymentBackends,
  extraBackendsText,
  findDeploymentBackend,
  rankBackendsForNewConnections,
} from '../server/utils/deployment-backends.ts'

// The first server new connections would go to, before any are counted.
const firstChoice = servers => rankBackendsForNewConnections(servers, new Map())[0]

const primary = {
  url: 'http://evolution.internal:8080',
  adminKey: 'p'.repeat(48),
  databaseUrl: 'postgresql://postgres:secret1@db1.internal:5432/evolution',
}
const evo2 = {
  name: 'evo2',
  url: 'http://evolution-2.internal:8080',
  adminKey: 'a'.repeat(48),
  databaseUrl: 'postgresql://postgres:secret2@db2.internal:5432/evolution',
}
const SECRETS = [primary.adminKey, evo2.adminKey, 'secret1', 'secret2']
const extra = (...entries) => JSON.stringify(entries)

test('unset: one server, taking new connections, named as it always was', () => {
  const servers = parseEvolutionServers(primary, '')
  assert.equal(servers.length, 1)
  assert.equal(firstChoice(servers)?.url, primary.url)
  assert.equal(evolutionServerPoolKey(servers[0]), 'evo:default')
  assert.equal(evolutionServerDatabaseSetting(servers[0]), 'NUXT_EVOLUTION_DATABASE_URL')
  assert.equal(evolutionServiceLabel(servers, servers[0]), 'the Evolution service')
})

test('nothing configured: no servers (bring-your-own only)', () => {
  assert.deepEqual(parseEvolutionServers({ url: '', adminKey: '', databaseUrl: '' }, ''), [])
  assert.equal(evolutionServerPoolKey(undefined), 'evo:default')
})

test('every server takes new connections, the emptiest first, the primary included', () => {
  const servers = parseEvolutionServers(primary, extra(evo2))
  assert.deepEqual(backendsForNewConnections(servers).map(s => s.name), ['default', 'evo2'])
  const rank = counts => rankBackendsForNewConnections(servers, new Map(Object.entries(counts))).map(s => s.name)
  assert.deepEqual(rank({ default: 400, evo2: 60 }), ['evo2', 'default'])
  assert.deepEqual(rank({ default: 59, evo2: 60 }), ['default', 'evo2'])
})

test('NUXT_EVOLUTION_WEIGHT=0 drains the primary; existing rows keep their own server', () => {
  const servers = parseEvolutionServers({ ...primary, weight: '0' }, extra(evo2))
  assert.equal(firstChoice(servers)?.name, 'evo2')
  assert.deepEqual(backendsForNewConnections(servers).map(s => s.name), ['evo2'])
  const old = findDeploymentBackend(servers, 'http://evolution.internal:8080/')
  assert.equal(old?.name, 'default')
  assert.equal(old?.adminKey, primary.adminKey)
  const fresh = findDeploymentBackend(servers, evo2.url)
  assert.equal(fresh?.adminKey, evo2.adminKey)
  assert.equal(fresh?.databaseUrl, evo2.databaseUrl)
  assert.equal(findDeploymentBackend(servers, 'https://evolution.example.com'), undefined)
})

test('no server name can share a pool key with another database', () => {
  // The primary's own side pools are evo:default:<purpose>.
  const purposes = ['status', 'counts', 'lids', 'names']
  const taken = new Set(['evo:default', ...purposes.map(p => `evo:default:${p}`)])
  for (const name of purposes) {
    const servers = parseEvolutionServers(primary, extra({ ...evo2, name }))
    const key = evolutionServerPoolKey(servers[1])
    for (const k of [key, ...purposes.map(p => `${key}:${p}`)]) assert.ok(!taken.has(k), k)
  }
})

test('with several servers the operator is told which to restart, by host', () => {
  const servers = parseEvolutionServers(primary, extra(evo2))
  assert.equal(evolutionServiceLabel(servers, servers[0]), 'the Evolution service "default" (evolution.internal:8080)')
  assert.equal(evolutionServiceLabel(servers, servers[1]), 'the Evolution service "evo2" (evolution-2.internal:8080)')
})

test('a list Nuxt already parsed reads the same as its text', () => {
  // destr turns a JSON-looking NUXT_* value into an array before we see it.
  const parsed = [{ ...evo2, weight: 2 }]
  assert.deepEqual(
    parseEvolutionServers(primary, extraBackendsText(parsed)),
    parseEvolutionServers(primary, JSON.stringify(parsed)),
  )
  assert.equal(extraBackendsText(undefined), '')
  assert.equal(extraBackendsText(''), '')
})

test('refuses malformed values under Evolution\'s setting names, leaking nothing', () => {
  const refuses = (raw, pattern, p = primary) =>
    assert.throws(() => parseEvolutionServers(p, raw), (err) => {
      assert.match(err.message, /^NUXT_EVOLUTION_EXTRA_SERVERS: /)
      assert.match(err.message, pattern)
      for (const secret of SECRETS) assert.ok(!err.message.includes(secret), `leaked ${secret}`)
      return true
    })
  refuses('[{', /not valid JSON/)
  refuses(extra(evo2), /primary server too — set NUXT_EVOLUTION_URL/, { url: '', adminKey: '', databaseUrl: '' })
  refuses(extra({ ...evo2, name: 'default' }), /that is NUXT_EVOLUTION_URL/)
  refuses(extra({ ...evo2, databaseUrl: '' }), /server "evo2": "databaseUrl"/)
  refuses(extra({ ...evo2, url: primary.url }), /servers "default" and "evo2" have the same URL/)
  refuses(extra({ ...evo2, databaseUrl: primary.databaseUrl }), /same database; each server owns its own/)
  refuses(extra({ ...evo2, weight: 0 }), /every server has weight 0 \(with NUXT_EVOLUTION_WEIGHT\)/, { ...primary, weight: 0 })
  assert.throws(() => parseEvolutionServers({ ...primary, weight: 'x' }, ''), /^Error: NUXT_EVOLUTION_WEIGHT: must be a number from 0 to 100$/)
  assert.throws(() => parseEvolutionServers({ ...primary, weight: 0 }, ''), /^Error: NUXT_EVOLUTION_WEIGHT: 0 leaves no server for new connections$/)
})

test('newSessions is deprecated: still starts, ignored, named at boot', () => {
  const servers = parseEvolutionServers(primary, extra({ ...evo2, newSessions: true }))
  assert.deepEqual(backendsForNewConnections(servers).map(s => s.name), ['default', 'evo2'])
  const warning = evolutionServersDeprecation(extra({ ...evo2, newSessions: true }))
  assert.match(warning, /^NUXT_EVOLUTION_EXTRA_SERVERS: "newSessions" is ignored \(set on "evo2"\)\. Every server, NUXT_EVOLUTION_URL included/)
  for (const secret of SECRETS) assert.ok(!warning.includes(secret))
  assert.equal(evolutionServersDeprecation(extra(evo2)), undefined)
})

test('the boot line names hosts, never keys or database URLs', () => {
  const line = describeDeploymentBackends(parseEvolutionServers({ ...primary, weight: 0 }, extra({ ...evo2, weight: 3 })))
  assert.equal(line, 'default=evolution.internal:8080 [no new connections], evo2=evolution-2.internal:8080 [weight 3]')
  for (const secret of SECRETS) assert.ok(!line.includes(secret))
})
