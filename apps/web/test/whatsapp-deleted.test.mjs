/**
 * Messages deleted for everyone, against a real Postgres playing Evolution's:
 * left out of reads and counted, never found by a search, and their content
 * withheld even where the row still holds it. Needs TEST_DATABASE_URL, a role
 * that may CREATE DATABASE; skipped without it.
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
    if (specifier.startsWith('.') && !context.parentURL?.includes('/node_modules/') && !/\.[a-z]+$/.test(specifier)) return next(`${specifier}.ts`, context)
    return next(specifier, context)
  },
})

const database = `deleted_test_${randomUUID().slice(0, 8)}`
const LID = '7997@lid'
const PHONE = '12025550123@s.whatsapp.net'
const T0 = 1_798_000_000
const instance = { id: 'c1', kind: 'whatsapp', name: 'wa', instance_id: 'evo1' }
let admin, sql, db, chats, media

before(async () => {
  if (!url) return
  admin = postgres(url, { max: 1, onnotice: () => {} })
  await admin.unsafe(`CREATE DATABASE ${database}`)
  const target = new URL(url)
  target.pathname = `/${database}`
  sql = postgres(target.href, { max: 1, onnotice: () => {} })
  await sql.unsafe(`
    CREATE TABLE "Message" (id text PRIMARY KEY DEFAULT gen_random_uuid()::text, key jsonb NOT NULL,
      "pushName" varchar(100), "messageType" varchar(100) NOT NULL, message jsonb NOT NULL, "contextInfo" jsonb,
      "messageTimestamp" integer NOT NULL, "instanceId" text NOT NULL, status varchar(30));
  `)

  const config = { evolutionDatabaseUrl: target.href, allowPrivateTargets: true, public: {} }
  Object.assign(globalThis, {
    useRuntimeConfig: () => config,
    createError: input => Object.assign(new Error(input.statusMessage ?? input.message), input),
    deploymentEvolutionServers: () => [],
    deploymentTelegramBridges: () => [],
    evolutionPlacement: () => ({ ours: true }),
    PRIMARY_BACKEND: 'default',
    instanceKind: row => row.kind,
    lidLinks: async () => ({ available: true, unlinkedLids: 0 }),
    expandChat: (_scope, _links, jid) => ({ jids: [jid], outOfScope: 0 }),
  })
  const load = name => import(`../server/utils/${name}.ts`)
  for (const name of ['deadline', 'net-guard', 'lookup-cache', 'keyed-resource', 'search-terms', 'pg-pool', 'media', 'evolution-db', 'chats']) {
    Object.assign(globalThis, await load(name))
  }
  db = await load('evolution-db')
  chats = await load('chats')
  media = await load('whatsapp-media')
})

after(async () => {
  if (!url) return
  await closeKeyedPool('evo:default')
  await closeKeyedPool('evo:default:webhooks')
  await sql.end()
  await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`)
  await admin.end()
})

beforeEach(async () => {
  if (url) await sql`DELETE FROM "Message"`
})

async function store(id, { at = 0, jid = LID, text = `text of ${id}`, message, status = null, key = {}, pushName = 'Maria', type = 'conversation' } = {}) {
  await sql`INSERT INTO "Message" ${sql({
    key: sql.json({ id, remoteJid: jid, fromMe: false, ...key }), pushName, messageType: type,
    message: sql.json(message ?? { conversation: text }), contextInfo: sql.json({ mentionedJid: ['555@lid'] }),
    messageTimestamp: T0 + at, instanceId: 'evo1', status,
  })}`
}
/** A row wiped by automata-whatsapp-server 3.6.12+. */
const wiped = { message: { deleted: true }, status: 'DELETED', key: { deleted: true } }
/** One deleted before that: marked, content still there. */
const unwiped = { status: 'DELETED', key: { deleted: true } }

const page = (extra = {}) => db.listMessagesPage(instance, { jids: [LID], limit: 10, page: 1, ...extra })
const idsOf = records => records.map(record => record.key.id)

test('a read leaves deleted messages out and counts them apart from the total', options, async () => {
  await store('a', { at: 1 })
  await store('b', { at: 2, ...wiped })
  await store('c', { at: 3, ...unwiped })
  await store('d', { at: 4, key: { deleted: true } })
  await store('e', { at: 5, status: 'READ' })
  const read = await page()
  assert.deepEqual(idsOf(read.records), ['e', 'a'])
  assert.equal(read.total, 2)
  assert.equal(read.deletedExcluded, 3)
  assert.equal(read.hasMore, false)
})

test('nothing deleted means no count at all', options, async () => {
  await store('a')
  assert.equal('deletedExcluded' in await page(), false)
})

