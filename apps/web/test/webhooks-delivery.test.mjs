/**
 * The webhook queue against a real Postgres and a real HTTP endpoint: leases,
 * retries, and every way a send must stop. Needs TEST_DATABASE_URL, a role that
 * may CREATE DATABASE; skipped without it.
 *
 * The modules under test use Nitro's auto-imports, so what they call by bare
 * name is put on globalThis: the real thing, except message content (WhatsApp's
 * own database) and mail.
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
let admin
let sql
let server
let endpoint
let webhooks
let request
let received = []
let answer = () => ({ status: 200 })
let mails = []
let managers = ['admin@example.com']
let missing = new Set()
let onRead
let attachments = []
let budget
let files
let config
const ids = {}

before(async () => {
  if (!url) return
  admin = postgres(url, { max: 1, onnotice: () => {} })
  await admin.unsafe(`CREATE DATABASE ${database}`)
  const target = new URL(url)
  target.pathname = `/${database}`

  config = { databaseUrl: target.href, allowPrivateTargets: true, mediaUrlSecret: 'test', public: { appUrl: 'https://app.example.com/' } }
  const { APP_MIGRATIONS } = await import('../server/db/migrations.ts')
  Object.assign(globalThis, {
    APP_MIGRATIONS,
    useRuntimeConfig: () => config,
    createError: input => Object.assign(new Error(input.statusMessage ?? input.message), input),
    deploymentEvolutionServers: () => [],
    deploymentTelegramBridges: () => [],
    PRIMARY_BACKEND: 'default',
  })
  const rules = await import('../server/utils/webhook-rules.ts')
  const deadline = await import('../server/utils/deadline.ts')
  const guard = await import('../server/utils/net-guard.ts')
  const appDb = await import('../server/utils/app-db.ts')
  const org = await import('../server/utils/org.ts')
  Object.assign(globalThis, { ...rules, ...deadline, ...guard, ...appDb })
  Object.assign(globalThis, { managesInstance: org.managesInstance, authorizesInstance: org.authorizesInstance })
  Object.assign(globalThis, await import('../server/utils/pinned-fetch.ts'))
  const { webhookConnection } = await import('../server/utils/webhook-content.ts')
  Object.assign(globalThis, { webhookConnection, instanceKind: row => row.kind })
  request = await import('../server/utils/webhook-request.ts')
  Object.assign(globalThis, request, {
    managerEmails: async () => managers,
    emailBrand: () => ({ appUrl: 'https://app.example.com', hosted: false }),
    sendAppEmail: async (mail) => { mails.push(mail); return true },
    readWebhookContent: async (instance, deliveries) => {
      await onRead?.()
      return new Map(deliveries.filter(d => !missing.has(d.message_id)).map(d => [d.id, {
        plainText: true,
        chat: { id: d.source, name: 'Invoices', type: 'group' },
        message: { id: d.message_id, text: `text of ${d.message_id}`, attachments },
      }]))
    },
  })
  for (const name of ['sealed-ref', 'redact', 'media', 'webhook-files']) Object.assign(globalThis, await import(`../server/utils/${name}.ts`))
  Object.assign(globalThis, { hostedMode: () => false, takeMcpBudget: async () => budget })
  files = await import('../server/utils/webhook-files.ts')
  webhooks = await import('../server/utils/webhooks.ts')
  globalThis.webhookStanding = webhooks.webhookStanding
  sql = await appDb.appDb()

  server = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => body += chunk)
    req.on('end', async () => {
      received.push({ headers: req.headers, body, path: req.url })
      const { status, headers = {} } = await answer(received.length)
      res.writeHead(status, headers).end('ok')
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  endpoint = `http://127.0.0.1:${server.address().port}/webhook/secret-path`
})

after(async () => {
  if (!url) return
  server?.close()
  server?.closeAllConnections()
  await sql?.end()
  await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`)
  await admin.end()
})

beforeEach(async () => {
  if (!url) return
  received = []; mails = []; missing = new Set(); onRead = undefined; attachments = []; budget = undefined
  answer = () => ({ status: 200 })
  await sql`DELETE FROM app.instances`
  await sql`DELETE FROM app.organizations`
  await sql`DELETE FROM app.users`
  ;[{ id: ids.org }] = await sql`INSERT INTO app.organizations (name) VALUES ('Acme') RETURNING id`
  ;[{ id: ids.user }] = await sql`INSERT INTO app.users (email, password_hash) VALUES ('sam@example.com', 'x') RETURNING id`
  await sql`INSERT INTO app.memberships (org, user_id, role) VALUES (${ids.org}, ${ids.user}, 'admin')`
  ;[{ id: ids.instance }] = await sql`
    INSERT INTO app.instances (org, created_by, kind, name, label) VALUES (${ids.org}, ${ids.user}, 'whatsapp', ${randomUUID()}, 'Sales') RETURNING id`
})

async function webhook(values = {}) {
  const [row] = await sql`
    INSERT INTO app.webhooks ${sql({
      instance: ids.instance, created_by: ids.user, url: endpoint,
      signing_secret: `whsec_${Buffer.from('not-a-real-secret-only-for-tests').toString('base64')}`, ...values,
    })} RETURNING *`
  return row
}
const events = (...names) => names.map(name => ({
  type: 'message.received', key: name, source: 'a@g.us', messageId: name, occurredAt: new Date().toISOString(),
}))
const rows = id => sql`SELECT * FROM app.webhook_deliveries WHERE webhook = ${id} ORDER BY event_key`
const reload = async id => (await sql`SELECT * FROM app.webhooks WHERE id = ${id}`)[0]

test('sends each event once, signed, with the custom header; queueing again adds nothing', options, async () => {
  const hook = await webhook({ header_name: 'X-Key', header_value: 'k1' })
  assert.equal(await webhooks.queueWebhookEvents(hook.id, events('m1', 'm2')), 2)
  assert.equal(await webhooks.queueWebhookEvents(hook.id, events('m2')), 0)
  assert.deepEqual(await webhooks.deliverWebhook(hook.id), { delivered: 2, failed: 0 })
  assert.equal(await webhooks.queueWebhookEvents(hook.id, events('m1')), 0)
  assert.deepEqual(await webhooks.deliverWebhook(hook.id), { delivered: 0, failed: 0 })

  assert.equal(received.length, 2)
  const [first] = received
  const payload = JSON.parse(first.body)
  assert.equal(first.headers['x-key'], 'k1')
  assert.equal(first.headers['webhook-id'], payload.id)
  assert.deepEqual(payload.connection, { id: ids.instance, type: 'whatsapp', name: 'Sales' })
  const at = new Date(Number(first.headers['webhook-timestamp']) * 1000)
  assert.equal(first.headers['webhook-signature'], signatureHeaders(hook.signing_secret, payload.id, first.body, at)['webhook-signature'])
  assert.equal((await reload(hook.id)).lease_id, undefined)
})

test('two replicas never both send', options, async () => {
  const hook = await webhook()
  await webhooks.queueWebhookEvents(hook.id, events('m1', 'm2', 'm3'))
  const results = await Promise.all([webhooks.deliverWebhook(hook.id), webhooks.deliverWebhook(hook.id), webhooks.deliverDueWebhooks()])
  assert.equal(results.reduce((sum, r) => sum + r.delivered, 0), 3)
  assert.equal(received.length, 3)
})

test('what is queued while a send is running goes out without waiting for the next pass', options, async () => {
  const hook = await webhook()
  await webhooks.queueWebhookEvents(hook.id, events('m1'))
  answer = async (n) => {
    if (n === 1) {
      await webhooks.queueWebhookEvents(hook.id, events('m2'))
      webhooks.sendSoon(hook.id)
    }
    return { status: 200 }
  }
  webhooks.sendSoon(hook.id)
  webhooks.sendSoon(hook.id)
  for (let i = 0; i < 100 && (await rows(hook.id)).some(row => row.status !== 'delivered'); i++) await new Promise(r => setTimeout(r, 20))
  await new Promise(r => setTimeout(r, 200))
  assert.deepEqual(received.map(r => JSON.parse(r.body).message.id), ['m1', 'm2'])
})

test('a failure waits, a run gives up on a dead endpoint, and recovery sends everything', options, async () => {
  const hook = await webhook()
  answer = () => ({ status: 503 })
  await webhooks.queueWebhookEvents(hook.id, events('m1', 'm2', 'm3', 'm4', 'm5'))
  await webhooks.deliverWebhook(hook.id)
  assert.equal(received.length, 3)
  const failed = (await rows(hook.id)).filter(row => row.attempts === 1)
  assert.equal(failed.length, 3)
  assert.ok(failed.every(row => row.status === 'pending' && row.last_status === 503 && Date.parse(row.next_attempt_at) > Date.now() + 50_000))
  assert.ok((await reload(hook.id)).failing_since)

  const firstIds = received.map(r => r.headers['webhook-id'])
  received = []
  answer = () => ({ status: 200 })
  // m4 and m5 are due; their success brings the three waiting ones forward.
  await webhooks.deliverDueWebhooks()
  assert.equal(received.length, 5)
  assert.ok(firstIds.every(id => received.some(r => r.headers['webhook-id'] === id)), 'a retry keeps its id')
  assert.equal((await reload(hook.id)).failing_since, undefined)
})

test('a day of failures turns it off and mails once; 410 does at once', options, async () => {
  const hook = await webhook({ failing_since: new Date(Date.now() - 23 * 3_600_000) })
  answer = () => ({ status: 500 })
  await webhooks.queueWebhookEvents(hook.id, events('m1', 'm2'))
  await webhooks.deliverWebhook(hook.id)
  await webhooks.deliverWebhook(hook.id)
  assert.equal(received.length, 1)
  assert.deepEqual([(await reload(hook.id)).status, (await reload(hook.id)).status_reason], ['disabled', 'failing'])
  assert.ok((await rows(hook.id)).every(row => row.status === 'failed'))
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(mails.length, 1)
  assert.ok(!mails[0].text.includes('secret-path'), 'the mail must not carry the URL path')

  const other = await webhook()
  answer = () => ({ status: 410 })
  await webhooks.queueWebhookEvents(other.id, events('m1'))
  await webhooks.deliverWebhook(other.id)
  assert.equal((await reload(other.id)).status_reason, 'gone')
})

test('413 gives up on that event alone', options, async () => {
  const hook = await webhook()
  answer = n => ({ status: n === 1 ? 413 : 200 })
  await webhooks.queueWebhookEvents(hook.id, events('m1', 'm2'))
  await webhooks.deliverWebhook(hook.id)
  assert.deepEqual((await rows(hook.id)).map(row => row.status).sort(), ['delivered', 'failed'])
  assert.equal((await reload(hook.id)).failing_since, undefined)
})

test('redirects are not followed', options, async () => {
  const hook = await webhook()
  answer = () => ({ status: 302, headers: { location: endpoint } })
  await webhooks.queueWebhookEvents(hook.id, events('m1'))
  await webhooks.deliverWebhook(hook.id)
  assert.equal(received.length, 1)
  assert.equal((await rows(hook.id))[0].last_status, 302)
})

test('pausing, or taking a chat off the list, stops the next message', options, async () => {
  const hook = await webhook()
  answer = async () => {
    await sql`UPDATE app.webhooks SET status = 'paused', status_reason = 'user' WHERE id = ${hook.id}`
    return { status: 200 }
  }
  await webhooks.queueWebhookEvents(hook.id, events('m1', 'm2'))
  await webhooks.deliverWebhook(hook.id)
  assert.equal(received.length, 1)

  received = []
  const chosen = await webhook({ sources: ['a@g.us'] })
  await webhooks.queueWebhookEvents(chosen.id, events('m1'))
  await sql`UPDATE app.webhooks SET sources = ARRAY['b@g.us'] WHERE id = ${chosen.id}`
  await webhooks.deliverWebhook(chosen.id)
  assert.equal(received.length, 0)
  assert.equal((await rows(chosen.id))[0].status, 'skipped')
})

test('a creator who no longer manages the connection stops it', options, async () => {
  const hook = await webhook()
  await sql`UPDATE app.memberships SET role = 'member' WHERE user_id = ${ids.user}`
  await webhooks.queueWebhookEvents(hook.id, events('m1'))
  await webhooks.deliverWebhook(hook.id)
  assert.equal(received.length, 0)
  assert.deepEqual([(await reload(hook.id)).status, (await reload(hook.id)).status_reason], ['paused', 'creator_lost_access'])

  // A member who created the connection and is assigned to it does manage it.
  const kept = await webhook()
  await sql`INSERT INTO app.instance_assignments (instance, user_id) VALUES (${ids.instance}, ${ids.user})`
  await webhooks.queueWebhookEvents(kept.id, events('m1'))
  assert.equal((await webhooks.deliverWebhook(kept.id)).delivered, 1)
})

test('plan limit: the oldest ones send, the rest wait untouched', options, async () => {
  const first = await webhook({ created: new Date(Date.now() - 60_000) })
  const second = await webhook()
  await sql`UPDATE app.organizations SET max_webhooks = 1 WHERE id = ${ids.org}`
  for (const hook of [first, second]) await webhooks.queueWebhookEvents(hook.id, events('m1'))
  await webhooks.deliverDueWebhooks()
  await webhooks.deliverWebhook(second.id)
  assert.equal(received.length, 1)
  assert.equal((await rows(second.id))[0].status, 'pending')
  assert.equal((await reload(second.id)).status, 'active')
  await sql`UPDATE app.organizations SET max_webhooks = NULL WHERE id = ${ids.org}`
  await webhooks.deliverDueWebhooks()
  assert.equal(received.length, 2)
})

test('messages that could not be read stay queued, uncounted; a deleted one is skipped', options, async () => {
  const hook = await webhook()
  await webhooks.queueWebhookEvents(hook.id, events('m1', 'm2'))
  onRead = () => { throw new Error('message database down') }
  await assert.rejects(webhooks.deliverWebhook(hook.id))
  assert.ok((await rows(hook.id)).every(row => row.status === 'pending' && row.attempts === 0))
  assert.equal((await reload(hook.id)).lease_id, undefined, 'lease released')

  onRead = undefined
  missing = new Set(['m1'])
  await webhooks.deliverWebhook(hook.id)
  assert.deepEqual((await rows(hook.id)).map(row => row.status), ['skipped', 'delivered'])
})

test('addresses: private refused without the opt-out, our own database always', options, async () => {
  const target = { url: endpoint, signing_secret: 'whsec_AAAA' }
  const config = useRuntimeConfig()
  config.allowPrivateTargets = false
  try {
    assert.deepEqual(await request.postWebhook(target, 'evt', '{}'), { error: 'refused_address' })
    assert.deepEqual(await request.postWebhook({ ...target, url: 'https://127.0.0.1/' }, 'evt', '{}'), { error: 'refused_address' })
  }
  finally {
    config.allowPrivateTargets = true
  }
  const own = new URL(config.databaseUrl)
  assert.deepEqual(await request.postWebhook({ ...target, url: `http://${own.hostname}:${own.port || 5432}/` }, 'evt', '{}'), { error: 'refused_address' })
  assert.deepEqual(await request.postWebhook({ ...target, url: 'http://127.0.0.1:1/' }, 'evt', '{}'), { error: 'unreachable' })
  assert.equal(received.length, 0)
})

test('prune: expires what is past its retries and drops old rows', options, async () => {
  const hook = await webhook()
  await webhooks.queueWebhookEvents(hook.id, events('new', 'old', 'stale'))
  await sql`UPDATE app.webhook_deliveries SET created = now() - interval '26 hours' WHERE event_key = 'stale'`
  await sql`UPDATE app.webhook_deliveries SET created = now() - interval '8 days' WHERE event_key = 'old'`
  await webhooks.pruneWebhookDeliveries()
  assert.deepEqual((await rows(hook.id)).map(row => [row.event_key, row.status]), [['new', 'pending'], ['stale', 'failed']])
})

/** Send one message with a file and answer its payload's attachment and the link's sealed part. */
async function sendFile(values, file = { type: 'document', name: 'a.pdf', size: 1000 }) {
  attachments = [file]
  const hook = await webhook(values)
  await webhooks.queueWebhookEvents(hook.id, events('m1'))
  await webhooks.deliverWebhook(hook.id)
  const [attachment] = JSON.parse(received.at(-1).body).message.attachments
  return { hook, attachment, blob: attachment.url?.split('/').pop() }
}
const none = () => undefined
const refuses = code => error => error.statusCode === code

