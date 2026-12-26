import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DISABLE_AFTER_MS, EVENT_EXPIRES_MS, headerProblem, mintWebhookSecret, parseRetryAfter, retryDelay,
  signatureHeaders, verdictOf, wantsMessage, webhookPayload, webhookUrlProblem,
  SCAN_LOOKBACK_MS, SCAN_OVERLAP_MS, hintedAt, scanStart,
} from '../server/utils/webhook-rules.ts'

const HOUR = 3_600_000
// Built from readable text so secret scanners do not take it for a live key.
const TEST_SECRET = `whsec_${Buffer.from('not-a-real-secret-only-for-tests').toString('base64')}`

// Expected value computed with openssl, by the method that reproduces the
// Standard Webhooks published example.
test('signature follows Standard Webhooks', () => {
  const headers = signatureHeaders(
    TEST_SECRET, 'msg_p5jXN8AQM9LWM0D4loKWxJek',
    '{"test": 2432232314}', new Date(1614265330 * 1000),
  )
  assert.deepEqual(headers, {
    'webhook-id': 'msg_p5jXN8AQM9LWM0D4loKWxJek',
    'webhook-timestamp': '1614265330',
    'webhook-signature': 'v1,fsH86Of25KZ0Ek/GKkW56ARLy9fRLC0bSamQ5T1jR1Y=',
  })
  assert.match(mintWebhookSecret(), /^whsec_[A-Za-z0-9+/]{43}=$/)
})

test('custom header: ordinary auth headers pass, reserved and unsafe ones do not', () => {
  assert.equal(headerProblem('Authorization', 'Bearer abc.def'), undefined)
  assert.equal(headerProblem('X-Api-Key', 's3cret'), undefined)
  for (const name of ['Host', 'content-length', 'Transfer-Encoding', 'webhook-signature', 'Webhook-Id']) {
    assert.ok(headerProblem(name, 'x'), name)
  }
  assert.ok(headerProblem('X Key', 'x'))
  assert.ok(headerProblem('X-Key', ''))
  assert.ok(headerProblem('X-Key', 'a\r\nHost: evil'))
  assert.ok(headerProblem('X-Key', ' padded '))
})

test('URL: https only unless private targets are allowed, never with credentials', () => {
  assert.equal(webhookUrlProblem('https://n8n.example.com/webhook/abc?x=1', false), undefined)
  assert.ok(webhookUrlProblem('http://n8n.example.com/', false))
  assert.equal(webhookUrlProblem('http://n8n:5678/webhook/abc', true), undefined)
  for (const url of ['ftp://x.test', 'javascript:1', 'nope', 'https://u:p@x.test/', `https://x.test/${'a'.repeat(2000)}`]) {
    assert.ok(webhookUrlProblem(url, true), url)
  }
})

test('retries: growing, about a day in all, then none', () => {
  const delays = []
  for (let attempt = 1; retryDelay(attempt, 0, 0) !== undefined; attempt++) delays.push(retryDelay(attempt, 0, 0))
  assert.equal(delays.length, 7)
  assert.deepEqual([...delays].sort((a, b) => a - b), delays)
  const least = delays.reduce((a, b) => a + b)
  const most = delays.reduce((sum, _, i) => sum + retryDelay(i + 1, 0, 1), 0)
  // The last attempt must be able to turn the webhook off, and must not be expired first.
  assert.ok(least >= DISABLE_AFTER_MS)
  assert.ok(most < EVENT_EXPIRES_MS - HOUR)
})

test('Retry-After: raises a delay, up to an hour, and never shortens one', () => {
  assert.equal(retryDelay(1, 10 * 60_000, 0), 10 * 60_000)
  assert.equal(retryDelay(1, 50 * HOUR, 0), HOUR)
  assert.equal(retryDelay(4, 1000, 0), HOUR)
  assert.equal(parseRetryAfter('120', 0), 120_000)
  assert.equal(parseRetryAfter(new Date(60_000).toUTCString(), 0), 60_000)
  assert.equal(parseRetryAfter('soon', 0), 0)
  assert.equal(parseRetryAfter(undefined, 0), 0)
})

