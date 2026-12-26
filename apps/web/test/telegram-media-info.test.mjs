/**
 * What a Telegram message's file is, from Telegram's object to what
 * read-telegram-messages returns: the bridge stores it (media.ts, convert.ts,
 * store.ts) and the app reads it back (telegram-db.ts), including from a bridge
 * database that has no such column yet.
 *
 *   pnpm test:telegram-media-info
 *
 * The database cases need TEST_DATABASE_URL, a role that may CREATE DATABASE;
 * skipped without it.
 */
import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRequire, registerHooks } from 'node:module'
import postgres from 'postgres'
import { mediaInfoOf, storedMediaInfo } from '../../telegram-bridge/src/media.ts'
import { messageRow } from '../../telegram-bridge/src/sync/convert.ts'
import { SyncStore } from '../../telegram-bridge/src/sync/store.ts'
import { connect, ensureBridgeSchema, migrate } from '../../telegram-bridge/src/db.ts'

const url = process.env.TEST_DATABASE_URL
const options = { skip: url ? false : 'TEST_DATABASE_URL is not set' }

// teleproto is the bridge's dependency, not the web app's.
const { Api, helpers } = createRequire(new URL('../../telegram-bridge/package.json', import.meta.url))('teleproto')
const long = value => helpers.returnBigInt(value)

const T0 = 1_798_000_000
const CHAT = '42'

function documentOf(attributes, { mimeType = 'video/mp4', size = 5_000_000, ...media } = {}) {
  return new Api.MessageMediaDocument({
    ...media,
    document: new Api.Document({
      id: long(1), accessHash: long(1), fileReference: Buffer.alloc(1), date: T0, mimeType, size: long(size), dcId: 2, attributes,
    }),
  })
}
const photoOf = (sizes, media = {}) => new Api.MessageMediaPhoto({
  ...media,
  photo: new Api.Photo({ id: long(1), accessHash: long(1), fileReference: Buffer.alloc(1), date: T0, sizes, dcId: 2 }),
})
const videoAttribute = (fields = {}) => new Api.DocumentAttributeVideo({ duration: 134.6, w: 1920, h: 1080, ...fields })
const named = fileName => new Api.DocumentAttributeFilename({ fileName })
const message = (id, media, fields = {}) => new Api.Message({
  id, peerId: new Api.PeerUser({ userId: long(CHAT) }), message: 'x', date: T0 + id, media, ...fields,
})

test('a video says how long and how large it is, whatever its size', () => {
  assert.deepEqual(mediaInfoOf(documentOf([videoAttribute(), named('trip.mp4')], { size: 900_000_000 })), {
    mediaType: 'video', mimeType: 'video/mp4', fileName: 'trip.mp4', size: 900_000_000, duration: 135, width: 1920, height: 1080,
  })
})

test('a clip under a second has a length; one of unknown length has none', () => {
  assert.equal(mediaInfoOf(documentOf([videoAttribute({ duration: 0.3 })])).duration, 1)
  assert.equal('duration' in mediaInfoOf(documentOf([videoAttribute({ duration: 0 })])), false)
})

test('dimensions come as a pair or not at all', () => {
  const info = mediaInfoOf(documentOf([videoAttribute({ w: 0, h: 1080 })]))
  assert.equal('width' in info, false)
  assert.equal('height' in info, false)
})

test('a voice note has a length and no dimensions; an image sent as a file has only those', () => {
  assert.deepEqual(mediaInfoOf(documentOf([new Api.DocumentAttributeAudio({ voice: true, duration: 7 })], { mimeType: 'audio/ogg', size: 9 })),
    { mediaType: 'voice', mimeType: 'audio/ogg', size: 9, duration: 7 })
  assert.deepEqual(mediaInfoOf(documentOf([new Api.DocumentAttributeImageSize({ w: 4000, h: 3000 })], { mimeType: 'image/png', size: 9 })),
    { mediaType: 'document', mimeType: 'image/png', size: 9, width: 4000, height: 3000 })
})

