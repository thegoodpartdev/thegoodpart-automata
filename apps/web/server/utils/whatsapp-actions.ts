/**
 * One Evolution send from a WhatsApp write tool, with the checks every send
 * runs (`assertSendRecipient`: LID guard, then scope), then the send
 * (`postEvolutionSend`).
 */
export async function sendWhatsApp(route: string, number: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { instance, scope } = useMcpAuth()
  await assertSendRecipient(instance, scope, number)
  return postEvolutionSend(route, number, body)
}

/**
 * The send itself, for a caller that already ran `assertSendRecipient`
 * (a file send checks the recipient before any download). Answers with
 * Evolution's raw body; tools hand callers `sendResult(...)` instead.
 * Evolution's refusal is relayed with its reason (the raw FetchError drops
 * it), and a 200 is only "queued", so the receipt is read back later (#239).
 */
export async function postEvolutionSend(
  route: string,
  number: string,
  body: Record<string, unknown>,
  timeout = 90_000,
): Promise<Record<string, unknown>> {
  const { instance } = useMcpAuth()
  let result: Record<string, unknown>
  try {
    result = await useEvolutionClient()<Record<string, unknown>>(`${route}/${encodeURIComponent(instance.name)}`, {
      method: 'POST',
      body,
      timeout,
    })
  }
  catch (error) {
    relayEvolutionSendError(error, number, instance.id)
  }
  watchSendAck(instance, result)
  return result
}

/** Text through Evolution. The caller has run `assertSendRecipient`. */
export async function sendWhatsappText(
  number: string,
  text: string,
  mentioned: readonly string[] = [],
): Promise<Record<string, unknown>> {
  return postEvolutionSend('/message/sendText', number, {
    number,
    text,
    ...(mentioned.length && { mentioned }),
  }, 30_000)
}

/** What Evolution's `mediaMessageSchema` accepts as `mediatype`. */
export type EvolutionMediatype = 'image' | 'video' | 'audio' | 'document'

/**
 * Media through Evolution. Bytes as base64, never a URL Evolution would
 * download from inside our network (send-file.ts). The caller has run
 * `assertSendRecipient`.
 */
export async function postWhatsappMedia(number: string, media: {
  mediatype: EvolutionMediatype
  mimetype: string
  bytes: Buffer
  fileName?: string
  caption?: string
  mentioned?: readonly string[]
}): Promise<Record<string, unknown>> {
  return postEvolutionSend('/message/sendMedia', number, {
    number,
    mediatype: media.mediatype,
    mimetype: media.mimetype,
    media: media.bytes.toString('base64'),
    ...(media.fileName && { fileName: media.fileName }),
    ...(media.caption && { caption: media.caption }),
    ...(media.mentioned?.length && { mentioned: media.mentioned }),
    // Evolution uploads the file to WhatsApp before it answers.
  }, 120_000)
}

/** A stored message's key as Evolution's write routes take it. */
export type StoredMessageKey = { id: string, remoteJid: string, fromMe: boolean, participant?: string }

/** How many missing ids a refusal names before it says "and N more". */
const MISSING_IDS_NAMED = 10

/**
 * The stored keys of messages the token may act on, in one database read:
 * found only inside the requested chat (and the same person's other id, when
 * the token reaches it), as `download-whatsapp-media` does, so an id from
 * another chat matches nothing. Duplicate ids count once. All or nothing: if
 * any id is not in the requested chat, the call is refused naming the ids, so
 * the caller can retry without them and nothing is acted on until every id
 * resolved. `tag` names the caller in the log.
 */
export async function storedMessageKeys(jid: string, messageIds: readonly string[], tag: string): Promise<StoredMessageKey[]> {
  const { instance, scope } = useMcpAuth()
  const chat = expandChat(scope, await lidLinks(instance), jid)
  const ids = [...new Set(messageIds)]
  const found = await findMessageKeysInChats(instance, chat.jids, ids, tag)

  const missing = ids.filter(id => !found.get(id)?.remoteJid)
  if (missing.length) throw messagesNotFound(missing)
  return ids.map(id => writeKey(id, found.get(id)!))
}

/**
 * The key a reaction to `messageId` goes to, found under the same rules as
 * `storedMessageKeys`: the message's own, or for the HD copy of a photo the
 * first copy's, the one WhatsApp shows (`hdPhotoOriginalOf`).
 *
 * Only the first copy's `id` comes from the payload. Chat, direction and
 * participant come from the HD copy's stored key, since both are one sender's
 * messages in one chat: `parentMessageKey` is written from the sender's side
 * (`fromMe: true` on a photo we received), and a reaction keyed with that never
 * appears either. It also keeps a sender from pointing us at another chat.
 */
export async function reactionTargetKey(jid: string, messageId: string): Promise<StoredMessageKey> {
  const { instance, scope } = useMcpAuth()
  const chat = expandChat(scope, await lidLinks(instance), jid)
  const row = await findMessageInChats(instance, chat.jids, messageId, '[reaction]')
  if (!row?.key?.remoteJid) throw messagesNotFound([messageId])
  return writeKey(hdPhotoOriginalOf(row.message) ?? messageId, row.key)
}

function writeKey(id: string, { remoteJid, fromMe, participant }: MessageKey): StoredMessageKey {
  return { id, remoteJid: remoteJid!, fromMe: Boolean(fromMe), ...(participant && { participant }) }
}

function messagesNotFound(missing: readonly string[]) {
  const named = missing.slice(0, MISSING_IDS_NAMED).join(', ')
  const more = missing.length > MISSING_IDS_NAMED ? ` and ${missing.length - MISSING_IDS_NAMED} more` : ''
  return createError({
    statusCode: 404,
    message: `No message with id ${named}${more} in this chat. Pass message ids exactly as read-messages returned them, with the same jid. Nothing was changed.`,
  })
}