test('file links: only when asked for, and not for a file over the limit', options, async () => {
  assert.deepEqual((await sendFile()).attachment, { type: 'document', name: 'a.pdf', size: 1000 })
  assert.equal((await sendFile({ file_url_hours: 1 }, { type: 'video', size: 90_000_000 })).attachment.url, undefined)

  const { attachment, blob } = await sendFile({ file_url_hours: 3, include_text: false })
  assert.ok(attachment.url.startsWith('https://app.example.com/mcp-media/webhook/'))
  assert.equal(attachment.name, undefined)
  const hours = (Date.parse(attachment.urlExpiresAt) - Date.now()) / 3_600_000
  assert.ok(hours > 2.9 && hours <= 3)
  const target = await files.resolveWebhookFile(blob, none)
  assert.deepEqual([target.instance.id, target.chat, target.messageId], [ids.instance, 'a@g.us', 'm1'])
})

test('file links: expired is 410; made up, or sealed for something else, is 404', options, async () => {
  const { blob } = await sendFile({ file_url_hours: 1 })
  await assert.rejects(files.resolveWebhookFile(blob, none, Date.now() + 3_601_000), refuses(410))
  await assert.rejects(files.resolveWebhookFile(`${blob.slice(0, -4)}AAAA`, none), refuses(404))
  await assert.rejects(files.resolveWebhookFile(undefined, none), refuses(404))
  const other = sealRef('automata:media-url:v1', { v: 1, d: 'x', h: false, e: 9e9 })
  await assert.rejects(files.resolveWebhookFile(other, none), refuses(404))
  budget = { retryAfterMs: 4000 }
  await assert.rejects(files.resolveWebhookFile(blob, none), error => error.statusCode === 429 && error.retryAfter === 4)
})

