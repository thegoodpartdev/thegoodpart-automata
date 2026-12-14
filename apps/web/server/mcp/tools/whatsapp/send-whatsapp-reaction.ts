import { z } from 'zod'
import { chatJidSchema } from '~~/server/utils/chat-jid'

const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' })

/**
 * One emoji, as WhatsApp renders a reaction: a single grapheme that is
 * pictographic (ZWJ sequences, skin tones and flags count as one). Anything
 * else is accepted by the server and then never shows, so it is refused here.
 */
function isSingleEmoji(value: string): boolean {
  return [...graphemes.segment(value)].length === 1 && /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(value)
}

/**
 * The parent's key when `message` is the stored payload of an HD dual upload's
 * child (`associationType` 10, `HD_IMAGE_DUAL_UPLOAD`): the visible copy the
 * child's `parentMessageKey` names. `participant` comes from the child — same
 * sender, so the same group participant — and so does the direction: the
 * association's `parentMessageKey.fromMe` is SENDER-relative (production,
 * 2026-12-14: an incoming pair carried `fromMe: true` there, and a reaction
 * keyed with it was accepted and then never rendered), while the child's own
 * stored key holds the direction as this account sees it. Undefined for every
 * other message.
 */
function hdParentKeyOf(
  message: unknown,
  child: { id: string, remoteJid: string, fromMe: boolean, participant?: string },
): { id: string, remoteJid: string, fromMe: boolean, participant?: string } | undefined {
  const association = (message as {
    messageContextInfo?: { messageAssociation?: { associationType?: unknown, parentMessageKey?: { id?: unknown, fromMe?: unknown, remoteJid?: unknown } } },
  } | null | undefined)?.messageContextInfo?.messageAssociation
  if (association?.associationType !== 10 && association?.associationType !== '10') return undefined
  const parent = association?.parentMessageKey
  if (typeof parent?.id !== 'string' || !parent.id) return undefined
  const key: { id: string, remoteJid: string, fromMe: boolean, participant?: string } = {
    id: parent.id,
    remoteJid: typeof parent.remoteJid === 'string' && parent.remoteJid ? parent.remoteJid : child.remoteJid,
    fromMe: child.fromMe,
  }
  if (child.participant) key.participant = child.participant
  return key
}

/**
 * Write tool: react to one stored message. The message is looked up inside the
 * requested chat only, and its stored key, including `participant` in a group,
 * is what Evolution reacts to.
 *
 * An HD dual upload is reacted to through its parent: WhatsApp renders the
 * pair through the standard copy and never displays the HD child, and a
 * reaction keyed to the child is accepted by the server and then never shown
 * (verified in production: 8/8 "sent", 0 errors, nothing rendered). When the
 * stored row is the HD child, the key is redirected to the parentMessageKey
 * its association names, so the emoji lands on the message people can see.
 *
 * Not `sends`: a reaction is one emoji with nowhere to put the disclaimer, so it
 * is exempt by decision. Based on #380 by Kush Patel.
 */
export default defineKindTool({
  name: 'send-whatsapp-reaction',
  kind: 'whatsapp',
  category: 'send',
  summary: 'Reacts to a message with an emoji, or removes a reaction.',
  title: 'React to WhatsApp message',
  description:
    'React to a WhatsApp message with an emoji, as the connected account. Pass the chat `jid` and the '
    + 'message `id` exactly as read-messages or search-messages returned them. An empty `emoji` removes the '
    + 'account\'s reaction. A photo sent in HD reads back as its HD copy; the reaction lands on '
    + 'the copy WhatsApp renders, so it shows on the photo either way. The account must be in the '
    + '`open` state. Everyone in the chat sees the reaction.',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    jid: chatJidSchema.describe('Chat identifier from list-chats or read-messages, exactly as returned'),
    messageId: z.string().min(1).max(200).regex(/^[A-Za-z0-9_-]+$/, 'a WhatsApp message id').describe('The message `id` from read-messages'),
    emoji: z.string().max(64).refine(value => value === '' || isSingleEmoji(value), 'one emoji, or an empty string to remove the reaction')
      .describe('One emoji, or an empty string to remove the reaction'),
  },
  handler: async ({ jid, messageId, emoji }) => {
    // Same scoped lookup as storedMessageKey (whatsapp-actions.ts), inlined
    // because the stored payload decides the target: an HD child's key is
    // redirected to its parent before anything is sent.
    const { instance, scope } = useMcpAuth()
    const chat = expandChat(scope, await lidLinks(instance), jid)
    const row = await findMessageInChats(instance, chat.jids, messageId)
    if (!row?.key?.id || !row.key.remoteJid) {
      throw createError({
        statusCode: 404,
        message: `No message with id ${messageId} in this chat. Pass a message id exactly as read-messages returned it, with the same jid. Nothing was sent.`,
      })
    }
    const child = { ...row.key, id: row.key.id, remoteJid: row.key.remoteJid }
    const key = hdParentKeyOf(row.message, child) ?? child
    const result = await sendWhatsApp('/message/sendReaction', key.remoteJid, {
      key: { id: key.id, remoteJid: key.remoteJid, fromMe: Boolean(key.fromMe), ...(key.participant && { participant: key.participant }) },
      reaction: emoji,
    })
    return sendResult(result)
  },
})