test('a photo reports the size that would be downloaded', () => {
  assert.deepEqual(mediaInfoOf(photoOf([
    new Api.PhotoStrippedSize({ type: 'i', bytes: Buffer.alloc(1) }),
    new Api.PhotoSizeProgressive({ type: 'y', w: 1280, h: 960, sizes: [100, 90_000] }),
    new Api.PhotoSize({ type: 'm', w: 320, h: 240, size: 9_000 }),
  ])), { mediaType: 'photo', mimeType: 'image/jpeg', size: 90_000, width: 1280, height: 960 })
})

test('nothing is stored for text, a location or media meant to be seen once', () => {
  assert.equal(storedMediaInfo(undefined), null)
  assert.equal(storedMediaInfo(new Api.MessageMediaGeo({ geo: new Api.GeoPointEmpty() })), null)
  assert.equal(storedMediaInfo(documentOf([videoAttribute()], { ttlSeconds: 10 })), null)
  assert.equal(storedMediaInfo(photoOf([new Api.PhotoSize({ type: 'm', w: 1, h: 1, size: 1 })], { ttlSeconds: 10 })), null)
})

test('a file name is stored without what jsonb refuses, and clipped', () => {
  assert.equal(storedMediaInfo(documentOf([named('a\u0000b\ud800.pdf')])).fileName, 'a_b\ufffd.pdf')
  assert.equal(Array.from(storedMediaInfo(documentOf([named('😀'.repeat(300))])).fileName).length, 200)
})

// --- through the database ----------------------------------------------------

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('#shared/')) return next(new URL(`../shared/${specifier.slice(8)}.ts`, import.meta.url).href, context)
    if (specifier.startsWith('.') && !context.parentURL?.includes('/node_modules/') && !/\.[a-z]+$/.test(specifier)) return next(`${specifier}.ts`, context)
    return next(specifier, context)
  },
})

const suffix = randomUUID().slice(0, 8)
/** `old`: a bridge database from before migration 0012. */
const names = ['new', 'old']
const databases = {}
let admin, reader

before(async () => {
  if (!url) return
  admin = postgres(url, { max: 1, onnotice: () => {} })
  for (const name of names) {
    const database = `tg_media_${name}_${suffix}`
    await admin.unsafe(`CREATE DATABASE ${database}`)
    const target = new URL(url)
    target.pathname = `/${database}`
    const sql = connect(target.href)
    await ensureBridgeSchema(sql)
    await migrate(sql)
    if (name === 'old') await sql`ALTER TABLE messages DROP COLUMN media_info`
    const [session] = await sql`INSERT INTO sessions (name, api_key_hash) VALUES ('s', 'h') RETURNING id`
    databases[name] = {
      database, sql, url: target.href,
      store: new SyncStore(sql, session.id),
      instance: { id: name, kind: 'telegram', name: 'tg', base_url: name, instance_id: session.id },
    }
  }

  Object.assign(globalThis, {
    useRuntimeConfig: () => ({ allowPrivateTargets: true, public: {} }),
    createError: input => Object.assign(new Error(input.statusMessage ?? input.message), input),
    deploymentEvolutionServers: () => [],
    deploymentTelegramBridges: () => [],
    deploymentBridgeOf: row => ({ name: row.base_url === 'new' ? 'default' : row.base_url, databaseUrl: databases[row.base_url].url }),
    onDeploymentBridge: () => true,
    instanceKind: row => row.kind,
  })
  const load = name => import(`../server/utils/${name}.ts`)
  for (const name of ['deadline', 'net-guard', 'lookup-cache', 'keyed-resource', 'db-rows', 'search-terms', 'pg-pool', 'media', 'evolution-db', 'telegram-search', 'telegram-db']) {
    Object.assign(globalThis, await load(name))
  }
  reader = await load('telegram-db')
})

