/**
 * Whether a mail server really searches message text, decided from a probe
 * (#330). The IMAP half — downloading a text part, running the searches —
 * lives in imap-client.ts (`probeBodySearch`); the sync decides when
 * (imap-sync.ts). This file holds the rules, with no imports, so
 * `pnpm test:imap-body-search` can load it into plain Node.
 *
 * Why it exists: `search-emails`' `text` is the server's own SEARCH, and some
 * servers (Lark Suite) accept `UID SEARCH BODY` and answer nothing for every
 * word. Every folder answers without error, so the result reads as "no email
 * contains this" — a confident false negative on every body search.
 *
 * How a probe works: take a recent synced INBOX message, download its text
 * part, pick one word from it, and ask the server `UID SEARCH UID <n> BODY
 * <word>` — one round trip that must find exactly that message. `TEXT` is tried
 * when `BODY` misses. Rules easy to undo:
 *
 * - **The word never leaves the probe.** It is message content: never logged,
 *   stored or cached. What is kept is the verdict and which form worked.
 * - **A hit is believed only after a control.** The first time a form finds a
 *   message, the same search runs with a word no mail contains; a server that
 *   finds the message again ignores the criterion and would answer every search
 *   with unfiltered pages, so that form is discarded.
 * - **Words in the headers are never probed with.** `TEXT` matches headers too,
 *   so a word that is also in the subject would pass on a server that searches
 *   headers only.
 * - **ASCII letters only.** A non-ASCII word makes imapflow send `CHARSET
 *   UTF-8`, which some servers refuse — a different question from whether they
 *   search text at all.
 */

export type BodySearchVerdict = 'supported' | 'unsupported' | 'unknown'
export type BodySearchForm = 'body' | 'text' | 'gmail'
/** The two IMAP search keys a probe tries, in this order. */
export type BodyProbeForm = 'body' | 'text'
/** What one probed message showed: which search found it, or that none did. */
export type BodyProbeOutcome = BodyProbeForm | 'none'

export interface BodySearchJudgement {
  verdict: BodySearchVerdict
  /** Present with `supported`: the search to send. */
  form?: BodySearchForm
}

/** How much of a body a probe word is picked from: some servers index only a prefix. */
const PROBE_TEXT_CHARS = 4000
const PROBE_WORD = /^[A-Za-z]{6,20}$/
/** A verdict is good for this long, then probed again: servers change. */
const RECHECK_MS = 30 * 86_400_000
/** A probe that could not decide is tried again after this long. */
const RETRY_UNKNOWN_MS = 86_400_000

/**
 * One word from a message's text to search for, or undefined when it has none
 * fit for a probe.
 *
 * Only whole whitespace-separated tokens of 6–20 ASCII letters, once leading
 * and trailing punctuation is gone — so no URL fragment, address, number or
 * hyphenated word, each of which a server may tokenize its own way. Never one
 * that appears, even as part of a longer word, in `headers` (subject, sender,
 * recipients). Taken from the middle of what qualifies, away from greetings and
 * signatures.
 */
export function bodyProbeWord(text: string, headers: readonly string[]): string | undefined {
  const excluded = headers.join(' ').toLowerCase()
  const words: string[] = []
  for (const raw of text.slice(0, PROBE_TEXT_CHARS).split(/\s+/)) {
    // Quotes, brackets and sentence punctuation around a word, nothing else:
    // `user@host`, `https://…`, `well-known`, `100%` keep a character the
    // pattern refuses.
    const token = raw.replace(/^[("'[<*_]+/, '').replace(/[)"'\]>*_.,;:!?]+$/, '')
    if (!PROBE_WORD.test(token)) continue
    if (excluded.includes(token.toLowerCase())) continue
    words.push(token)
  }
  return words[Math.floor(words.length / 2)]
}

/** A word no real mail contains, for the control search. */
export function bodyProbeControlWord(random: () => number = Math.random): string {
  let word = 'zqx'
  for (let i = 0; i < 11; i++) word += String.fromCharCode(97 + Math.floor(random() * 26))
  return word
}

/**
 * Which text parts to probe first: a server that searches the raw text rather
 * than the decoded text fails on base64 for reasons that have nothing to do
 * with whether it searches at all.
 */
export function bodyProbeEncodingRank(encoding: string | undefined): number {
  const value = encoding?.toLowerCase()
  if (!value || value === '7bit' || value === '8bit' || value === 'binary') return 0
  if (value === 'base64') return 2
  return 1
}

/**
 * One search, restricted to one message. `true` = the server found it, `false`
 * = it did not, `undefined` = the server refused the search (a tagged NO or
 * BAD). A dropped connection throws rather than answering.
 */
export type BodyProbeSearch = (uid: number, form: BodyProbeForm, word: string) => Promise<boolean | undefined>

/** What a probe learned about the forms across the messages it tried. */
export interface BodyProbeForms {
  /** Forms whose control search found a message: the server ignores them. */
  ignored: Set<BodyProbeForm>
  /** Forms whose control search came back empty: their hits are believed. */
  verified: Set<BodyProbeForm>
}

export function newBodyProbeForms(): BodyProbeForms {
  return { ignored: new Set(), verified: new Set() }
}

/**
 * Probe one message: `BODY`, then `TEXT`, stopping at the first form that
 * finds it. A form's first hit runs the control search; a control that finds
 * the message marks the form ignored for every later message too.
 */
export async function judgeBodyProbe(
  search: BodyProbeSearch,
  uid: number,
  word: string,
  forms: BodyProbeForms,
  control: () => string = bodyProbeControlWord,
): Promise<BodyProbeOutcome> {
  for (const form of ['body', 'text'] as const) {
    if (forms.ignored.has(form)) continue
    if (await search(uid, form, word) !== true) continue
    if (!forms.verified.has(form)) {
      if (await search(uid, form, control()) === true) {
        forms.ignored.add(form)
        continue
      }
      forms.verified.add(form)
    }
    return form
  }
  return 'none'
}

/**
 * The verdict from the messages probed.
 *
 * `supported` when more than half were found; the form is `text` when any
 * message was found only by `TEXT` (it covers the body too, so it misses
 * nothing `BODY` finds), else `body`. `unsupported` when at least two were
 * probed and none was found. Anything else — nothing probed, one message, a
 * split result — is `unknown`, which leaves `search-emails` as it was.
 */
export function bodySearchVerdict(outcomes: readonly BodyProbeOutcome[]): BodySearchJudgement {
  const body = outcomes.filter(outcome => outcome === 'body').length
  const text = outcomes.filter(outcome => outcome === 'text').length
  if (outcomes.length && body + text > outcomes.length / 2) {
    return { verdict: 'supported', form: text > 0 ? 'text' : 'body' }
  }
  if (body + text === 0 && outcomes.length >= 2) return { verdict: 'unsupported' }
  return { verdict: 'unknown' }
}

/**
 * Whether the sync should probe now: forced (Sync now), never probed, an
 * undecided probe a day old, or a verdict a month old.
 */
export function bodySearchDue(
  state: { verdict?: BodySearchVerdict, checkedAt?: string } | undefined,
  now: number,
  force: boolean,
): boolean {
  if (force || !state?.verdict || !state.checkedAt) return true
  const age = now - Date.parse(state.checkedAt)
  if (!Number.isFinite(age)) return true
  return age >= (state.verdict === 'unknown' ? RETRY_UNKNOWN_MS : RECHECK_MS)
}