test('file links: a webhook with a header needs it on the download too, also once removed', options, async () => {
  const { hook, blob } = await sendFile({ file_url_hours: 1, header_name: 'X-Key', header_value: 'k1' })
  const sends = value => name => name === 'X-Key' ? value : undefined
  await assert.rejects(files.resolveWebhookFile(blob, none), refuses(401))
  await assert.rejects(files.resolveWebhookFile(blob, sends('k2')), refuses(401))
  assert.ok(await files.resolveWebhookFile(blob, sends('k1')))
  await sql`UPDATE app.webhooks SET header_name = NULL, header_value = NULL WHERE id = ${hook.id}`
  await assert.rejects(files.resolveWebhookFile(blob, sends('k1')), refuses(401))
})

test('file links stop with whatever stops the webhook', options, async () => {
  const { hook, blob } = await sendFile({ file_url_hours: 1 })
  const stopped = async (why) => await assert.rejects(files.resolveWebhookFile(blob, none), refuses(404), why)

  await sql`UPDATE app.webhooks SET file_url_hours = NULL`
  await stopped('option off')
  await sql`UPDATE app.webhooks SET file_url_hours = 1, sources = ${['b@g.us']}`
  await stopped('chat no longer chosen')
  await sql`UPDATE app.webhooks SET sources = NULL`
  assert.ok(await files.resolveWebhookFile(blob, none))
  await sql`UPDATE app.memberships SET role = 'member'`
  await stopped('creator no longer manages')
  await sql`UPDATE app.memberships SET role = 'admin'`
  await sql`UPDATE app.organizations SET max_webhooks = 0`
  await stopped('plan')
  await sql`UPDATE app.organizations SET max_webhooks = NULL`
  assert.ok(await files.resolveWebhookFile(blob, none))
  await sql`DELETE FROM app.webhooks WHERE id = ${hook.id}`
  await stopped('deleted')
})
