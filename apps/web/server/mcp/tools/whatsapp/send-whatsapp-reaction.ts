import { z } from 'zod'
import type { AppInstance } from '~~/server/utils/app-db'
import type { MessageRecord } from '~~/server/utils/evolution-db'

/**
 * React to one stored WhatsApp message from the connected account.
 *
 * The tracking problem this exists for: the OVP review app marks a driver's
 * delivery post as done in its own database, but the people in the WhatsApp
 * group only see that fact where the work happens — as a 👍 on the post.
 * Until now that reaction was placed by hand, one post at a time; this tool
 * lets the review server place it the moment it flips the case state.
 *
 * **The reaction key comes from the stored record, never from the caller.**
 * A reaction targets the message's full key — `remoteJid`, `fromMe`, `id`
 * and, in a group, the `participant` who sent it. The participant is not
 * optional decoration: WhatsApp identifies a group message by
 * (group, id, sender), so a reaction whose key lacks the participant is
 * accepted by the server and then never rendered — it cannot be attached
 * to any message. Evolution forwards the key verbatim into Baileys
 * (`reactionMessage` → `react: { key, text }`, no lookup, no completion),
 * so nothing downstream can repair a key that was incomplete here. Trusting
 * a caller-supplied jid as the remoteJid would break the moment a chat is
 * stored under a different JID than the token named. So the message is
 * looked up in the newest history — the same bounded scan forward-message.ts
 * uses — and the reaction is sent with the record's own key, participant
 * included when the record has one.
 *
 * **Guard chain: read like read-messages, send like send-text-message.** The
 * chat must be in this token's allowed list at all: `expandChat` puts only
 * the in-scope JIDs into the query, and because a reaction is outward-facing
 * — everyone in the chat sees it — the send guards apply too
 * (`assertNotBareLid`, then `assertNumberAllowed`, which fails closed).
 *
 * **No disclaimer, ever.** The send disclaimer exists because a text is the
 * model's own words; a reaction is a marker on somebody else's message, and
 * appending a sign-off to it is meaningless. `sendDisclaimer` is deliberately
 * not read here.
 *
 * **Removing is an empty string.** WhatsApp's protocol models "take my
 * reaction off this message" as an update with an empty text; Evolution
 * passes it through (`reaction: ""`). The review app uses that when a case
 * is reopened, so the group does not read a done-marker on work that is
 * open again.
 *
 * **HD dual uploads react on the visible parent.** An HD image send stores
 * two rows: the standard-quality parent — the message the group actually
 * sees and reacts to — and the HD child (`associatedChildMessage`,
 * association type 10). A reaction on the child is accepted and then never
 * rendered, exactly like a key without its participant. When the stored
 * record is an HD child, the key is redirected to its `parentMessageKey`;
 * the parent's own row may have been cleaned up, but the association
 * payload carries its full identity, and the group participant of the
 * child — the same sender — completes it.
 */

const SCAN_PAGE_SIZE = 200
const SCAN_MAX_PAGES = 15

