import { z } from 'zod'

/**
 * Write tool: one image or PDF document, optional caption. Successor of
 * `send-whatsapp-image`, widened for PDFs (OVP/FLS paperwork): the type is
 * decided from the bytes (`loadSendMedia`, send-media.ts) and maps to
 * Evolution's `mediatype` — `image` keeps the photo bubble and caption,
 * `document` sends the PDF with its file name shown in WhatsApp.
 *
 * Same recipient rules and checks as `send-text-message` (LID guard first,
 * then scope, then send), and its own tool rather than an option on that one,
 * so a token scoped to text sends does not silently gain media.
 *
 * The media reaches Evolution as base64 we fetched and checked — never as a
 * URL Evolution would download from inside our network.
 *
 * `expensive`: each call moves up to 25 MB through Evolution to WhatsApp, so
 * it shares the per-connection budget searches use.
 */
export default defineKindTool({
  name: 'send-whatsapp-media',
  kind: 'whatsapp',
  title: 'Send WhatsApp media',
  expensive: true,
  description:
    'Send one image (JPEG or PNG, at most 5 MB) or one PDF document (at most 25 MB) from the '
    + 'connected WhatsApp account, with an optional caption. The type is detected from the file '
    + 'content, not its name. For PDFs pass `fileName` — WhatsApp shows it on the document bubble '
    + '(e.g. "Lieferschein 38141509251.pdf"). Pass the file as `mediaUrl` (a public link this '
    + 'server downloads) or as `mediaBase64` — exactly one. Recipient rules are those of '
    + 'send-text-message: to reply in an existing conversation, pass its `jid` from list-chats or '
    + 'read-messages as `number`, exactly as returned; never strip an `@lid` suffix or send to its '
    + 'digits alone. The account must be in the `open` state — check with get-connection-status '
    + 'first. Messages cannot be unsent once delivered. The account owner may have set a '
    + 'disclaimer line that is appended to every caption automatically; when one was, the '
    + 'response names it in `disclaimerAppended`.',
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  inputSchema: {
    number: z.string().min(1).describe(
      'Recipient: a chat\'s full jid exactly as list-chats or read-messages return it, or, for '
      + 'someone with no existing chat, a phone number in international format — country code '
      + 'included, digits only, e.g. 5511999999999',
    ),
    ...sendMediaInputSchema,
    caption: z.string().max(4096).optional().describe('Text shown under the image or with the document'),
  },
  handler: async ({ number, mediaUrl, mediaBase64, fileName, caption }) => {
    const { instance, scope, sendDisclaimer } = useMcpAuth()

    // Recipient checks before the download: a refused recipient costs no fetch.
    await assertNotBareLid(instance, number)
    await assertNumberAllowed(instance, scope, number)

    const media = await loadSendMedia({ mediaUrl, mediaBase64, fileName })
    const text = captionWithDisclaimer(caption, sendDisclaimer)

    const evolution = useEvolutionClient()
    let result: Record<string, unknown>
    try {
      result = await evolution<Record<string, unknown>>(`/message/sendMedia/${encodeURIComponent(instance.name)}`, {
        method: 'POST',
        body: {
          number,
          mediatype: media.mediatype,
          mimetype: media.mimeType,
          media: media.bytes.toString('base64'),
          fileName: media.fileName,
          ...(text && { caption: text }),
        },
        // Upload to WhatsApp included; the default 30 s is sized for text.
        timeout: 120_000,
      })
    }
    catch (error) {
      relayEvolutionSendError(error, number, instance.id)
    }
    // Same receipt read-back as text sends (#239): a 200 means queued.
    watchSendAck(instance, result)
    return sendDisclaimer ? { ...result, disclaimerAppended: sendDisclaimer } : result
  },
})