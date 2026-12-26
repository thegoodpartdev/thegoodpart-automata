// `costlyChargeFor` reads costs the tool modules register as they load; see `../[blob].get.ts`.
import '#nuxt-mcp-toolkit/tools.mjs'
import type { H3Event } from 'h3'
import type { AppInstance } from '~~/server/utils/app-db'
import { assertNever } from '#shared/connection'

/**
 * Follow a download link from a webhook payload (`webhook-files.ts`, which
 * decides). Under `/mcp-media/` so no cookie is read and the path, which is the
 * credential, is redacted from logs.
 *
 * Charged to the connection's costly budget like the download tool: the fetch
 * lands on the same WhatsApp server, whoever asked.
 */
export default defineEventHandler(async (event) => {
  try {
    const { instance, chat, messageId } = await resolveWebhookFile(
      getRouterParam(event, 'blob'),
      name => getRequestHeader(event, name),
    )
    const kind = instanceKind(instance)
    switch (kind) {
      case 'whatsapp': {
        const throttled = await takeMcpBudget(costlyChargeFor({ instance }, [{ name: mediaToolFor(kind), args: {} }]))
        if (throttled) throw fileBudgetError(throttled.retryAfterMs)
        return await sendWhatsappFile(event, instance, chat, messageId)
      }
      // Nothing makes links for these yet (#272).
      case 'telegram':
      case 'imap':
      case 'postgres':
        throw createError({ statusCode: 404, statusMessage: 'Not Found' })
      default:
        return assertNever(kind)
    }
  }
  catch (error) {
    const { retryAfter, statusCode } = error as { retryAfter?: number, statusCode?: number }
    if (statusCode === 429) setResponseHeader(event, 'retry-after', retryAfter ?? 5)
    throw error
  }
})

async function sendWhatsappFile(event: H3Event, instance: AppInstance, chat: string, messageId: string): Promise<void> {
  const evolution = credentialsForInstance(instance)
  // The webhooks' own pool, like the read that made the link: MCP reads never queue behind it.
  const row = evolution && (await readMessagesById(instance, [chat], [messageId])).get(messageId)
  if (!row || row.deleted) throw createError({ statusCode: 404, statusMessage: 'Not Found' })

  const maxBytes = mediaMaxBytes()
  const target = mediaTargetOf(row)
  if (target.meta.size !== undefined && target.meta.size > maxBytes) {
    throw createError({ statusCode: 413, statusMessage: 'This file is larger than this server fetches.' })
  }

  // Held until the file has been delivered, so the slots bound the files in memory.
  const release = await waitForMediaSlot(instance.id, requestAbortSignal(event))
  try {
    const file = await fetchWhatsappMedia({ instance, evolution }, target, maxBytes)
    setMediaHeaders(event, file.mimeType, file.fileName, file.data.length)
    await pipeMediaToResponse(event, file.data, maxBytes, file.data.length)
  }
  finally {
    release()
  }
}
