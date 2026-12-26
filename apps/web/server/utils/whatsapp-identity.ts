import type { AppInstance } from './app-db'
import { canReadMessages, readLidLinks } from './evolution-db'
import { createEvolutionClient, credentialsForInstance } from './evolution'
import { lidsWithoutRowLink, mappedPairs, shapeLinks } from './lid-link-rules'
import { staleWhileFailing } from './lookup-cache'

/**
 * One WhatsApp person, two chat ids: which LID and which phone-number JID belong
 * together on this account.
 *
 * WhatsApp addresses a person either by phone number (`…@s.whatsapp.net`) or by
 * a LID (`…@lid`, a privacy alias whose digits are **not** a phone number), and
 * Evolution stores each message under whichever one that message used. Someone
 * who moved from one to the other is two chats in `"Message"`, each holding part
 * of the conversation (#118).
 *
 * **Only links WhatsApp gave us, never constructed.** Two sources, both about
 * a LID chat itself: `key.remoteJidAlt` on that chat's own rows
 * (`readLidLinks`), and, for LID chats whose rows carry none, Baileys' LID →
 * phone-number mapping through the fork's `POST /chat/lidMapping/{instance}`
 * (#117, `mappedLinks`). Nothing is derived from digits, names or another
 * account's data, and the shape checks in `lid-link-rules.ts` validate a value —
 * they never build one. "Never normalise JIDs locally" stands.
 *
 * **Can be partial (#116).** History import never carries the alternate form,
 * stock Evolution has no mapping route, and Baileys answers `null` for a LID it
 * never learned (mostly older accounts). Absence here means "unknown", never
 * "this person has no phone number".
 *
 * **A link is acted on only when it is one-to-one both ways**, over both sources
 * pooled. A LID seen with two numbers (a number re-registered, or rows and
 * mapping disagreeing) or a number seen with two LIDs is dropped from every use —
 * merging, `phoneNumber`, scope messages — rather than guessed between.
 *
 * Nothing here decides scope. A link says two ids are one person; whether a
 * token may read either is still `mcp-scope.ts`, over literal JIDs.
 */
export interface LidLinks {
  /** LID JID → its phone-number JID. */
  pnOf: ReadonlyMap<string, string>
  /** Phone-number JID → its LID JID. */
  lidOf: ReadonlyMap<string, string>
  /** LID chats on this account with no accepted link. */
  unlinkedLids: number
  /**
   * The links were actually read. False when the read failed and nothing was
   * cached, or when the connection has no message database to read them from —
   * the caller says "could not check" rather than "not linked".
   */
  available: boolean
}

const NO_LINKS: LidLinks = { pnOf: new Map(), lidOf: new Map(), unlinkedLids: 0, available: false }

/**
 * Thirty minutes. The read is a walk of the account's chats plus a small
 * partial index — or, without the indexes docs/whatsapp.md recommends, a scan of
 * every LID-chat row (#130, #222) — plus the mapping batches, and what it finds
 * changes rarely: links appear when live traffic carries one or Baileys learns
 * one, and a chat that shows up merged half an hour late costs nothing. Every surface — listing, reading, searching, the picker — reads
 * through this one cache, so within a snapshot they all agree on who is linked.
 * A failed read is retried after a minute, not half an hour.
 */
const resolveLinks = staleWhileFailing<LidLinks>({
  ttlMs: 30 * 60_000,
  retryTtlMs: 60_000,
  empty: NO_LINKS,
})

/**
 * This account's accepted links. Never throws: a failed read serves the last
 * good answer, or `available: false` when there is none.
 */
export async function lidLinks(instance: AppInstance): Promise<LidLinks> {
  // Without a message database there is nothing to read the links from, and the
  // listing falls back to `findChats`, which knows nothing about them either.
  if (!canReadMessages(instance)) return NO_LINKS

  return await resolveLinks(instance.id, async () => {
    try {
      return await readLinks(instance)
    }
    catch (error) {
      console.error(`[identity] could not read LID links for connection ${instance.id}:`, error)
      return undefined
    }
  })
}

/**
 * Most LID chats asked about per refresh, and the batch the route accepts. These
 * are reads of Baileys' stored mapping, not WhatsApp lookups: 25 batches took
 * about 0.5 s on both hosted servers (2026-12-26). Chats past the cap are never
 * asked about, since every refresh takes the same sorted ones, so keep it above
 * the largest accounts: 2,000 was not (one had 3,091 LID chats).
 */
const MAX_MAPPED_LIDS = 5000
const MAPPING_BATCH = 200
/** The whole mapping read, every batch included. A refresh is awaited by readers. */
const MAPPING_BUDGET_MS = 8_000

/** Connections whose server has no mapping route: stock Evolution. */
const noMappingRoute = new Set<string>()

