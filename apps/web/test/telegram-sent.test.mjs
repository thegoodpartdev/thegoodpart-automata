// Checks for a Telegram send whose message id is unknown: the bridge answers
// it as sent (apps/telegram-bridge/src/sent.ts), and the app says so to the
// model (server/utils/telegram-sent.ts).
//
//   pnpm test:telegram-sent
//
// Node loads the .ts modules directly (type stripping, Node >= 22.18). The
// bridge's sync and session code runs with a stubbed Telegram client and store.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { SessionManager } from '../../telegram-bridge/src/sessions.ts'
import { SessionSync } from '../../telegram-bridge/src/sync/syncer.ts'
import { sentAnswer } from '../../telegram-bridge/src/sent.ts'
import { withSentNote } from '../server/utils/telegram-sent.ts'

test('a send with its message answers id and date, and gets no note', () => {
  const sent = sentAnswer('42', { id: 7, date: 1_766_000_000 })
  assert.deepEqual(sent, { chatId: '42', messageId: 7, date: '2025-12-17T19:33:20.000Z' })
  assert.deepEqual(withSentNote(sent), sent)
})

test('a send Telegram gave no message for is sent, id unknown', () => {
  const sent = sentAnswer('42', undefined)
  assert.equal(sent.chatId, '42')
  assert.equal(sent.messageId, null)
  assert.ok(!Number.isNaN(Date.parse(sent.date)))
})

test('an unknown id reaches the model as sent, not to be repeated', () => {
  for (const messageId of [null, undefined]) {
    const sent = withSentNote({ chatId: '42', messageId, date: '2025-12-17T19:33:20.000Z' })
    assert.equal(sent.messageId, null)
    assert.match(sent.note, /^Sent, .*Do not send it again/)
  }
})

// teleproto is the bridge's dependency, not the web app's.
const { Api } = createRequire(new URL('../../telegram-bridge/package.json', import.meta.url))('teleproto')

const now = Math.floor(Date.now() / 1000)
const peerId = new Api.PeerUser({ userId: 42 })
const message = (id, fields) => new Api.Message({ id, peerId, message: 'x', date: now, ...fields })

/** A syncer whose Telegram answers `history` and whose store records what it is told. */
function syncWith(history, meId = '1') {
  const sync = new SessionSync({ invoke: async () => history() }, () => {}, 'session', meId, {})
  const stored = []
  const gaps = []
  sync.store = {
    writeBatch: async batch => { stored.push(...batch.messages.map(row => row.message_id)) },
    setGap: async chatId => { gaps.push(chatId) },
  }
  return { sync, stored, gaps }
}
const page = messages => () => new Api.messages.Messages({ messages, users: [], chats: [], topics: [] })
const since = (now - 60) * 1000

test('the missing message is stored even below a reply, and nothing older with it', async () => {
  const { sync, stored, gaps } = syncWith(page([
    message(12), message(11, { out: true }), message(3, { out: true, date: now - 3600 }),
  ]))
  await sync.refetchSince('42', {}, since)
  assert.deepEqual(stored, [12, 11])
  assert.deepEqual(gaps, [])
})

test('a refetch that finds nothing of ours records a gap', async () => {
  const { sync, stored, gaps } = syncWith(page([message(12)]))
  await sync.refetchSince('42', {}, since)
  assert.deepEqual(stored, [12])
  assert.deepEqual(gaps, ['42'])
})

test('Saved Messages need no `out` to count as ours', async () => {
  const { sync, gaps } = syncWith(page([message(12)]), '42')
  await sync.refetchSince('42', {}, since)
  assert.deepEqual(gaps, [])
})

test('a refetch that fails records a gap and never throws', async () => {
  const { sync, gaps } = syncWith(() => { throw new Error('TIMEOUT') })
  await sync.refetchSince('42', {}, since)
  assert.deepEqual(gaps, ['42'])
})

/** `SessionManager.send` with teleproto answering `sent`; no database, no network. */
function send(sent, sync) {
  const manager = Object.create(SessionManager.prototype)
  Object.assign(manager, {
    sql: async () => [{ chat_id: '42', access_hash: '7', migrated_to: null }],
    row: async () => ({}),
    runtime: () => ({ sync }),
    connectedClient: () => ({ sendMessage: async () => sent }),
  })
  return manager.send('session', '42', 'hi')
}

test('a send with no message back answers at once and refetches the chat', async () => {
  const calls = []
  const answer = await send(undefined, {
    saveMessages: async () => assert.fail('nothing to save'),
    // Never settles: the answer must not wait for it.
    refetchSince: (...args) => { calls.push(args); return new Promise(() => {}) },
  })
  assert.equal(answer.messageId, null)
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], '42')
  assert.ok(calls[0][2] <= Date.now() - 60_000)
})

test('an ordinary send stores its message and refetches nothing', async () => {
  const saved = []
  const answer = await send(message(9, { out: true }), {
    saveMessages: async (messages) => { saved.push(...messages.map(m => m.id)) },
    refetchSince: () => assert.fail('no refetch'),
  })
  assert.equal(answer.messageId, 9)
  assert.deepEqual(saved, [9])
})
