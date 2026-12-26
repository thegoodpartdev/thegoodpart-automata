/**
 * What a manager does with outgoing webhooks, and what a plan change does to
 * them, against a real Postgres and a real HTTP endpoint. Needs
 * TEST_DATABASE_URL, a role that may CREATE DATABASE; skipped without it.
 */
import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { registerHooks } from 'node:module'
import postgres from 'postgres'

const url = process.env.TEST_DATABASE_URL
const options = { skip: url ? false : 'TEST_DATABASE_URL is not set' }

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('#shared/')) return next(new URL(`../shared/${specifier.slice(8)}.ts`, import.meta.url).href, context)
    if (specifier.startsWith('.') && !/\.[a-z]+$/.test(specifier)) return next(`${specifier}.ts`, context)
    return next(specifier, context)
  },
})

const database = `webhooks_test_${randomUUID().slice(0, 8)}`
let admin, sql, server, endpoint, settings, webhooks, plans
let received = []
let registered = []
let sent = []
let readable = true
let answer = 200
let linkBlocker
const ids = {}
let instance, actor

before(async () => {
  if (!url) return
  admin = postgres(url, { max: 1, onnotice: () => {} })
  await admin.unsafe(`CREATE DATABASE ${database}`)
  const target = new URL(url)
  target.pathname = `/${database}`
  const config = { databaseUrl: target.href, allowPrivateTargets: true, public: {} }
  const load = name => import(`../server/utils/${name}.ts`)
  const { APP_MIGRATIONS } = await import('../server/db/migrations.ts')
  Object.assign(globalThis, {
    APP_MIGRATIONS,
    useRuntimeConfig: () => config,
    createError: input => Object.assign(new Error(input.statusMessage ?? input.message), input),
    deploymentEvolutionServers: () => [],
    deploymentTelegramBridges: () => [],
    PRIMARY_BACKEND: 'default',
    canReadMessages: () => readable,
    mediaLinkBlocker: () => linkBlocker,
    registerConnectionWebhook: async ({ id }) => { registered.push(id) },
  })
  for (const name of ['webhook-rules', 'deadline', 'net-guard', 'app-db', 'lookup-cache', 'pinned-fetch', 'entitlements', 'webhook-request', 'org']) {
    Object.assign(globalThis, await load(name))
  }
  const { webhookConnection } = await load('webhook-content')
  Object.assign(globalThis, { webhookConnection, instanceKind: row => row.kind })
  webhooks = await load('webhooks')
  Object.assign(globalThis, webhooks, { sendSoon: id => sent.push(id) })
  settings = await load('webhook-settings')
  plans = await import('../../cloud/src/plans.ts')
  sql = await globalThis.appDb()

  server = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => body += chunk)
    req.on('end', () => {
      received.push({ headers: req.headers, body: JSON.parse(body) })
      res.writeHead(answer).end()
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  endpoint = `http://127.0.0.1:${server.address().port}/hook/secret-path`
})

after(async () => {
  if (!url) return
  server?.close()
  await sql?.end()
  await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`)
  await admin.end()
})

beforeEach(async () => {
  if (!url) return
  received = []; registered = []; sent = []; readable = true; answer = 200; linkBlocker = undefined
  await sql`DELETE FROM app.instances`
  await sql`DELETE FROM app.organizations`
  await sql`DELETE FROM app.users`
  ;[{ id: ids.org }] = await sql`INSERT INTO app.organizations (name) VALUES ('Acme') RETURNING id`
  for (const name of ['sam', 'kim']) {
    ;[{ id: ids[name] }] = await sql`INSERT INTO app.users (email, password_hash) VALUES (${`${name}@example.com`}, 'x') RETURNING id`
    await sql`INSERT INTO app.memberships (org, user_id, role) VALUES (${ids.org}, ${ids[name]}, 'admin')`
  }
  ;[instance] = await sql`
    INSERT INTO app.instances (org, created_by, kind, name) VALUES (${ids.org}, ${ids.sam}, 'whatsapp', ${randomUUID()}) RETURNING *`
  actor = who => ({ user: { id: ids[who] }, org: { id: ids.org }, role: 'admin' })
})

const create = (input = {}) => settings.createWebhook(instance, actor('sam'), settings.webhookCreateSchema.parse({ url: endpoint, ...input }))
const update = (id, patch, who = 'sam') => settings.updateWebhook(instance, actor(who), id, settings.webhookPatchSchema.parse(patch))
const row = async id => (await sql`SELECT * FROM app.webhooks WHERE id = ${id}`)[0]
const longAgo = id => sql`UPDATE app.webhooks SET starts_at = now() - interval '2 days' WHERE id = ${id}`
const isFresh = async id => Date.now() - Date.parse((await row(id)).starts_at) < 60_000
const queue = (id, key) => webhooks.queueWebhookEvents(id, [{
  type: 'message.received', key, source: 'a@g.us', messageId: key, occurredAt: new Date().toISOString(),
}])
const statuses = async id => (await sql`SELECT status FROM app.webhook_deliveries WHERE webhook = ${id} ORDER BY event_key`).map(d => d.status)
const status = code => error => error.statusCode === code

test('creating answers the signing secret once and never the header value', options, async () => {
  const { webhook, secret } = await create({ header: { name: 'X-Key', value: 'k-value' } })
  assert.match(secret, /^whsec_/)
  assert.deepEqual(registered, [instance.id])
  const listed = await settings.listWebhooks(instance)
  assert.equal(listed.included, true)
  assert.equal(listed.webhooks[0].headerName, 'X-Key')
  assert.equal(webhook.withinPlan, true)
  assert.ok(!JSON.stringify([listed, webhook]).includes('k-value'))
  assert.ok(!JSON.stringify([listed, webhook]).includes(secret))
})

test('file links: off by default, up to 24 hours, refused where the server cannot make them', options, async () => {
  const { webhook } = await create()
  assert.equal(webhook.fileUrlHours, null)
  assert.equal((await update(webhook.id, { fileUrlHours: 6 })).fileUrlHours, 6)
  assert.equal((await update(webhook.id, { textOnly: true })).fileUrlHours, 6)
  assert.throws(() => settings.webhookPatchSchema.parse({ fileUrlHours: 25 }))
  linkBlocker = 'NUXT_PUBLIC_APP_URL'
  await assert.rejects(create({ fileUrlHours: 1 }), status(422))
  assert.equal((await update(webhook.id, { fileUrlHours: null })).fileUrlHours, null)
  assert.equal((await settings.listWebhooks(instance)).fileLinks, false)
})

test('refuses bad input', options, async () => {
  await assert.rejects(create({ url: 'ftp://example.com' }), status(422))
  await assert.rejects(create({ header: { name: 'Host', value: 'x' } }), status(422))
  await assert.rejects(create({ header: { name: 'X-Key' } }), status(422))
  assert.throws(() => settings.webhookCreateSchema.parse({ url: endpoint, sources: [] }))
  readable = false
  await assert.rejects(create(), status(422))
  assert.equal((await sql`SELECT 1 FROM app.webhooks`).length, 0)
})

test('stops at 20 on one connection, also when they race', options, async () => {
  const results = await Promise.allSettled(Array.from({ length: 23 }, () => create()))
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 20)
})

test('another connection\'s webhook is not found', options, async () => {
  const { webhook } = await create()
  const other = { ...instance, id: 'other' }
  await assert.rejects(settings.updateWebhook(other, actor('sam'), webhook.id, { textOnly: true }), status(404))
  await assert.rejects(settings.deleteWebhook(other, webhook.id), status(404))
  await assert.rejects(settings.rotateWebhookSecret(other, webhook.id), status(404))
  await assert.rejects(settings.testWebhook(other, webhook.id), status(404))
  await assert.rejects(settings.listWebhookDeliveries(other, webhook.id), status(404))
  assert.ok(await row(webhook.id))
})

test('a stored header value does not follow the webhook to another address', options, async () => {
  const { webhook } = await create({ header: { name: 'X-Key', value: 'k-value' } })
  const elsewhere = endpoint.replace('127.0.0.1', 'localhost')
  await assert.rejects(update(webhook.id, { url: elsewhere }, 'kim'), status(422))
  await assert.rejects(update(webhook.id, { url: elsewhere, header: { name: 'X-Other' } }, 'kim'), status(422))
  assert.equal((await row(webhook.id)).url, endpoint)
  // Another path on the same server keeps it; so does renaming the header.
  await update(webhook.id, { url: `${endpoint}2`, header: { name: 'X-New' } })
  assert.equal((await row(webhook.id)).header_value, 'k-value')
  await update(webhook.id, { url: elsewhere, header: null })
  assert.equal((await row(webhook.id)).header_value, undefined)
})

test('pausing gives up what is queued; turning on starts from now, under whoever did it', options, async () => {
  const { webhook } = await create()
  await longAgo(webhook.id)
  await queue(webhook.id, 'm1')
  await sql`UPDATE app.webhooks SET lease_id = 'run', lease_until = now() + interval '1 minute' WHERE id = ${webhook.id}`
  assert.equal((await update(webhook.id, { status: 'paused' })).statusReason, 'user')
  assert.deepEqual(await statuses(webhook.id), ['failed'])
  assert.equal((await row(webhook.id)).lease_id, undefined)
  assert.equal(await isFresh(webhook.id), false)

  registered = []
  const resumed = await update(webhook.id, { status: 'active' }, 'kim')
  assert.equal(resumed.status, 'active')
  assert.equal(resumed.statusReason, undefined)
  assert.equal(await isFresh(webhook.id), true)
  assert.equal((await row(webhook.id)).created_by, ids.kim)
  assert.deepEqual(registered, [instance.id])
})

test('more chats start from now; fewer chats and other edits change nothing about when', options, async () => {
  const { webhook } = await create({ sources: ['a@g.us', 'b@g.us'] })
  await longAgo(webhook.id)
  await update(webhook.id, { sources: ['a@g.us'], textOnly: true, includeText: false })
  assert.equal(await isFresh(webhook.id), false)
  await update(webhook.id, { sources: ['a@g.us', 'c@g.us'] })
  assert.equal(await isFresh(webhook.id), true)
  await longAgo(webhook.id)
  await update(webhook.id, { sources: null })
  assert.equal(await isFresh(webhook.id), true)
  await longAgo(webhook.id)
  await update(webhook.id, { sources: ['a@g.us'] })
  assert.equal(await isFresh(webhook.id), false)
})

test('a new address retries what was waiting at once', options, async () => {
  const { webhook } = await create()
  await queue(webhook.id, 'm1')
  await sql`UPDATE app.webhook_deliveries SET next_attempt_at = now() + interval '6 hours'`
  await sql`UPDATE app.webhooks SET failing_since = now()`
  sent = []
  assert.equal((await update(webhook.id, { url: `${endpoint}2` })).failingSince, undefined)
  const [{ due }] = await sql`SELECT next_attempt_at <= now() AS due FROM app.webhook_deliveries`
  assert.equal(due, true)
  assert.deepEqual(sent, [webhook.id])
})

test('a test posts a sample, signed, and says what came back', options, async () => {
  const { webhook } = await create({ includeText: false, header: { name: 'X-Key', value: 'k-value' } })
  await update(webhook.id, { status: 'paused' })
  assert.deepEqual(await settings.testWebhook(instance, webhook.id), { ok: true, status: 200, error: undefined })
  assert.equal(received[0].body.type, 'webhook.test')
  assert.equal(received[0].body.message.text, undefined)
  assert.deepEqual(received[0].body.connection, { id: instance.id, type: 'whatsapp' }, 'an unnamed connection has no name')
  assert.equal(received[0].headers['x-key'], 'k-value')
  assert.ok(received[0].headers['webhook-signature'])
  await assert.rejects(settings.testWebhook(instance, webhook.id), status(429))
  assert.deepEqual(await settings.listWebhookDeliveries(instance, webhook.id), [])

  answer = 404
  const { webhook: second } = await create()
  assert.equal((await settings.testWebhook(instance, second.id)).ok, false)
})

test('Free may not have webhooks; Pro may; a lapse stops them and an upgrade starts from new messages', options, async () => {
  const plan = async (stripe) => {
    await sql`UPDATE app.organizations SET subscription_status = ${stripe} WHERE id = ${ids.org}`
    await plans.applyPlanEntitlements(sql, ids.org)
  }
  await plan(null)
  assert.equal((await settings.listWebhooks(instance)).included, false)
  await assert.rejects(create(), error => error.statusCode === 402 && error.data.code === 'plan_limit')

  await plan('active')
  const { webhook } = await create()
  await longAgo(webhook.id)
  await queue(webhook.id, 'm1')
  // On Pro the minute pass leaves it alone.
  await webhooks.restartLapsedWebhooks()
  assert.equal(await isFresh(webhook.id), false)
  assert.deepEqual(await statuses(webhook.id), ['pending'])

  await plan('canceled')
  assert.equal((await settings.listWebhooks(instance)).webhooks[0].withinPlan, false)
  await webhooks.restartLapsedWebhooks()
  assert.deepEqual(await statuses(webhook.id), ['failed'])
  await assert.rejects(settings.testWebhook(instance, webhook.id), status(402))
  await update(webhook.id, { status: 'paused' })
  await assert.rejects(update(webhook.id, { status: 'active' }), status(402))
  await sql`UPDATE app.webhooks SET status = 'active', status_reason = NULL`

  await plan('active')
  assert.equal(await isFresh(webhook.id), true)
  assert.equal((await settings.listWebhooks(instance)).webhooks[0].withinPlan, true)
})

test('new organizations are born without webhooks', options, async () => {
  await plans.writeEntitlementDefaults(sql)
  const [defaults] = await sql`SELECT max_webhooks FROM app.entitlement_defaults`
  assert.equal(defaults.max_webhooks, 0)
})
