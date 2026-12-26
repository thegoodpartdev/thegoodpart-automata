// Which LID ↔ phone-number links are acted on, from message rows and from
// Baileys' mapping (server/utils/lid-link-rules.ts, #116 / #117).
//
//   pnpm test:lid-links
//
// Node loads the .ts module directly (type stripping, Node >= 22.18); it
// imports nothing, for this reason. Ids below are made up.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lidsWithoutRowLink, mappedPairs, shapeLinks } from '../server/utils/lid-link-rules.ts'

const L1 = '111@lid'
const L2 = '222@lid'
const L3 = '333@lid'
const P1 = '9001@s.whatsapp.net'
const P2 = '9002@s.whatsapp.net'
const P3 = '9003@s.whatsapp.net'

test('rows alone: an alternate on a LID chat links it, a bare LID chat stays unlinked', () => {
  const links = shapeLinks([{ jid: L1, alt: P1 }, { jid: L1, alt: null }, { jid: L2, alt: null }])
  assert.equal(links.pnOf.get(L1), P1)
  assert.equal(links.lidOf.get(P1), L1)
  assert.equal(links.unlinkedLids, 1)
  assert.equal(links.ambiguous, 0)
})

test('the mapping links a LID chat whose rows say nothing', () => {
  const links = shapeLinks([{ jid: L2, alt: null }], new Map([[L2, P2]]))
  assert.equal(links.pnOf.get(L2), P2)
  assert.equal(links.unlinkedLids, 0)
})

test('rows and mapping agreeing is one link, not an ambiguity', () => {
  const links = shapeLinks([{ jid: L1, alt: P1 }], new Map([[L1, P1]]))
  assert.equal(links.pnOf.get(L1), P1)
  assert.equal(links.ambiguous, 0)
})

test('rows and mapping disagreeing drops the LID: neither source is preferred', () => {
  const links = shapeLinks([{ jid: L1, alt: P1 }], new Map([[L1, P2]]))
  assert.equal(links.pnOf.has(L1), false)
  assert.equal(links.lidOf.has(P1), false)
  assert.equal(links.lidOf.has(P2), false)
  assert.equal(links.unlinkedLids, 1)
  assert.equal(links.ambiguous, 1)
})

test('a number claimed by two LIDs, one per source, links neither', () => {
  const links = shapeLinks([{ jid: L1, alt: P1 }, { jid: L2, alt: null }], new Map([[L2, P1]]))
  assert.equal(links.pnOf.size, 0)
  assert.equal(links.unlinkedLids, 2)
  assert.equal(links.ambiguous, 2)
})

test('a mapping pair for a LID that is not a chat here makes no chat and no link', () => {
  const links = shapeLinks([{ jid: L1, alt: null }], new Map([[L3, P3]]))
  assert.equal(links.pnOf.size, 0)
  assert.equal(links.unlinkedLids, 1)
})

test('a phone-number chat\'s row is never evidence for the reverse link', () => {
  const links = shapeLinks([{ jid: P1, alt: L1 }])
  assert.equal(links.lidOf.size, 0)
  assert.equal(links.unlinkedLids, 0)
})

test('malformed values are ignored, never repaired', () => {
  const links = shapeLinks(
    [{ jid: '444:2@lid', alt: P1 }, { jid: L1, alt: '9001' }, { jid: L2, alt: null }],
    new Map([[L2, '+9002']]),
  )
  assert.equal(links.pnOf.size, 0)
  assert.equal(links.unlinkedLids, 2)
})

test('only LID chats with no row alternate are asked about, sorted and once each', () => {
  const asked = lidsWithoutRowLink([
    { jid: L3, alt: null },
    { jid: L1, alt: P1 },
    { jid: L1, alt: null },
    { jid: L2, alt: null },
    { jid: L2, alt: null },
    { jid: P1, alt: null },
    { jid: '555@lid', alt: 'garbage' },
  ])
  assert.deepEqual(asked, ['222@lid', '333@lid', '555@lid'])
})

test('mappedPairs keeps only sent keys with phone-number-shaped answers', () => {
  const pairs = mappedPairs([L1, L2, L3], {
    lids: { [L1]: P1, [L2]: null, [L3]: '9003', '999@lid': P2 },
    pns: { [P3]: L3 },
  })
  assert.deepEqual([...pairs], [[L1, P1]])
})

test('mappedPairs on a body that is not the route\'s shape answers nothing', () => {
  assert.equal(mappedPairs([L1], null).size, 0)
  assert.equal(mappedPairs([L1], 'Cannot POST /chat/lidMapping/x').size, 0)
  assert.equal(mappedPairs([L1], { lids: [P1] }).size, 0)
  assert.equal(mappedPairs([L1], { lids: { ['__proto__']: P1 } }).size, 0)
})
