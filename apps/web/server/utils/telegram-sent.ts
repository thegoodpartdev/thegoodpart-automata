/**
 * A send as the Telegram bridge answers it. Pure and import-free so the test
 * loads it directly (apps/web/test/telegram-sent.test.mjs).
 */
export type BridgeSent = {
  chatId: string
  /** Null when Telegram took the message but the bridge couldn't learn its id. */
  messageId: number | null
  date: string
  /** Only with a null `messageId`: says that it was sent all the same. */
  note?: string
}

/** Name a missing message id, so a model doesn't read it as a failure and send again. */
export function withSentNote(sent: BridgeSent): BridgeSent {
  if (typeof sent.messageId === 'number') return sent
  return {
    ...sent,
    messageId: null,
    note: 'Sent, but Telegram did not confirm the message id. Do not send it again.',
  }
}
