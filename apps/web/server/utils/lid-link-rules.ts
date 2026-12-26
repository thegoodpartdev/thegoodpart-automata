/**
 * Which LID ↔ phone-number links this app acts on, from the two kinds of
 * evidence it has. Pure and import-free, so `pnpm test:lid-links` loads it into
 * plain Node; `whatsapp-identity.ts` reads the evidence and owns the cache.
 *
 * Two sources, both WhatsApp's own word, never constructed here:
 *
 *   - **rows**: `key.remoteJidAlt` on a LID chat's own `"Message"` rows. Live
 *     traffic only; history import never carries it (#116).
 *   - **mapping**: Baileys' LID → phone-number store, read through the fork's
 *     `POST /chat/lidMapping/{instance}` (#117, fork PR #29). Covers chats whose
 *     rows say nothing, history-only ones included. Stock Evolution has no such
 *     route, so there it is simply absent.
 *
 * **Both are evidence about the LID chat itself**, never taken from another
 * chat's rows. That is the rule `shapeLinks` already kept for rows (a phone-number
 * chat's row is not read for the reverse link): a token scoped to the LID chat
 * may see the number WhatsApp gave for that LID, and nothing read out of a chat
 * it is not scoped to. The mapping is keyed on the LID we asked about, so it
 * keeps that rule.
 *
 * **Pooled, then accepted only one-to-one both ways.** A LID whose row and
 * mapping disagree has two numbers and is dropped, like a LID seen with two
 * numbers on its rows; so is a number claimed by two LIDs, whichever source
 * named each. Neither source is preferred: a disagreement means one of them is
 * wrong (GHSA-gr39-hf76-ppfv let a crafted call overwrite Baileys' mapping
 * before 7.2.2) and guessing which is the failure this module exists to avoid.
 *
 * Shapes are validated, never built: a value that is not `<digits>@lid` /
 * `<digits>@s.whatsapp.net` is ignored, so nothing here normalises a JID.
 */

export const LID_JID = /^\d+@lid$/
export const PHONE_JID = /^\d+@s\.whatsapp\.net$/

/** One row of `readLidLinks`: a LID chat, with an alternate it carried, if any. */
export interface LidEvidenceRow {
  jid: string
  alt: string | null
}

export interface ShapedLinks {
  /** LID JID → its phone-number JID. */
  pnOf: Map<string, string>
  /** Phone-number JID → its LID JID. */
  lidOf: Map<string, string>
  /** LID chats on this account with no accepted link. */
  unlinkedLids: number
  /** LIDs or numbers dropped for having more than one counterpart. */
  ambiguous: number
}

/**
 * The LID chats worth asking the mapping about: every LID chat whose own rows
 * carry no phone-number alternate. One with an alternate is already linked or
 * already ambiguous, and a second opinion can only drop it, never rescue it.
 * Sorted, so a capped request asks about the same chats every time.
 */
export function lidsWithoutRowLink(rows: readonly LidEvidenceRow[]): string[] {
  const all = new Set<string>()
  const withAlt = new Set<string>()
  for (const { jid, alt } of rows) {
    if (!LID_JID.test(jid)) continue
    all.add(jid)
    if (alt && PHONE_JID.test(alt)) withAlt.add(jid)
  }
  return [...all].filter(jid => !withAlt.has(jid)).sort()
}

/**
 * The links one `/chat/lidMapping` answer gives, for the LIDs that were sent.
 *
 * The route keys its answer by the value sent and answers `null` for a LID it
 * does not know. Only keys we sent and values shaped like a phone-number JID are
 * kept; anything else in the body (a key we never asked about, a device suffix,
 * a number in the wrong form) is dropped rather than repaired.
 */
export function mappedPairs(sent: readonly string[], body: unknown): Map<string, string> {
  const pairs = new Map<string, string>()
  const lids = (body as { lids?: unknown } | null)?.lids
  if (!lids || typeof lids !== 'object') return pairs
  const answers = lids as Record<string, unknown>
  for (const lid of sent) {
    if (!LID_JID.test(lid) || !Object.hasOwn(answers, lid)) continue
    const pn = answers[lid]
    if (typeof pn === 'string' && PHONE_JID.test(pn)) pairs.set(lid, pn)
  }
  return pairs
}

/**
 * The accepted links, from rows and (optionally) mapping pairs.
 *
 * Only the LID side's rows count as evidence — see the module comment. A mapping
 * pair names a LID chat only if that LID is a chat on this account: the mapping
 * is asked about LID chats only, and a pair for anything else is ignored rather
 * than made into a chat.
 */
export function shapeLinks(
  rows: readonly LidEvidenceRow[],
  mapping: ReadonlyMap<string, string> = new Map(),
): ShapedLinks {
  const lidChats = new Set<string>()
  const numbersOfLid = new Map<string, Set<string>>()
  const lidsOfNumber = new Map<string, Set<string>>()

  const note = (lid: string, pn: string) => {
    numbersOfLid.set(lid, (numbersOfLid.get(lid) ?? new Set()).add(pn))
    lidsOfNumber.set(pn, (lidsOfNumber.get(pn) ?? new Set()).add(lid))
  }

  for (const { jid, alt } of rows) {
    if (!LID_JID.test(jid)) continue
    lidChats.add(jid)
    if (alt && PHONE_JID.test(alt)) note(jid, alt)
  }

  for (const [lid, pn] of mapping) {
    if (lidChats.has(lid) && PHONE_JID.test(pn)) note(lid, pn)
  }

  const pnOf = new Map<string, string>()
  const lidOf = new Map<string, string>()
  let ambiguous = 0

  for (const [lid, numbers] of numbersOfLid) {
    const [pn] = numbers
    if (numbers.size !== 1 || lidsOfNumber.get(pn!)?.size !== 1) {
      ambiguous++
      continue
    }
    pnOf.set(lid, pn!)
    lidOf.set(pn!, lid)
  }

  let unlinkedLids = 0
  for (const lid of lidChats) if (!pnOf.has(lid)) unlinkedLids++

  return { pnOf, lidOf, unlinkedLids, ambiguous }
}
