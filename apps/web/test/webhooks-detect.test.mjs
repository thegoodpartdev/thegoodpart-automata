/**
 * Detection of new messages for outgoing webhooks, against a real Postgres that
 * plays both the app database and Evolution's: what is queued, from how far
 * back, and that hints, sweeps and replicas never queue a message twice. Needs
 * TEST_DATABASE_URL, a role that may CREATE DATABASE; skipped without it.
 */
import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { registerHooks } from 'node:module'
import postgres from 'postgres'

const url = process.env.TEST_DATABASE_URL
const options = { skip: url ? false : 'TEST_DATABASE_URL is not set' }

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('#shared/')) return next(new URL(`../shared/${specifier.slice(8)}.ts`, import.meta.url).href, context)
    if (specifier.startsWith('~~/')) return next(new URL(`../${specifier.slice(3)}.ts`, import.meta.url).href, context)
    if (specifier.startsWith('.') && !/\.[a-z]+$/.test(specifier)) return next(`${specifier}.ts`, context)
    return next(specifier, context)
  },
})

const HOUR = 3_600_000
const database = `webhooks_test_${randomUUID().slice(0, 8)}`
let admin, sql, detect, queue, instances, route
let sent = []
let body
let registered = []
let refuseGroups = false
const ids = {}

before(async () => {
  if (!url) return
  admin = postgres(url, { max: 1, onnotice: () => {} })
  await admin.unsafe(`CREATE DATABASE ${database}`)
  const target = new URL(url)
  target.pathname = `/${database}`

  const config = {
    databaseUrl: target.href, evolutionDatabaseUrl: target.href, allowPrivateTargets: true,
    webhookUrl: 'https://app.example.com/api/webhook/evolution', webhookSecret: '', public: {},
  }
  const load = name => import(`../server/utils/${name}.ts`)
  const { APP_MIGRATIONS } = await import('../server/db/migrations.ts')
  Object.assign(globalThis, {
    APP_MIGRATIONS,
    useRuntimeConfig: () => config,
    createError: input => Object.assign(new Error(input.statusMessage ?? input.message), input),
    deploymentEvolutionServers: () => [],
    deploymentTelegramBridges: () => [],
    evolutionPlacement: () => ({ ours: true }),
    PRIMARY_BACKEND: 'default',
    instanceKind: instance => instance.kind,
    // instances.ts sets up its caches when it loads; nothing here reads them.
    sharedRecord: () => ({}),
    sharedCache: () => ({}),
    defineEventHandler: handler => handler,
    readBody: async () => body,
  })
  for (const name of ['webhook-rules', 'deadline', 'net-guard', 'app-db', 'lookup-cache', 'keyed-resource', 'pg-pool', 'evolution-db']) {
    Object.assign(globalThis, await load(name))
  }
  queue = await load('webhooks')
  Object.assign(globalThis, queue, { sendSoon: id => sent.push(id) })
  detect = await load('webhook-detect')
  Object.assign(globalThis, detect, {
    credentialsForInstance: () => ({}),
    httpStatusOf: error => error.statusCode,
    createEvolutionClient: () => async (path, { body }) => {
      registered.push(body.webhook.events)
      if (refuseGroups && body.webhook.events.includes('GROUPS_UPDATE')) throw createError({ statusCode: 400 })
    },
  })
  instances = await load('instances')
  route = (await import('../server/api/webhook/evolution.post.ts')).default
  sql = await appDb()
  // The columns of Evolution's "Message" that detection reads, and the index docs/whatsapp.md asks for.
  await sql.unsafe(`
    CREATE TABLE "Message" (id text PRIMARY KEY DEFAULT gen_random_uuid()::text, key jsonb NOT NULL,
      "messageType" varchar(100) NOT NULL, message jsonb NOT NULL, "messageTimestamp" integer NOT NULL, "instanceId" text NOT NULL);
    CREATE INDEX message_instance_ts_idx ON "Message" ("instanceId", "messageTimestamp" DESC);
    CREATE INDEX "Message_instanceId_keyId_idx" ON "Message" ("instanceId", (key->>'id'));
  `)
})

