/**
 * What a stored WhatsApp message becomes in a webhook, through the same reading
 * code as the dashboard. Only the database is replaced; with no account to ask,
 * chats go by their ids.
 */
import { before, test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('#shared/')) return next(new URL(`../shared/${specifier.slice(8)}.ts`, import.meta.url).href, context)
    if (specifier.startsWith('.') && !context.parentURL?.includes('/node_modules/') && !/\.[a-z]+$/.test(specifier)) return next(`${specifier}.ts`, context)
    return next(specifier, context)
  },
})

const GROUP = '120363000000000001@g.us'
const DIRECT = '12025550123@s.whatsapp.net'
const file = { mediaKey: 'a2V5', directPath: '/v/file' }
let content

before(async () => {
  Object.assign(globalThis, await import('../server/utils/lookup-cache.ts'))
  Object.assign(globalThis, await import('../server/utils/chats.ts'))
  Object.assign(globalThis, await import('../server/utils/media.ts'))
  globalThis.instanceKind = row => row.kind
  content = await import('../server/utils/webhook-content.ts')
})

async function read(message, { chat = DIRECT, type, deleted = false } = {}) {
  const row = {
    key: { id: 'M1', remoteJid: chat, fromMe: false, ...(chat === GROUP && { participant: '7997@lid' }) },
    pushName: 'Maria',
    messageType: type ?? Object.keys(message)[0],
    message,
    deleted,
    messageTimestamp: 1_798_450_200,
  }
  globalThis.readMessagesById = async () => new Map([['M1', row]])
  const quiet = console.error
  console.error = () => {}
  try {
    const found = await content.readWebhookContent({ id: 'c1', kind: 'whatsapp' }, [{ id: 'd1', source: chat, message_id: 'M1' }])
    return found.has('d1') ? JSON.parse(JSON.stringify(found.get('d1'))) : undefined
  }
  finally {
    console.error = quiet
  }
}

test('a text has its text, and an empty list of attachments', async () => {
  const { chat, message } = await read({ conversation: 'Is it ready?' })
  assert.deepEqual(chat, { id: DIRECT, type: 'direct' })
  assert.equal(message.text, 'Is it ready?')
  assert.deepEqual(message.attachments, [])
  assert.equal(message.unreadable, undefined)
  assert.ok(message.timestamp)
})

test('a message deleted before it was sent is skipped', async () => {
  assert.equal(await read(null, { type: 'conversation', deleted: true }), undefined)
})

test('the chat type and the sender follow the chat', async () => {
  const group = await read({ conversation: 'hi' }, { chat: GROUP })
  assert.equal(group.chat.type, 'group')
  assert.ok(group.message.sender.id)
  assert.equal((await read({ conversation: 'hi' }, { chat: '1203@newsletter' })).chat.type, 'channel')
  assert.equal((await read({ conversation: 'hi' })).message.sender?.id, undefined)
})

test('a file carries its caption as text, never a placeholder', async () => {
  const photo = await read({ imageMessage: { ...file, mimetype: 'image/jpeg', fileLength: '2048', caption: 'The invoice' } })
  assert.equal(photo.message.text, 'The invoice')
  assert.deepEqual(photo.message.attachments, [{ type: 'image', mimeType: 'image/jpeg', size: 2048 }])

  const bare = await read({ imageMessage: { ...file, mimetype: 'image/jpeg' } })
  assert.equal('text' in bare.message, false)
  assert.equal(bare.message.attachments.length, 1)
  assert.equal(bare.message.unreadable, undefined)
})

test('a file has its duration and dimensions, and no such field when the sender did not say', async () => {
  const video = await read({ videoMessage: { ...file, mimetype: 'video/mp4', fileLength: '900', seconds: 34, width: 480, height: 848 } })
  assert.deepEqual(video.message.attachments, [
    { type: 'video', mimeType: 'video/mp4', size: 900, durationSeconds: 34, width: 480, height: 848 },
  ])
  const voice = await read({ audioMessage: { ...file, ptt: true, seconds: 7 } })
  assert.deepEqual(voice.message.attachments, [{ type: 'voice', durationSeconds: 7 }])
  const silent = await read({ videoMessage: { ...file, seconds: 0, width: 0, height: 0 } })
  assert.deepEqual(silent.message.attachments, [{ type: 'video' }])
})

test('a document keeps its name and its caption apart', async () => {
  const { message } = await read({
    documentWithCaptionMessage: { message: { documentMessage: { ...file, mimetype: 'application/pdf', fileName: 'invoice.pdf', caption: 'For December' } } },
  })
  assert.equal(message.text, 'For December')
  assert.equal(message.attachments[0].type, 'document')
  assert.equal(message.attachments[0].name, 'invoice.pdf')
})

test('what cannot be shown says so instead of arriving empty', async () => {
  for (const message of [
    { imageMessage: { ...file, viewOnce: true } },
    { locationMessage: { degreesLatitude: 1, degreesLongitude: 2 } },
    { pollCreationMessageV3: { name: 'Lunch?', options: [] } },
  ]) {
    const read1 = await read(message)
    assert.equal(read1.message.unreadable, 'unsupported', Object.keys(message)[0])
    assert.equal('text' in read1.message, false)
    assert.deepEqual(read1.message.attachments, [])
  }
})

test('kinds go by their public names', () => {
  assert.equal(content.webhookConnection({ id: 'c1', kind: 'imap', label: ' Support ' }).type, 'email')
  assert.deepEqual(content.webhookConnection({ id: 'c1', kind: 'whatsapp' }), { id: 'c1', type: 'whatsapp' })
})
