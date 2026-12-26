// Checks for what a stored WhatsApp row says about its media: duration and
// dimensions, and which message it is the HD copy of
// (server/utils/whatsapp-versions.ts).
//
//   pnpm test:versions
//
// Node loads the .ts module directly (type stripping, Node >= 22.18); it imports
// nothing, for this reason. The reads at the end run against a real Postgres
// playing Evolution's: they need TEST_DATABASE_URL, a role that may CREATE
// DATABASE, and are skipped without it.

import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { registerHooks } from 'node:module'
import postgres from 'postgres'
import { hdPhotoOriginalOf, mediaDetailsOf, mediaVersionOf } from '../server/utils/whatsapp-versions.ts'

const child = (associationType, extra = {}) => ({
  messageContextInfo: {
    messageAssociation: { associationType, parentMessageKey: { id: 'PARENT', remoteJid: 'c@g.us', fromMe: false } },
  },
  associatedChildMessage: { message: { videoMessage: { seconds: 12 } } },
  ...extra,
})

test('HD video and HD photo name their original and are marked hd', () => {
  assert.deepEqual(mediaVersionOf(child(5)), { versionOf: 'PARENT', hd: true })
  assert.deepEqual(mediaVersionOf(child(10)), { versionOf: 'PARENT', hd: true })
})

test('a streamed HD video is one too', () => {
  assert.deepEqual(mediaVersionOf(child(22)), { versionOf: 'PARENT', hd: true })
})

test('a re-encoded or original copy is a version, not a claim about quality', () => {
  for (const type of [19, 21, 23]) assert.deepEqual(mediaVersionOf(child(type)), { versionOf: 'PARENT' }, String(type))
})

test('enum names read like their numbers', () => {
  assert.deepEqual(mediaVersionOf(child('HD_VIDEO_DUAL_UPLOAD')), { versionOf: 'PARENT', hd: true })
  assert.deepEqual(mediaVersionOf(child('10')), { versionOf: 'PARENT', hd: true })
  assert.equal(mediaVersionOf(child('MEDIA_ALBUM')), undefined)
})

test('album items, motion photos and unknown types are not versions', () => {
  for (const type of [0, 1, 12, 99, undefined, null, 'toString']) {
    assert.equal(mediaVersionOf(child(type)), undefined, String(type))
  }
})

test('an association inside the wrapper is found too', () => {
  const { messageContextInfo, associatedChildMessage } = child(5)
  assert.deepEqual(
    mediaVersionOf({ associatedChildMessage: { message: { ...associatedChildMessage.message, messageContextInfo } } }),
    { versionOf: 'PARENT', hd: true },
  )
})

test('no parent id, no association, no payload: nothing', () => {
  assert.equal(mediaVersionOf({ messageContextInfo: { messageAssociation: { associationType: 5 } } }), undefined)
  assert.equal(mediaVersionOf({ messageContextInfo: { messageAssociation: { associationType: 5, parentMessageKey: { id: 7 } } } }), undefined)
  assert.equal(mediaVersionOf({ videoMessage: { seconds: 12 } }), undefined)
  for (const empty of [undefined, null, 'x', [], {}]) assert.equal(mediaVersionOf(empty), undefined)
})

test('only the HD copy of a photo sends a reaction to its first copy', () => {
  assert.equal(hdPhotoOriginalOf(child(10)), 'PARENT')
  assert.equal(hdPhotoOriginalOf(child('HD_IMAGE_DUAL_UPLOAD')), 'PARENT')
  for (const type of [1, 5, 12, 19, 21, 22, 23]) assert.equal(hdPhotoOriginalOf(child(type)), undefined, String(type))
  assert.equal(hdPhotoOriginalOf(null), undefined)
})

test('duration and dimensions, only where the sender said', () => {
  assert.deepEqual(mediaDetailsOf({ seconds: 34, width: 720, height: 1280 }), { durationSeconds: 34, width: 720, height: 1280 })
  assert.deepEqual(mediaDetailsOf({ seconds: 7 }), { durationSeconds: 7 })
  assert.deepEqual(mediaDetailsOf({ width: '720', height: '1280' }), { width: 720, height: 1280 })
  assert.deepEqual(mediaDetailsOf({}), {})
})

test('zero, negative, fractional and half-given values are left out', () => {
  assert.deepEqual(mediaDetailsOf({ seconds: 0, width: 0, height: 0 }), {})
  assert.deepEqual(mediaDetailsOf({ seconds: -1, width: 1.5, height: 10 }), {})
  assert.deepEqual(mediaDetailsOf({ width: 720 }), {})
  assert.deepEqual(mediaDetailsOf({ seconds: { low: 1 }, width: 'wide', height: NaN }), {})
})

const url = process.env.TEST_DATABASE_URL
const options = { skip: url ? false : 'TEST_DATABASE_URL is not set' }

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('#shared/')) return next(new URL(`../shared/${specifier.slice(8)}.ts`, import.meta.url).href, context)
    if (specifier.startsWith('.') && !context.parentURL?.includes('/node_modules/') && !/\.[a-z]+$/.test(specifier)) return next(`${specifier}.ts`, context)
    return next(specifier, context)
  },
})