export default defineKindTool({
  name: 'send-whatsapp-reaction',
  kind: 'whatsapp',
  title: 'Send WhatsApp reaction',
  description:
    'React to one stored message from the connected account — a single emoji '
    + 'placed on the message in its chat, exactly like a hand-tapped reaction. '
    + 'Pass the `jid` of the chat and the `messageId` exactly as read-messages '
    + 'or search-messages returned them. `reaction` is one emoji (default 👍); '
    + 'an empty string removes this account\'s reaction from the message again. '
    + 'The chat must be in this token\'s allowed list — checked like a send, '
    + 'because everyone in the chat sees a reaction. The account must be in the '
    + '`open` state — check with get-connection-status first. Reactions on media '
    + 'messages behave exactly like reactions on text — nothing is opened or '
    + 'displayed to place one, which makes this the reliable path where a '
    + 'client UI sometimes refuses to react in the list. When the message is '
    + 'the HD copy of a dual upload, the reaction is placed on the visible '
    + 'standard message it belongs to, so the group actually sees it. '
    + 'Only recent history is '
    + 'scanned for the id: when the tool cannot find the message, re-read the '
    + 'chat to confirm the id and recency before retrying.',
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    // Placing the same emoji twice is one reaction, not two — WhatsApp
    // updates the reaction, it does not stack them.
    idempotentHint: true,
    openWorldHint: true,
  },
  // One small JSON-RPC call to Evolution, no bytes moved: not expensive.
  expensive: false,
  inputSchema: {
    jid: z.string().min(1).describe(
      'The chat the message lives in, exactly as list-chats or read-messages return it '
      + '(e.g. 120363414123201385@g.us or 79972425314508@lid)',
    ),
    messageId: z.string().min(1).describe(
      'The message\'s id, exactly as read-messages or search-messages returned it',
    ),
    reaction: z.string().max(16).default('👍').describe(
      'One emoji to place as this account\'s reaction (default 👍). '
      + 'Pass an empty string to remove this account\'s reaction from the message.',
    ),
  },
  handler: async ({ jid, messageId, reaction }) => {
    const { instance, scope } = useMcpAuth()

    // ---- Send guards of send-text-message, unchanged. ----
    // A reaction is outward-facing: everyone in the chat sees it, so the same
    // permission applies. LID first, so stripped digits are refused as that
    // rather than resolved as a phone number by the scope check.
    await assertNotBareLid(instance, jid)
    // Resolves through Evolution and compares exact JIDs; fails closed.
    await assertNumberAllowed(instance, scope, jid)

    // ---- Read scope of read-messages, unchanged. ----
    // Throws 403 when the chat is not in this token's allowed list; returns
    // only the in-scope JIDs, and exactly those flow into the query.
    const links = await lidLinks(instance)
    const chat = expandChat(scope, links, jid)

    const key = await messageKeyById(instance, chat.jids, messageId)
    if (!key) {
      throw createError({
        statusCode: 404,
        message:
          `No readable message with id "${messageId}" in this chat's recent history. `
          + 'Re-read the chat with read-messages to confirm the id — it must be the one that tool returned, '
          + 'and the message must be within the newest few thousand.',
      })
    }

    const evolution = useEvolutionClient()
    let result: Record<string, unknown>
    try {
      result = await evolution<Record<string, unknown>>(`/message/sendReaction/${encodeURIComponent(instance.name)}`, {
        method: 'POST',
        body: { key, reaction },
      })
    }
    catch (error) {
      // Evolution's reason lives in the response body, which the raw FetchError
      // drops — see relayEvolutionSendError.
      relayEvolutionSendError(error, jid, instance.id)
    }
    // A 200 means Evolution queued the reaction, not that WhatsApp took it;
    // same ack discipline as a text send (see send-text-message).
    watchSendAck(instance, result)
    return { ...result, reactedTo: { jid: key.remoteJid, messageId: key.id }, reaction }
  },
})

interface StoredKey {
  remoteJid: string
  fromMe: boolean
  id: string
  /**
   * The sender's JID — present only in a group, absent in a 1:1 chat. A group
   * reaction without it is silently never rendered (see the header comment);
   * it must be the record's own value, because that is the identity WhatsApp
   * itself attached to the message.
   */
  participant?: string
}

interface HdAssociation {
  associationType?: unknown
  parentMessageKey?: unknown
}

/**
 * When the stored record is the HD child of a dual upload (association type
 * 10), the key of the message WhatsApp renders and reacts to: its parent.
 * The child itself never shows a reaction — the same silent no-op as a
 * group key without its participant. The parent's row may be gone (the read
 * feed drops standard copies and one-off cleanups delete them), but the
 * association payload names the parent with `id`, `fromMe` and `remoteJid`;
 * the participant comes from the child, whose sender is the same person.
 */
function hdParentKey(record: MessageRecord, child: StoredKey): StoredKey | undefined {
  const message = record.message as { messageContextInfo?: HdAssociation } | null | undefined
  const association = message?.messageContextInfo?.messageAssociation
  if (association?.associationType !== 10 && association?.associationType !== '10') return undefined
  const parent = association?.parentMessageKey as { id?: unknown, fromMe?: unknown, remoteJid?: unknown } | undefined
  if (typeof parent?.id !== 'string' || !parent.id) return undefined
  const key: StoredKey = {
    remoteJid: typeof parent.remoteJid === 'string' && parent.remoteJid ? parent.remoteJid : child.remoteJid,
    fromMe: parent.fromMe === true,
    id: parent.id,
  }
  if (child.participant) key.participant = child.participant
  return key
}

/**
 * The stored message's own key, or undefined when the id is not in the newest
 * `SCAN_PAGE_SIZE * SCAN_MAX_PAGES` messages of these chats. The key is what
 * the reaction targets, so it is taken verbatim from the record — remoteJid,
 * fromMe and the group participant included.
 */
async function messageKeyById(instance: AppInstance, jids: readonly string[], messageId: string): Promise<StoredKey | undefined> {
  for (let page = 1; page <= SCAN_MAX_PAGES; page++) {
    const { records } = await listMessagesPage(instance, { jids, limit: SCAN_PAGE_SIZE, page })
    const hit = (records as MessageRecord[]).find((record) => record.key?.id === messageId)
    if (hit?.key?.remoteJid && typeof hit.key.id === 'string') {
      const key: StoredKey = {
        remoteJid: hit.key.remoteJid,
        fromMe: hit.key.fromMe === true,
        id: hit.key.id,
      }
      if (typeof hit.key.participant === 'string' && hit.key.participant) {
        key.participant = hit.key.participant
      }
      // HD child: react to the visible parent, not the never-rendered child.
      return hdParentKey(hit, key) ?? key
    }
    if (!records.length) break
  }
  return undefined
}
