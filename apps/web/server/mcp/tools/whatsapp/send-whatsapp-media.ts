import { z } from 'zod'

/**
 * Write tool: one image or PDF document per WhatsApp message, optionally
 * several files in ONE call (`items`, at most 5). Successor of
 * `send-whatsapp-image`, widened for PDFs (OVP/FLS paperwork): the type is
 * decided from the bytes (`loadSendMedia`, send-media.ts) and maps to
 * Evolution's `mediatype` — `image` keeps the photo bubble and caption,
 * `document` sends the PDF with its file name shown in WhatsApp.
 *
 * **Why `items`:** one HTTP request instead of a burst of five, and the
 * rate limiter charges the per-token bucket per request — five PDFs as
 * five calls burn five of the 120/min token budget; five PDFs as one
 * `items` call burn one. (Sends are deliberately NOT marked `expensive`:
 * that 30/min budget is per connection and shared with search-messages.)
 *
 * **Load everything before the first send.** Every file is fetched and
 * sniffed up front; one bad file refuses the whole call (422, nothing sent,
 * the offending file named). A rejected 4th file must never leave three
 * already-delivered messages behind.
 *
 * **Send phase:** one message per file (WhatsApp takes a single attachment
 * per message), 1.5 s apart so Evolution/Baileys never sees a burst, the
 * caption on the first message — the established order is text first, then
 * the files, so the caption must not move to the last one. A send error after that point is reported per
 * file and the remaining files still go out — unlike a bad file, a mid-flight
 * upload failure cannot be pre-checked, and dropping the rest would lose
 * messages the model cannot re-derive.
 *
 * Same recipient rules and checks as `send-text-message` (LID guard first,
 * then scope, then send), and its own tool rather than an option on that one,
 * so a token scoped to text sends does not silently gain media.
 *
 * The media reaches Evolution as base64 we fetched and checked — never as a
 * URL Evolution would download from inside our network.
 */
export default defineKindTool({
  name: 'send-whatsapp-media',
  kind: 'whatsapp',
  expensive: true,
  // Expensive, like the old send-whatsapp-image: each file moves up to 25 MB
  // through Evolution to WhatsApp. Bundling makes that fine: `items` costs
  // one tick for up to 5 files.
  title: 'Send WhatsApp Media',
  description:
    'Send one image (JPEG or PNG, at most 5 MB) or one PDF document (at most 25 MB) from the '
    + 'connected WhatsApp account, with an optional caption — or several files in one call via '
    + '`items` (at most 5; recommended whenever you send more than one file: one tool call '
    + 'instead of a burst of calls that runs into rate limits). Files are loaded and checked '
    + 'before anything is sent; one invalid file refuses the whole call. Each file goes out as '
    + 'its own WhatsApp message, about 1.5 s apart, the caption on the first one. The type is '
    + 'detected from the file content, not its name. For PDFs pass `fileName` — WhatsApp shows '
    + 'it on the document bubble (e.g. "Lieferschein 38141509251.pdf"). Pass each file as '
    + '`mediaUrl` (a public link this server downloads) or as `mediaBase64` — exactly one of '
    + 'the two per file. Recipient rules are those of send-text-message: to reply in an '
    + 'existing conversation, pass its `jid` from list-chats or read-messages as `number`, '
    + 'exactly as returned; never strip an `@lid` suffix or send to its digits alone. The '
    + 'account must be in the `open` state — check with get-connection-status first. Messages '
    + 'cannot be unsent once delivered. The account owner may have set a disclaimer line that '
    + 'is appended to the caption automatically; when one was, the response names it in '
    + '`disclaimerAppended`.',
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
    caption: z.string().max(4096).optional().describe(
      'Text shown with the message: under the image, with the document — for `items` on the first message (text first, then the files)',
    ),
    items: z.array(sendMediaItemSchema).min(1).max(5).optional().describe(
      'Several files in one call (at most 5): each entry has mediaUrl or mediaBase64 (exactly '
      + 'one) and an optional fileName. All files are checked before the first send; one invalid '
      + 'file refuses the whole call. Prefer this over calling the tool in a loop: the rate '
      + 'limit counts calls, not files.',
    ),
  },
  handler: async ({ number, mediaUrl, mediaBase64, fileName, caption, items }) => {
    const { instance, scope, sendDisclaimer } = useMcpAuth()

    // Recipient checks before anything is fetched: a refused recipient costs no fetch.
    await assertNotBareLid(instance, number)
    await assertNumberAllowed(instance, scope, number)

    // Batch if `items` is given, single-file flat args otherwise (exactly one source).
    const list: { mediaUrl?: string, mediaBase64?: string, fileName?: string }[] = items ?? []
    if (items === undefined) {
      if (Boolean(mediaUrl) === Boolean(mediaBase64)) {
        throw createError({ statusCode: 400, message: 'Pass exactly one of `mediaUrl` or `mediaBase64` (or an `items` array). Nothing was sent.' })
      }
      list.push({ mediaUrl, mediaBase64, fileName })
    }

    // Phase 1 — load and check EVERY file before the first send. One bad file
    // refuses the whole call; a rejected 4th file must not leave 3 delivered
    // messages behind. loadSendMedia's errors name the file's problem.
    const medias: Awaited<ReturnType<typeof loadSendMedia>>[] = []
    for (let i = 0; i < list.length; i++) {
      try {
        medias.push(await loadSendMedia(list[i]!))
      }
      catch (error) {
        const message = (error as { message?: string }).message ?? String(error)
        throw createError({
          statusCode: (error as { statusCode?: number }).statusCode ?? 422,
          message: items === undefined
            ? message
            : `Item ${i + 1} of ${list.length}: ${message}`,
        })
      }
    }

    const evolution = useEvolutionClient()
    const text = captionWithDisclaimer(caption, sendDisclaimer)
    const results: Record<string, unknown>[] = []
    let sent = 0
    let failed = 0
    let firstResult: Record<string, unknown> | null = null

    // Phase 2 — send, one message per file, paced. The caption rides the
    // first: the established order is text first, then the files.
    for (let i = 0; i < medias.length; i++) {
      const media = medias[i]!
      if (i > 0) await new Promise(resolve => setTimeout(resolve, 1_500))
      const isFirst = i === 0
      try {
        const result = await evolution<Record<string, unknown>>(`/message/sendMedia/${encodeURIComponent(instance.name)}`, {
          method: 'POST',
          body: {
            number,
            mediatype: media.mediatype,
            mimetype: media.mimeType,
            media: media.bytes.toString('base64'),
            fileName: media.fileName,
            ...((text && isFirst) && { caption: text }),
          },
          // Upload to WhatsApp included; the default 30 s is sized for text.
          timeout: 120_000,
        })
        // Same receipt read-back as text sends (#239): a 200 means queued.
        watchSendAck(instance, result)
        if (firstResult === null) firstResult = result
        sent++
        results.push({
          index: i,
          fileName: media.fileName,
          sent: true,
          ...(sendDisclaimer && isFirst && text && { disclaimerAppended: sendDisclaimer }),
        })
      }
      catch (error) {
        if (medias.length === 1) relayEvolutionSendError(error, number, instance.id)
        failed++
        results.push({
          index: i,
          fileName: media.fileName,
          sent: false,
          error: (error as { message?: string }).message ?? String(error),
        })
      }
    }

    // A single successful send keeps the Evolution receipt shape (as send-whatsapp-image had it).
    if (medias.length === 1 && failed === 0 && firstResult !== null) {
      return sendDisclaimer ? { ...firstResult, disclaimerAppended: sendDisclaimer } : firstResult
    }
    return { sent, failed, results }
  },
})