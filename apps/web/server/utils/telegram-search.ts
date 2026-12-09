/**
 * How Telegram message search treats one search term, once the bridge's
 * full-text index exists (`messages_text_fts`, bridge migration
 * `0010_messages_text_fts.sql`). Imports nothing, so `pnpm test:telegram-search`
 * can load it into plain Node.
 *
 * The index splits message text the way `telegram.search_vector()` does:
 * words for most scripts; each run of 2+ Chinese, Japanese, Korean or Thai
 * characters as overlapping character pairs; a lone such character not at all.
 * A term is matched by `telegram.search_query()`, which splits it the same way.
 * What that means for a term is decided here, before any SQL runs:
 *
 * - `index`: it yields at least one token; the index finds it.
 * - `index-recheck`: as `index`, but it also holds a lone CJK character, which
 *   the index never stored. Its other tokens narrow the rows through the index,
 *   and an `ILIKE` on the whole term checks the character itself.
 * - `filter`: no letters or digits at all (emoji, punctuation). The index has
 *   nothing to offer; an `ILIKE` filters the rows the other terms found.
 * - `refuse`: its only letters are lone CJK characters (`月`, `第-章`). Nothing in
 *   the index can find it, and an `ILIKE` alone over a large account is a scan of
 *   every message, so the caller is asked for two characters in a row instead.
 */

/**
 * The scripts split into character pairs: kana, CJK ideographs, Hangul
 * syllables, Thai. **The same text as in the bridge migration**, character for
 * character — `test/telegram-search.test.mjs` reads the migration to hold the two
 * together. The index stores what the migration's functions produced when it was
 * built, so changing the class there means a new migration and a rebuilt index,
 * and changing it here alone means terms classified against splitting the index
 * never did.
 */
export const TELEGRAM_CJK_CLASS = '\\u3040-\\u30ff\\u3400-\\u9fff\\uac00-\\ud7af\\u0e00-\\u0e7f'

const CJK_RUN = new RegExp(`[${TELEGRAM_CJK_CLASS}]+`, 'gu')
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u

export type TelegramTermKind = 'index' | 'index-recheck' | 'filter' | 'refuse'

export function classifyTelegramTerm(term: string): TelegramTermKind {
  if (!LETTER_OR_DIGIT.test(term)) return 'filter'

  const runs = term.match(CJK_RUN) ?? []
  const pairs = runs.some(run => run.length >= 2)
  const lone = runs.some(run => run.length === 1)
  const otherWords = LETTER_OR_DIGIT.test(term.replace(CJK_RUN, ' '))

  if (!pairs && !otherWords) return 'refuse'
  return lone ? 'index-recheck' : 'index'
}

/**
 * How many of an account's newest messages a full-text search reads before it
 * turns to the index. A common word fills a page from them; a rare one does not,
 * and the index then finds every match. Measured on a copy of production
 * (Nov 2026): without this first step the planner, trusting a default estimate
 * for prefix searches, walked whole accounts computing `search_vector()` row by
 * row — up to 148 s for a word that matched nothing. With it, ~50–240 ms.
 */
export const TELEGRAM_SEARCH_WINDOW = 5000
