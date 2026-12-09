/**
 * The `jid` of a read, search or media-download call: a full chat id as
 * list-chats returns it, with its domain part (`5511999999999@s.whatsapp.net`,
 * `79972425314508@lid`, `120363000000000000@g.us`). No imports, so
 * `pnpm test:jid` loads it directly.
 *
 * A bare run of digits is refused, not completed. Evolution resolves a bare
 * number when sending, but a read or search keyed on one finds no chat and
 * answers with an empty result, which reads as "this conversation is empty";
 * a media download keyed on one blames the message id instead.
 * Bare digits may also be a LID with its domain stripped (see `assertNotBareLid`),
 * so the id is never normalised here (see `mcp-scope.ts`).
 */
export const CHAT_JID_PATTERN = /^[^@\s]+@[^@\s]+$/

export const CHAT_JID_MESSAGE
  = '`jid` must be a full chat id from list-chats, such as 5511999999999@s.whatsapp.net or 79972425314508@lid'

/** Longest `jid` accepted; real ids are far shorter. */
export const MAX_CHAT_JID_LENGTH = 200