after(async () => {
  if (!url) return
  await closeKeyedPool('tg:default')
  await closeKeyedPool('tg:default:old')
  for (const { sql, database } of Object.values(databases)) {
    await sql.end()
    await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`)
  }
  await admin.end()
})

beforeEach(async () => {
  if (url) for (const { sql } of Object.values(databases)) await sql`DELETE FROM messages`
})

const write = (...messages) => databases.new.store.writeBatch({
  chats: [{ op: 'stub', chatId: CHAT }],
  messages: messages.map(item => messageRow(item, '1')),
})
const read = async (extra = {}, name = 'new') =>
  (await reader.listTelegramMessagesPage(databases[name].instance, { chatId: CHAT, limit: 10, page: 1, ...extra })).messages

test('a synced file is read back under the names read-messages uses', options, async () => {
  await write(message(1, documentOf([videoAttribute(), named('dir/trip.mp4')], { size: 900_000_000 })), message(2))
  const [text, video] = await read()
  assert.equal('mediaType' in text, false)
  // Telegram's own word: every file that is not a photo is a document.
  assert.equal(video.media, 'document')
  assert.deepEqual(
    Object.fromEntries(['mediaType', 'mimetype', 'fileName', 'fileSize', 'durationSeconds', 'width', 'height'].map(key => [key, video[key]])),
    { mediaType: 'video', mimetype: 'video/mp4', fileName: 'dir_trip.mp4', fileSize: 900_000_000, durationSeconds: 135, width: 1920, height: 1080 },
  )
})

test('the account-wide listing carries the same details, with and without the column', options, async () => {
  await write(message(1, documentOf([videoAttribute()])))
  const list = async name => (await reader.listTelegramAccountMessages(databases[name].instance, { limit: 10, page: 1 })).messages
  assert.equal((await list('new'))[0].durationSeconds, 135)
  assert.deepEqual(await list('old'), [])
})

test('an edit that replaces the file replaces its details', options, async () => {
  await write(message(1, documentOf([videoAttribute()])))
  await write(message(1, documentOf([videoAttribute({ duration: 5, w: 640, h: 480 })]), { editDate: T0 + 100 }))
  const [video] = await read()
  assert.equal(video.durationSeconds, 5)
  assert.equal(video.width, 640)
})

test('a message stored before the column is filled in when it arrives again, and an unchanged one is not rewritten', options, async () => {
  const { sql } = databases.new
  const item = message(1, documentOf([videoAttribute()]))
  await write(item)
  await sql`UPDATE messages SET media_info = NULL`
  assert.equal((await read())[0].durationSeconds, undefined)
  assert.equal((await read())[0].media, 'document')
  await write(item)
  assert.equal((await read())[0].durationSeconds, 135)

  const [first] = await sql`SELECT xmin::text AS xmin FROM messages`
  await write(item)
  const [second] = await sql`SELECT xmin::text AS xmin FROM messages`
  assert.equal(second.xmin, first.xmin)
})

test('a deletion clears the details, and they do not come back', options, async () => {
  const { sql, store } = databases.new
  const item = message(1, documentOf([videoAttribute(), named('secret.mp4')]))
  for (const remove of [() => store.tombstoneCommon([1]), () => store.tombstoneInChat(CHAT, [1])]) {
    await sql`DELETE FROM messages`
    await write(item)
    await remove()
    await write(item)
    const [row] = await sql`SELECT media_info, deleted_at FROM messages`
    assert.ok(row.deleted_at)
    assert.equal(row.media_info, null)
  }
})

test('a deletion by an older bridge, which leaves the details, does not give out the file name', options, async () => {
  await write(message(1, documentOf([named('secret.pdf')], { mimeType: 'application/pdf' })))
  await databases.new.sql`UPDATE messages SET text = NULL, entities = NULL, deleted_at = now()`
  const [deleted] = await read({ includeDeleted: true })
  assert.equal(deleted.deleted, true)
  assert.equal(JSON.stringify(deleted).includes('secret'), false)
  assert.equal('fileSize' in deleted, false)
})

test('a bridge database without the column still reads', options, async () => {
  const { sql, instance } = databases.old
  await sql`INSERT INTO chats (session_id, chat_id, type) VALUES (${instance.instance_id}, ${CHAT}, 'private') ON CONFLICT DO NOTHING`
  await sql`INSERT INTO messages (session_id, chat_id, message_id, in_channel, from_me, date, text, media_type)
    VALUES (${instance.instance_id}, ${CHAT}, 1, false, false, now(), 'hello', 'document')`
  const [only] = await read({}, 'old')
  assert.equal(only.text, 'hello')
  assert.equal(only.media, 'document')
  assert.equal('mediaType' in only, false)
})