after(async () => {
  if (!url) return
  await closeKeyedPool('evo:default:webhook-scan')
  await sql?.end()
  await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`)
  await admin.end()
})

beforeEach(async () => {
  if (!url) return
  sent = []; registered = []; refuseGroups = false
  await sql`DELETE FROM "Message"`
  await sql`DELETE FROM app.instances`
  await sql`DELETE FROM app.organizations`
  ;[{ id: ids.org }] = await sql`INSERT INTO app.organizations (name) VALUES ('Acme') RETURNING id`
  ids.name = `wa-${randomUUID()}`
  ids.evolution = randomUUID()
  ;[{ id: ids.instance }] = await sql`
    INSERT INTO app.instances (org, kind, name, label, instance_id)
    VALUES (${ids.org}, 'whatsapp', ${ids.name}, 'Sales', ${ids.evolution}) RETURNING id`
})

async function webhook(values = {}) {
  const [row] = await sql`
    INSERT INTO app.webhooks ${sql({
      instance: ids.instance, url: 'https://example.com/hook', signing_secret: 'unused',
      starts_at: new Date(Date.now() - 24 * 30 * HOUR), ...values,
    })} RETURNING *`
  return row.id
}
/** Store a message sent `ageMs` ago. */
async function message(id, ageMs = 0, { jid = 'a@g.us', fromMe = false, type = 'conversation', content = { conversation: 'hi' }, instance = ids.evolution } = {}) {
  await sql`INSERT INTO "Message" ${sql({
    key: sql.json({ id, remoteJid: jid, fromMe }), messageType: type, message: sql.json(content),
    messageTimestamp: Math.floor((Date.now() - ageMs) / 1000), instanceId: instance,
  })}`
}
const queued = async id => (await sql`SELECT message_id FROM app.webhook_deliveries WHERE webhook = ${id} ORDER BY message_id`).map(r => r.message_id)
const scan = async () => (await sql`SELECT * FROM app.webhook_scans WHERE instance = ${ids.instance}`)[0]
/** The next minute's sweep: the last claim has run out. */
async function sweep(values = {}) {
  await sql`UPDATE app.webhook_scans SET ${sql({ claimed_at: null, ...values })}`
  return await detect.detectNewMessages()
}
const until = async (check, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 25))) if (await check()) return
  assert.fail('timed out')
}

test('a sweep queues received messages once and starts sending; the rest is left out', options, async () => {
  const hook = await webhook()
  await message('m1')
  await message('m2', 0, { jid: '15551234567@s.whatsapp.net' })
  await message('own', 0, { fromMe: true })
  await message('status', 0, { jid: 'status@broadcast' })
  await message('reaction', 0, { type: 'reactionMessage', content: { reactionMessage: { text: '👍' } } })
  await message('revoke', 0, { type: 'protocolMessage', content: { protocolMessage: { type: 0 } } })
  await message('other-account', 0, { instance: 'someone-else' })
  assert.deepEqual(await sweep(), { connections: 1, queued: 2 })
  assert.deepEqual(await queued(hook), ['m1', 'm2'])
  assert.deepEqual(sent, [hook])
  assert.deepEqual(await sweep(), { connections: 1, queued: 0 })
  assert.deepEqual(sent, [hook])
})

test('an HD photo is one event, album photos are one each', options, async () => {
  const hook = await webhook()
  const linked = (associationType, parent) => ({
    messageContextInfo: { messageAssociation: { associationType, parentMessageKey: { id: parent } } },
  })
  const copy = (type, parent, media = { imageMessage: {} }) => ({
    type: 'associatedChildMessage', content: { ...linked(type, parent), associatedChildMessage: { message: media } },
  })
  await message('photo', 0, { type: 'imageMessage', content: { imageMessage: {} } })
  await message('photo-hd', 0, copy(10, 'photo'))
  await message('photo-motion', 0, copy(12, 'photo', { videoMessage: {} }))
  await message('video', 0, { type: 'videoMessage', content: { videoMessage: {} } })
  await message('video-hd', 0, copy(5, 'video', { videoMessage: {} }))
  await message('orphan-hd', 0, copy(10, 'never-arrived'))
  await message('other', 0, { type: 'imageMessage', content: { imageMessage: {} }, instance: 'someone-else' })
  await message('orphan-here', 0, copy(10, 'other'))
  await message('album', 0, { type: 'albumMessage', content: { albumMessage: {} } })
  await message('album-1', 0, { type: 'imageMessage', content: { ...linked(1, 'album'), imageMessage: {} } })
  await message('album-2', 0, { type: 'imageMessage', content: { ...linked(1, 'album'), imageMessage: {} } })
  await sweep()
  assert.deepEqual(await queued(hook), ['album-1', 'album-2', 'orphan-hd', 'orphan-here', 'photo', 'video'])
})

test('nothing sent before the webhook started, so a history import queues nothing', options, async () => {
  const hook = await webhook({ starts_at: new Date(Date.now() - 60_000) })
  for (let i = 0; i < 50; i++) await message(`old${i}`, (i + 1) * HOUR)
  await message('new')
  await sweep()
  await sweep({ deep_at: new Date(0) })
  assert.deepEqual(await queued(hook), ['new'])
})

test('each webhook gets its own chats and its own start', options, async () => {
  const all = await webhook()
  const chosen = await webhook({ sources: ['b@g.us'] })
  const late = await webhook({ starts_at: new Date() })
  await message('a1', 60_000)
  await message('b1', 60_000, { jid: 'b@g.us' })
  await sweep()
  assert.deepEqual([await queued(all), await queued(chosen), await queued(late)], [['a1', 'b1'], ['b1'], []])
})

test('only chosen chats are read when no webhook wants them all', options, async () => {
  const hook = await webhook({ sources: ['b@g.us'] })
  await message('a1')
  await message('b1', 0, { jid: 'b@g.us' })
  await sweep()
  assert.deepEqual(await queued(hook), ['b1'])
})

test('paused, disabled and over-plan webhooks queue nothing', options, async () => {
  const first = await webhook({ created: new Date(Date.now() - HOUR) })
  const over = await webhook()
  const paused = await webhook({ status: 'paused', status_reason: 'user' })
  await sql`UPDATE app.organizations SET max_webhooks = 1 WHERE id = ${ids.org}`
  await message('m1')
  await sweep()
  assert.deepEqual([await queued(first), await queued(over), await queued(paused)], [['m1'], [], []])
})

test('a late message: missed by the minute sweep, found by its hint or the hourly read', options, async () => {
  const hook = await webhook()
  await sweep({})
  await message('late1', 5 * HOUR)
  await sweep()
  assert.deepEqual(await queued(hook), [], 'older than the overlap')

  detect.hintNewMessage(ids.name, Date.now() - 5 * HOUR - 1000)
  await until(async () => (await queued(hook)).length === 1)

  await message('late2', 50 * HOUR)
  await message('too-late', 80 * HOUR)
  await sweep({ deep_at: new Date(Date.now() - 2 * HOUR) })
  assert.deepEqual(await queued(hook), ['late1', 'late2'])
  assert.ok(Date.now() - Date.parse((await scan()).deep_at) < 60_000)
})

test('after downtime the sweep goes on from where it stopped', options, async () => {
  const hook = await webhook()
  await sweep()
  await message('m1', 3 * HOUR)
  await sweep({ scanned_to: new Date(Date.now() - 4 * HOUR) })
  assert.deepEqual(await queued(hook), ['m1'])
})

test('more than one page, with ties across the boundary and stored copies', options, async () => {
  const hook = await webhook()
  const ts = Math.floor(Date.now() / 1000) - 5
  await sql`
    INSERT INTO "Message" (key, "messageType", message, "messageTimestamp", "instanceId")
    SELECT jsonb_build_object('id', 'p' || n, 'remoteJid', 'a@g.us', 'fromMe', false), 'conversation', '{"conversation":"x"}', ${ts}, ${ids.evolution}
    FROM generate_series(1, 2500) n, generate_series(1, 2) copy`
  assert.equal((await sweep()).queued, 2500)
})

test('replicas: one sweeps, and a hint at the same time adds no second copy', options, async () => {
  const hook = await webhook()
  await message('m1')
  await message('m2')
  await sweep({})
  await sql`DELETE FROM app.webhook_deliveries`
  await sql`UPDATE app.webhook_scans SET claimed_at = NULL`
  const [instance] = await sql`SELECT * FROM app.instances WHERE id = ${ids.instance}`
  const [one, two, hinted] = await Promise.all([
    detect.detectNewMessages(), detect.detectNewMessages(), detect.scanMessages(instance, Date.now() - 60_000),
  ])
  assert.equal(one.connections + two.connections, 1)
  assert.equal(one.queued + two.queued + hinted.queued, 2)
  assert.deepEqual(await queued(hook), ['m1', 'm2'])
})

test('a scan that fails moves nothing forward', options, async (t) => {
  t.mock.method(console, 'error', () => {})
  const hook = await webhook()
  await sweep()
  const { scanned_to: reached } = await scan()
  await sql`ALTER TABLE "Message" RENAME TO "Message_gone"`
  try {
    assert.equal((await sweep()).connections, 0)
    assert.equal((await scan()).scanned_to, reached)
  }
  finally {
    await sql`ALTER TABLE "Message_gone" RENAME TO "Message"`
  }
  await message('m1')
  await sweep()
  assert.deepEqual(await queued(hook), ['m1'])
})

test('the route: a message event leads to a read, whatever it claims', options, async () => {
  const hook = await webhook()
  await message('real')
  body = { event: 'messages.upsert', instance: ids.name, data: { key: { id: 'forged', remoteJid: 'a@g.us', fromMe: false }, messageTimestamp: Math.floor(Date.now() / 1000) } }
  assert.deepEqual(await route({}), { ok: true })
  await until(async () => (await queued(hook)).length > 0)
  assert.deepEqual(await queued(hook), ['real'])
  body = { event: 'messages.upsert', instance: 'nobody', data: null }
  assert.deepEqual(await route({}), { ok: true })
})

test('Evolution is asked for message events only while a webhook is active', options, async () => {
  const [instance] = await sql`SELECT * FROM app.instances WHERE id = ${ids.instance}`
  await instances.registerConnectionWebhook(instance)
  const hook = await webhook()
  refuseGroups = true
  await instances.registerConnectionWebhook(instance)
  await sql`UPDATE app.webhooks SET status = 'paused', status_reason = 'user' WHERE id = ${hook}`
  refuseGroups = false
  await instances.registerConnectionWebhook(instance)
  assert.deepEqual(registered, [
    ['CONNECTION_UPDATE', 'GROUPS_UPDATE'],
    ['CONNECTION_UPDATE', 'MESSAGES_UPSERT', 'GROUPS_UPDATE'], ['CONNECTION_UPDATE', 'MESSAGES_UPSERT'],
    ['CONNECTION_UPDATE', 'GROUPS_UPDATE'],
  ])
})
