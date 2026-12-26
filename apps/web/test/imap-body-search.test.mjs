// Whether an IMAP server searches message text (server/utils/imap-body-search.ts, #330).
//
//   pnpm test:imap-body-search
//
// Node loads the .ts module directly (type stripping, Node >= 22.18); it has no imports.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  bodyProbeControlWord,
  bodyProbeEncodingRank,
  bodyProbeWord,
  bodySearchDue,
  bodySearchVerdict,
  judgeBodyProbe,
  newBodyProbeForms,
} from '../server/utils/imap-body-search.ts'

// ── the probe word ─────────────────────────────────────────────────────────

test('a probe word is a whole ASCII word of 6 to 20 letters', () => {
  assert.equal(bodyProbeWord('Hi, the invoice is here.', []), 'invoice')
  assert.equal(bodyProbeWord('ok yes no', []), undefined)
  assert.equal(bodyProbeWord('', []), undefined)
})

test('punctuation around a word is stripped, inside it disqualifies', () => {
  assert.equal(bodyProbeWord('("quarterly")', []), 'quarterly')
  assert.equal(bodyProbeWord('see https://example.com/reports maria@example.com well-known 100percent', []), undefined)
})

test('non-ASCII words are never used, so no CHARSET is sent', () => {
  assert.equal(bodyProbeWord('Rechnung für März übermittelt', []), 'Rechnung')
  assert.equal(bodyProbeWord('übermittelt größere', []), undefined)
})

test('a word in the headers is never used, even inside a longer one', () => {
  const headers = ['Quarterly invoices', 'Maria Lopez', 'maria@acme.example']
  assert.equal(bodyProbeWord('Attached the invoice', headers), 'Attached')
  assert.equal(bodyProbeWord('quarterly invoice', headers), undefined)
})

test('the word comes from the middle, not the greeting or signature', () => {
  // Thomas shipment delayed because [customs] paperwork missing Regards
  assert.equal(bodyProbeWord('Hello Thomas, shipment delayed because customs paperwork missing. Regards', []), 'customs')
})

test('only the first few thousand characters are read', () => {
  assert.equal(bodyProbeWord(`${'a '.repeat(3000)}delivery`, []), undefined)
})

// ── the control word and encodings ─────────────────────────────────────────

test('the control word is lowercase ASCII and not a probe-shaped real word', () => {
  const word = bodyProbeControlWord()
  assert.match(word, /^zqx[a-z]{11}$/)
  assert.notEqual(bodyProbeControlWord(() => 0.1), bodyProbeControlWord(() => 0.9))
})

test('plain transfer encodings are probed before base64', () => {
  assert.equal(bodyProbeEncodingRank('7bit'), 0)
  assert.equal(bodyProbeEncodingRank('8BIT'), 0)
  assert.equal(bodyProbeEncodingRank(undefined), 0)
  assert.equal(bodyProbeEncodingRank('quoted-printable'), 1)
  assert.equal(bodyProbeEncodingRank('base64'), 2)
})

// ── judging one message ────────────────────────────────────────────────────

/** A fake server: `answer(form, word)` decides whether the one message matches. */
function server(answer) {
  const calls = []
  const search = async (uid, form, word) => {
    calls.push([form, word])
    return answer(form, word)
  }
  return { search, calls }
}
const control = () => 'zqxcontrol'

test('BODY that finds the word, and not the control, is believed', async () => {
  const { search, calls } = server((_, word) => word === 'invoice')
  const forms = newBodyProbeForms()
  assert.equal(await judgeBodyProbe(search, 7, 'invoice', forms, control), 'body')
  assert.deepEqual(calls, [['body', 'invoice'], ['body', 'zqxcontrol']])
  // Verified once: the next message skips the control.
  assert.equal(await judgeBodyProbe(search, 8, 'invoice', forms, control), 'body')
  assert.equal(calls.length, 3)
})

test('TEXT is tried when BODY misses', async () => {
  const { search } = server((form, word) => form === 'text' && word === 'invoice')
  assert.equal(await judgeBodyProbe(search, 7, 'invoice', newBodyProbeForms(), control), 'text')
})

test('a server that finds the control ignores the criterion', async () => {
  const { search } = server(() => true)
  const forms = newBodyProbeForms()
  assert.equal(await judgeBodyProbe(search, 7, 'invoice', forms, control), 'none')
  assert.deepEqual([...forms.ignored].sort(), ['body', 'text'])
})

test('a refused search form is a miss, not a hit', async () => {
  const { search } = server(() => undefined)
  assert.equal(await judgeBodyProbe(search, 7, 'invoice', newBodyProbeForms(), control), 'none')
})

test('a dropped connection is not swallowed', async () => {
  const search = async () => { throw new Error('gone') }
  await assert.rejects(judgeBodyProbe(search, 7, 'invoice', newBodyProbeForms(), control))
})

// ── the verdict ────────────────────────────────────────────────────────────

test('most messages found = supported', () => {
  assert.deepEqual(bodySearchVerdict(['body', 'body', 'body']), { verdict: 'supported', form: 'body' })
  assert.deepEqual(bodySearchVerdict(['body', 'body', 'none']), { verdict: 'supported', form: 'body' })
})

test('any message found only by TEXT makes TEXT the form', () => {
  assert.deepEqual(bodySearchVerdict(['body', 'text', 'body']), { verdict: 'supported', form: 'text' })
  assert.deepEqual(bodySearchVerdict(['text', 'text']), { verdict: 'supported', form: 'text' })
})

test('nothing found in two or more messages = unsupported', () => {
  assert.deepEqual(bodySearchVerdict(['none', 'none']), { verdict: 'unsupported' })
  assert.deepEqual(bodySearchVerdict(['none', 'none', 'none']), { verdict: 'unsupported' })
})

test('too little or a split result = unknown', () => {
  assert.deepEqual(bodySearchVerdict([]), { verdict: 'unknown' })
  assert.deepEqual(bodySearchVerdict(['none']), { verdict: 'unknown' })
  assert.deepEqual(bodySearchVerdict(['body', 'none']), { verdict: 'unknown' })
  assert.deepEqual(bodySearchVerdict(['body', 'none', 'none']), { verdict: 'unknown' })
})

test('a single hit is enough when it is the only message probed', () => {
  assert.deepEqual(bodySearchVerdict(['body']), { verdict: 'supported', form: 'body' })
})

// ── when to probe ──────────────────────────────────────────────────────────

test('due when never probed, forced, or old', () => {
  const now = Date.parse('2026-12-13T12:00:00Z')
  const daysAgo = days => new Date(now - days * 86_400_000).toISOString()
  assert.equal(bodySearchDue(undefined, now, false), true)
  assert.equal(bodySearchDue({ verdict: 'supported', checkedAt: daysAgo(1) }, now, true), true)
  assert.equal(bodySearchDue({ verdict: 'supported', checkedAt: daysAgo(29) }, now, false), false)
  assert.equal(bodySearchDue({ verdict: 'unsupported', checkedAt: daysAgo(30) }, now, false), true)
  assert.equal(bodySearchDue({ verdict: 'unknown', checkedAt: daysAgo(0.5) }, now, false), false)
  assert.equal(bodySearchDue({ verdict: 'unknown', checkedAt: daysAgo(1) }, now, false), true)
  assert.equal(bodySearchDue({ verdict: 'supported', checkedAt: 'garbage' }, now, false), true)
})