test('pages are cut from what is left, not from the deleted rows', options, async () => {
  for (let n = 1; n <= 6; n++) await store(`m${n}`, { at: n, ...(n % 2 === 0 && unwiped) })
  const first = await page({ limit: 2 })
  assert.deepEqual(idsOf(first.records), ['m5', 'm3'])
  assert.equal(first.hasMore, true)
  const second = await page({ limit: 2, page: 2 })
  assert.deepEqual(idsOf(second.records), ['m1'])
  assert.equal(second.hasMore, false)
})

test('a range holding only deleted messages says so, and a poll past it stays empty', options, async () => {
  await store('a', { at: 1, ...wiped })
  await store('a', { at: 1, jid: PHONE, ...wiped })
  await store('b', { at: 2, ...unwiped })
  const read = await page({ jids: [LID, PHONE] })
  assert.deepEqual(read.records, [])
  assert.equal(read.deletedExcluded, 2)
  assert.equal((await page({ after: { ts: T0 + 2, id: 'b' } })).deletedExcluded, undefined)
})

test('a poll skips deleted messages and counts them', options, async () => {
  await store('a', { at: 1 })
  await store('b', { at: 2, ...unwiped })
  await store('c', { at: 3 })
  const read = await page({ after: { ts: T0 + 1, id: 'a' } })
  assert.deepEqual(idsOf(read.records), ['c'])
  assert.equal(read.deletedExcluded, 1)
})

test('one deleted copy of a message deletes the others, however well they are named', options, async () => {
  await store('a', { jid: LID, pushName: '7997', ...wiped })
  await store('a', { jid: PHONE, pushName: 'Maria' })
  const read = await page({ jids: [LID, PHONE] })
  assert.deepEqual(read.records, [])
  assert.equal(read.deletedExcluded, 1)
  const [placeholder] = (await page({ jids: [LID, PHONE], includeDeleted: true })).records
  assert.equal(placeholder.deleted, true)
  assert.equal(placeholder.message, null)
})

test('placeholders say when and who, and nothing of what was there', options, async () => {
  await store('a', { at: 1, ...unwiped, type: 'imageMessage', message: { imageMessage: { mediaKey: 'a2V5', directPath: '/v/x', caption: 'secret' } } })
  await store('b', { at: 2 })
  const quiet = console.error
  console.error = () => {}
  const read = await chats.listMessages(instance, [LID], { includeDeleted: true }).finally(() => { console.error = quiet })
  assert.equal(read.total, 2)
  assert.equal('deletedExcluded' in read, false)
  const [kept, deleted] = JSON.parse(JSON.stringify(read.messages))
  assert.equal(kept.text, 'text of b')
  assert.equal('deleted' in kept, false)
  assert.equal(deleted.deleted, true)
  assert.equal(deleted.id, 'a')
  assert.ok(deleted.timestamp)
  assert.equal('text' in deleted || 'hasMedia' in deleted, false)
  assert.doesNotMatch(JSON.stringify(read.messages), /secret/)
})

test('a search never finds a deleted message', options, async () => {
  await store('a', { at: 1, text: 'invoice one' })
  await store('b', { at: 2, text: 'invoice two', ...unwiped })
  await store('c', { at: 3, text: 'invoice three', key: { deleted: true } })
  const found = await db.searchMessages(instance, { terms: ['invoice'], limit: 10 })
  assert.deepEqual(found.hits.map(hit => hit.id), ['a'])
})

test('the dashboard keeps them, marked and empty, and its search does not', options, async () => {
  await store('a', { at: 1, text: 'invoice one' })
  await store('b', { at: 2, text: 'invoice two', ...unwiped })
  const all = await db.listAccountMessagesPage(instance, { limit: 10, page: 1 })
  assert.deepEqual(all.records.map(r => [r.key.id, r.deleted, r.message === null]), [['b', true, true], ['a', false, false]])
  const found = await db.listAccountMessagesPage(instance, { limit: 10, page: 1, terms: ['invoice'] })
  assert.deepEqual(idsOf(found.records), ['a'])
})

test('a deleted message is refused to downloads and forwards, and marked for webhooks', options, async () => {
  await store('a', unwiped)
  await store('b')
  const auth = { kind: 'whatsapp', instance, scope: {} }
  await assert.rejects(media.findScopedMessage(auth, LID, 'a'), { statusCode: 404, message: /deleted/ })
  assert.deepEqual((await media.findScopedMessage(auth, LID, 'b')).message, { conversation: 'text of b' })
  const byId = await db.readMessagesById(instance, [LID], ['a', 'b'])
  assert.deepEqual([byId.get('a').deleted, byId.get('a').message, byId.get('b').deleted], [true, null, false])
})
