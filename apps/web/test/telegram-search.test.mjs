// Checks for how Telegram message search classifies a search term
// (server/utils/telegram-search.ts), and that its CJK character class is the
// one the bridge migration's functions split text with.
//
//   pnpm test:telegram-search
//
// Node loads the .ts module directly (type stripping, Node >= 22.18); it
// imports nothing, for this reason.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { classifyTelegramTerm, TELEGRAM_CJK_CLASS } from '../server/utils/telegram-search.ts'

const MIGRATION = new URL('../../telegram-bridge/src/migrations/0010_messages_text_fts.sql', import.meta.url)

test('words in scripts with spaces go to the index', () => {
  for (const term of ['invoice', 'ok', 'O\'Neil', 'e-mail', 'bob@example.com', 'a.b.c', 'встреча', '2024', 'مرحبا']) {
    assert.equal(classifyTelegramTerm(term), 'index', term)
  }
})

test('two or more CJK characters in a row go to the index', () => {
  for (const term of ['东京', '东京站', '的是', 'こんにちは', '서울', 'สวัสดี', 'iPhone東京']) {
    assert.equal(classifyTelegramTerm(term), 'index', term)
  }
})

test('a lone CJK character beside other tokens is indexed and rechecked', () => {
  for (const term of ['5月', 'iPhone東', '第1章', 'A東B', '东京-站']) {
    assert.equal(classifyTelegramTerm(term), 'index-recheck', term)
  }
})

test('only lone CJK characters is refused', () => {
  for (const term of ['月', '집', '第-章', '月!', '東、京']) {
    assert.equal(classifyTelegramTerm(term), 'refuse', term)
  }
})

test('no letters or digits at all is a filter', () => {
  for (const term of ['👍', '?!', '...', '🔥🔥', '—']) {
    assert.equal(classifyTelegramTerm(term), 'filter', term)
  }
})

test('the CJK class is the one the migration splits text with', () => {
  const sql = readFileSync(MIGRATION, 'utf8')
  // Character for character, in both places the functions use it.
  assert.ok(sql.includes(`'^[${TELEGRAM_CJK_CLASS}]+$'`), 'search_segment run test')
  assert.ok(sql.includes(`'([${TELEGRAM_CJK_CLASS}]+|[^${TELEGRAM_CJK_CLASS}]+)'`), 'search_segment split')
})