test('answers', () => {
  assert.equal(verdictOf({ status: 204 }), 'delivered')
  assert.equal(verdictOf({ status: 410 }), 'gone')
  assert.equal(verdictOf({ status: 413 }), 'rejected')
  for (const status of [302, 400, 401, 404, 429, 500, 503]) assert.equal(verdictOf({ status }), 'retry', status)
  assert.equal(verdictOf({ error: 'timeout' }), 'retry')
})

const event = { id: 'evt_1', event_type: 'message.received', occurred_at: '2026-12-24T10:00:00Z', created: '2026-12-24T10:00:02Z' }
const content = {
  plainText: true,
  chat: { id: '120363@g.us', name: 'Invoices', type: 'group' },
  message: { id: 'ABC', timestamp: '2026-12-24T10:00:00Z', sender: { id: '7997', name: 'Sam' }, text: 'Invoice 12', attachments: [] },
}

const conn = { id: 'conn', type: 'whatsapp', name: 'Sales phone' }

test('payload: full by default', () => {
  assert.deepEqual(webhookPayload(event, conn, content, { includeText: true }), {
    id: 'evt_1', type: 'message.received', connection: conn, chat: content.chat, message: content.message,
  })
})

test('payload: IDs only carries nothing anybody wrote or is called', () => {
  const file = { ...content, message: { ...content.message, attachments: [{ type: 'document', name: 'Acme invoice.pdf', size: 1234, width: 480, height: 848 }] } }
  const sent = JSON.stringify(webhookPayload(event, conn, file, { includeText: false }))
  for (const leak of ['Invoice 12', 'Invoices', 'Sam', 'Acme']) assert.ok(!sent.includes(leak), leak)
  for (const kept of ['120363@g.us', 'ABC', 'evt_1', '7997', 'document', '1234', '848', 'Sales phone']) assert.ok(sent.includes(kept), kept)
})

test('payload: a message that reached us late says so', () => {
  assert.equal(webhookPayload({ ...event, created: '2026-12-24T12:00:00Z' }, conn, content, { includeText: true }).delayed, true)
})

test('filters: chosen chats, literal ids; text only drops everything else', () => {
  const text = { plainText: true }
  assert.ok(wantsMessage({ text_only: false }, 'a@g.us', text))
  assert.ok(wantsMessage({ sources: ['a@g.us'], text_only: true }, 'a@g.us', text))
  assert.ok(!wantsMessage({ sources: ['b@g.us'], text_only: false }, 'a@g.us', text))
  assert.ok(!wantsMessage({ sources: [], text_only: false }, 'a@g.us', text))
  assert.ok(!wantsMessage({ text_only: true }, 'a@g.us', { plainText: false }))
  assert.ok(wantsMessage({ text_only: false }, 'a@g.us', { plainText: false }))
})

test('a sweep goes on from the last one, overlapping, and looks all the way back once an hour', () => {
  const now = Date.parse('2026-12-24T12:00:00Z')
  const at = ms => new Date(now - ms).toISOString()
  assert.deepEqual(scanStart({ scanned_to: at(60_000), deep_at: at(60_000) }, now), { since: now - 60_000 - SCAN_OVERLAP_MS, deep: false })
  assert.deepEqual(scanStart({ scanned_to: at(500 * HOUR), deep_at: at(0) }, now), { since: now - SCAN_LOOKBACK_MS, deep: false })
  assert.deepEqual(scanStart({ scanned_to: at(-HOUR), deep_at: at(0) }, now), { since: now - SCAN_OVERLAP_MS, deep: false })
  assert.deepEqual(scanStart({ scanned_to: at(0), deep_at: at(HOUR) }, now), { since: now - SCAN_LOOKBACK_MS, deep: true })
})

test('a message event only says how far back to look, within bounds', () => {
  const now = 1_800_000_000_000
  const hint = (messageTimestamp, key = { fromMe: false }) => hintedAt({ key, messageTimestamp }, now)
  assert.equal(hint(now / 1000 - 90), now - 90_000)
  assert.equal(hint(1), now - SCAN_LOOKBACK_MS)
  assert.equal(hint(now), now)
  assert.equal(hint('nonsense'), now)
  assert.equal(hint(now / 1000, { fromMe: true }), undefined)
  assert.equal(hint(now / 1000, { remoteJid: 'status@broadcast' }), undefined)
  for (const data of [undefined, null, 'x', [], {}]) assert.equal(hintedAt(data, now), undefined)
})