/**
 * Baileys' LID → phone-number mapping for `lids`, through the fork's
 * `POST /chat/lidMapping/{instance}` (#117). Never throws: any failure answers
 * with whatever batches already came back, and the links fall back to rows.
 *
 * Authenticated with the connection's own key, like every other per-account
 * call — never a global key. Only LID → phone number is asked, which reads the
 * stored mapping and works while a session is loaded; the other direction can
 * make WhatsApp lookups and is not needed here.
 */
async function mappedLinks(instance: AppInstance, lids: readonly string[]): Promise<Map<string, string>> {
  const pairs = new Map<string, string>()
  if (lids.length === 0 || noMappingRoute.has(instance.id)) return pairs

  const creds = credentialsForInstance(instance)
  if (!creds) return pairs
  const client = createEvolutionClient(creds)
  const deadline = Date.now() + MAPPING_BUDGET_MS
  const asked = lids.slice(0, MAX_MAPPED_LIDS)

  for (let i = 0; i < asked.length; i += MAPPING_BATCH) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      console.warn(`[identity] LID mapping for connection ${instance.id} stopped at ${i} of ${asked.length}: out of time`)
      break
    }
    const batch = asked.slice(i, i + MAPPING_BATCH)
    try {
      const body = await client(`/chat/lidMapping/${encodeURIComponent(instance.name)}`, {
        method: 'POST',
        body: { lids: batch },
        timeout: remaining,
      })
      for (const [lid, pn] of mappedPairs(batch, body)) pairs.set(lid, pn)
    }
    catch (error) {
      const status = (error as { statusCode?: number })?.statusCode
      if (status === 404 && isMissingRoute(error)) {
        // No such route: a stock server. Asked once per process, not every refresh.
        noMappingRoute.add(instance.id)
        console.info(`[identity] connection ${instance.id}: Evolution server has no LID mapping route; links come from message rows only`)
      }
      else {
        console.warn(`[identity] LID mapping for connection ${instance.id} failed (${status ?? 'no answer'}); links come from message rows only`)
      }
      break
    }
  }

  if (lids.length > MAX_MAPPED_LIDS) {
    console.warn(`[identity] connection ${instance.id}: ${lids.length - MAX_MAPPED_LIDS} LID chat(s) not asked about (cap ${MAX_MAPPED_LIDS})`)
  }
  return pairs
}

/**
 * Whether a 404 means "this server has no such route" rather than "no such
 * instance". Stock 2.3.7 and the fork answer both with the same body shape from
 * one catch-all (`src/main.ts`), told apart only by the text: an unknown route
 * is `Cannot POST <path>`, a missing instance `The "<name>" instance does not
 * exist` (fork checked live, 2.3.7 from its source, 2026-12-25).
 */
function isMissingRoute(error: unknown): boolean {
  const message = (error as { data?: { response?: { message?: unknown } } })?.data?.response?.message
  const first = Array.isArray(message) ? message[0] : undefined
  return typeof first === 'string' && first.startsWith('Cannot POST ')
}

async function readLinks(instance: AppInstance): Promise<LidLinks> {
  const rows = await readLidLinks(instance)
  const mapping = await mappedLinks(instance, lidsWithoutRowLink(rows))
  const { pnOf, lidOf, unlinkedLids, ambiguous } = shapeLinks(rows, mapping)

  // Counted, never named: the ids are personal data and a count is what an
  // operator needs to know the rule fired.
  if (ambiguous) console.warn(`[identity] ${ambiguous} LID link(s) left unlinked: seen with more than one counterpart`)

  return { pnOf, lidOf, unlinkedLids, available: true }
}

/** The other id of a linked person, or nothing. */
export function linkedJidOf(links: LidLinks, jid: string): string | undefined {
  return links.pnOf.get(jid) ?? links.lidOf.get(jid)
}

/**
 * The id a linked person is listed under: the LID. Unlinked ids, groups and
 * anything else come back unchanged.
 *
 * The LID because a send to it lands in the existing LID conversation (#114),
 * and because people move from phone-number to LID addressing, not back — on
 * every split pair measured, the phone-number chat ended before the LID one began.
 */
export function canonicalJid(links: LidLinks, jid: string): string {
  return links.lidOf.get(jid) ?? jid
}

/**
 * The bare phone number behind a LID chat, when WhatsApp revealed it. Digits as
 * stored, like `ChatSummary.number` — no formatting, which needs country rules
 * this app never applies locally.
 */
export function phoneNumberBehind(links: LidLinks, lid: string): string | undefined {
  return links.pnOf.get(lid)?.split('@')[0]
}

/**
 * The phone number a chat's own JID spells, or nothing. Only a phone-number JID
 * carries one: a LID's local part is a privacy alias, and handing it out as a
 * number is what leads a model to send to it as one — reaching whoever owns
 * that number, if anyone. Every `number` field goes through here.
 */
export function phoneNumberOf(jid: string): string | undefined {
  return jid.endsWith('@s.whatsapp.net') ? jid.split('@')[0] : undefined
}