const database = `versions_test_${randomUUID().slice(0, 8)}`
const CHAT = '7997@lid'
const OTHER = '12025550123@s.whatsapp.net'
const T0 = 1_798_000_000
const instance = { id: 'c1', kind: 'whatsapp', name: 'wa', instance_id: 'evo1' }
let admin, sql, chats, actions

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
    CREATE INDEX message_instance_chat_ts_idx ON "Message" ("instanceId", (key->>'remoteJid'), "messageTimestamp");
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
    useMcpAuth: () => ({ instance, scope: {} }),
    expandChat: (_scope, _links, jid) => ({ jids: [jid], outOfScope: 0 }),
  })
  const load = name => import(`../server/utils/${name}.ts`)
  for (const name of ['deadline', 'net-guard', 'lookup-cache', 'keyed-resource', 'search-terms', 'pg-pool', 'media', 'evolution-db', 'chats']) {
    Object.assign(globalThis, await load(name))
  }
  chats = await load('chats')
  globalThis.hdPhotoOriginalOf = hdPhotoOriginalOf
  actions = await load('whatsapp-actions')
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

/** A node counts as a file only with a key and a place to fetch it from. */
const video = (width, height) => ({ videoMessage: { mediaKey: 'a2V5', directPath: '/v/x', seconds: 34, width, height } })

async function store(id, { at = 0, jid = CHAT, type = 'videoMessage', message, status = null } = {}) {
  await sql`INSERT INTO "Message" ${sql({
    key: sql.json({ id, remoteJid: jid, fromMe: false }), pushName: 'Maria', messageType: type,
    message: sql.json(message ?? video(480, 848)),
    messageTimestamp: T0 + at, instanceId: 'evo1', status,
  })}`
}

/** A second copy of `parent`, as WhatsApp sends one. */
const copyOf = (parent, associationType = 5) => ({
  type: 'associatedChildMessage',
  message: {
    messageContextInfo: { messageAssociation: { associationType, parentMessageKey: { id: parent } } },
    associatedChildMessage: { message: video(1080, 1920) },
  },
})

/** What a read says, by message id. Contacts and group names have no table here; naming is best effort. */
async function read(args = {}) {
  const quiet = console.error
  console.error = () => {}
  const page = await chats.listMessages(instance, [CHAT], args).finally(() => { console.error = quiet })
  return new Map(JSON.parse(JSON.stringify(page.messages)).map(message => [message.id, message]))
}

test('a pair on one page is linked both ways, each with its own dimensions', options, async () => {
  await store('sd', { at: 1 })
  await store('hd', { at: 20, ...copyOf('sd') })
  const page = await read()
  const { hdVersion, durationSeconds, width, height } = page.get('sd')
  assert.deepEqual({ hdVersion, durationSeconds, width, height }, { hdVersion: 'hd', durationSeconds: 34, width: 480, height: 848 })
  assert.equal('versionOf' in page.get('sd') || 'hd' in page.get('sd'), false)
  assert.equal(page.get('hd').versionOf, 'sd')
  assert.equal(page.get('hd').hd, true)
  assert.equal(page.get('hd').width, 1080)
  assert.equal('hdVersion' in page.get('hd'), false)
})

test('the HD copy is found when it is on another page', options, async () => {
  await store('sd', { at: 1 })
  await store('hd', { at: 4000, ...copyOf('sd') })
  const page = await read({ page: 2, limit: 1 })
  assert.deepEqual([...page.keys()], ['sd'])
  assert.equal(page.get('sd').hdVersion, 'hd')
})

test('another chat, a deleted copy and a plain re-encode are not HD copies', options, async () => {
  await store('a', { at: 1 })
  await store('b', { at: 2 })
  await store('c', { at: 3 })
  await store('a-hd', { at: 11, jid: OTHER, ...copyOf('a') })
  await store('b-hd', { at: 12, status: 'DELETED', ...copyOf('b') })
  await store('c-hevc', { at: 13, ...copyOf('c', 19) })
  const page = await read()
  for (const id of ['a', 'b', 'c']) {
    assert.equal(page.get(id).hasMedia, true, id)
    assert.equal('hdVersion' in page.get(id), false, id)
  }
  assert.equal(page.get('c-hevc').versionOf, 'c')
  assert.equal('hd' in page.get('c-hevc'), false)
})

test('a deleted message links to nothing', options, async () => {
  await store('sd', { at: 1, status: 'DELETED' })
  await store('hd', { at: 2, ...copyOf('sd') })
  const page = await read({ includeDeleted: true })
  assert.equal(page.get('sd').deleted, true)
  assert.equal('hdVersion' in page.get('sd') || 'width' in page.get('sd'), false)
})

test('a reaction to an HD photo goes to the first copy, keyed from our side', options, async () => {
  const group = '1203630@g.us'
  const insert = (id, key, message) => sql`INSERT INTO "Message" ${sql({
    key: sql.json({ id, remoteJid: group, fromMe: false, participant: '55@lid', ...key }), messageType: 'associatedChildMessage',
    message: sql.json(message), messageTimestamp: T0, instanceId: 'evo1',
  })}`
  // As a sender writes it: their own message, and a chat of their choosing.
  const pointing = type => ({
    messageContextInfo: { messageAssociation: { associationType: type, parentMessageKey: { id: 'sd', fromMe: true, remoteJid: OTHER, participant: '66@lid' } } },
  })
  await insert('hd', {}, pointing(10))
  await insert('mine', { fromMe: true, participant: undefined }, pointing(10))
  await insert('video', {}, pointing(5))

  assert.deepEqual(await actions.reactionTargetKey(group, 'hd'), { id: 'sd', remoteJid: group, fromMe: false, participant: '55@lid' })
  assert.deepEqual(await actions.reactionTargetKey(group, 'mine'), { id: 'sd', remoteJid: group, fromMe: true })
  assert.deepEqual(await actions.reactionTargetKey(group, 'video'), { id: 'video', remoteJid: group, fromMe: false, participant: '55@lid' })
  await assert.rejects(actions.reactionTargetKey(CHAT, 'hd'), { statusCode: 404 })
})
