import { z } from 'zod'

const body = z.object({
  enabled: z.boolean(),
})

/**
 * Turn email text storage on or off for a mailbox (#331): with it on, the
 * sync stores each message's text, sealed, so `search-emails` can search
 * inside messages on servers whose own search can't.
 *
 * Manage-only: it decides what of someone's mailbox is kept on our side, and
 * it spends the organization's storage. Off deletes the stored text at once.
 */
export default defineEventHandler(async (event) => {
  const { instance } = await requireManagedInstanceOfKind(event, getRouterParam(event, 'id'), 'imap')
  const input = await parseBody(event, body)

  await setMailTextStorage(instance, input.enabled)
  return { ok: true }
})
