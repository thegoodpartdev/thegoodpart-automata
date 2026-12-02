import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { z } from 'zod'

/**
 * The media a send tool (`send-whatsapp-media`) puts in a message: bytes we
 * hold, checked, never a URL handed on.
 *
 * Same philosophy as send-image.ts (**we fetch, the backend never does**;
 * pinned dial, guarded redirects, bounded end to end), widened for documents:
 * PDFs ride along because WhatsApp delivers them as a document bubble with a
 * file name, which is what OVP/FLS paperwork needs.
 *
 * **Type decided by the bytes.** JPEG and PNG send as `image` (photo bubble,
 * caption under it); PDF sends as `document` with the file name shown. The
 * server's `content-type` header is ignored — a page answering 200 with HTML
 * is refused by its first bytes, an infected `.pdf`-named JPEG likewise.
 */

/** Largest image the tool sends (same as send-image.ts; WhatsApp recompresses above this anyway). */
export const MAX_SEND_IMAGE_BYTES = 5 * 1024 * 1024

/** Largest PDF the tool sends. Well under WhatsApp's document limit; the MCP body cap (2 MiB) is the tighter bound for base64. */
export const MAX_SEND_PDF_BYTES = 25 * 1024 * 1024

/** Hard deadline for fetching a media URL: every hop, headers and body. */
const MEDIA_FETCH_DEADLINE_MS = 30_000

const MAX_REDIRECTS = 3

/** Base64 that decodes to at most a full-size PDF, plus room for a `data:` prefix and line breaks. */
const MAX_BASE64_CHARS = Math.ceil(MAX_SEND_PDF_BYTES / 3) * 4 + 1024

export type SendMedia = {
  bytes: Buffer
  /** WhatsApp/Evolution send kind derived from the sniffed bytes. */
  mediatype: 'image' | 'document'
  mimeType: 'image/jpeg' | 'image/png' | 'application/pdf'
  extension: 'jpg' | 'png' | 'pdf'
  /** File name for document sends (images keep image.jpg/png, as before). */
  fileName: string
}

/** The media arguments the send tool takes — exactly one source per call, optional name. */
export const sendMediaInputSchema = {
  mediaUrl: z.string().url().max(2048).optional().describe(
    'Public http(s) URL of a JPEG, PNG or PDF file (images at most 5 MB, PDFs at most 25 MB). '
    + 'It is downloaded by this server, so it must be reachable without signing in.',
  ),
  mediaBase64: z.string().min(1).max(MAX_BASE64_CHARS).optional().describe(
    'Instead of mediaUrl: the file itself, base64-encoded (a data: URL prefix is accepted). '
    + 'Requests are capped at 2 MB, so this suits files up to about 1.5 MB.',
  ),
  fileName: z.string().min(1).max(120).regex(/^[\w\-. ()[\]]+$/).optional().describe(
    'File name shown in WhatsApp for PDF documents (e.g. "Lieferschein 1234.pdf"). '
    + 'Ignored for images. Defaults to the URL file name, or "document.pdf" for base64.',
  ),
}

/** One entry of the tool's `items` array. */
export const sendMediaItemSchema = z.object(sendMediaInputSchema)

/** Resolve the tool's media argument into checked bytes, or refuse with a message the model can act on. */
export async function loadSendMedia(input: { mediaUrl?: string, mediaBase64?: string, fileName?: string }): Promise<SendMedia> {
  if (Boolean(input.mediaUrl) === Boolean(input.mediaBase64)) {
    throw createError({ statusCode: 400, message: 'Pass exactly one of `mediaUrl` or `mediaBase64`. Nothing was sent.' })
  }
  const bytes = input.mediaUrl ? await fetchMedia(input.mediaUrl) : decodeBase64Media(input.mediaBase64!)
  return sniffMedia(bytes, input.fileName, input.mediaUrl)
}

function refuse(message: string): never {
  throw createError({ statusCode: 422, message: `${message} Nothing was sent.` })
}

function decodeBase64Media(raw: string): Buffer {
  const body = raw.replace(/^data:[^,]{0,100},/i, '').replace(/\s+/g, '')
  if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(body)) {
    refuse('`mediaBase64` is not valid base64.')
  }
  // Checked on the length before decoding, so an oversized argument costs no buffer.
  if (Math.floor(body.length * 3 / 4) > MAX_SEND_PDF_BYTES + 2) {
    refuse(`The file is larger than ${formatBytes(MAX_SEND_PDF_BYTES)}.`)
  }
  const bytes = Buffer.from(body, body.includes('-') || body.includes('_') ? 'base64url' : 'base64')
  if (bytes.length === 0) refuse('`mediaBase64` decodes to nothing.')
  if (bytes.length > MAX_SEND_PDF_BYTES) refuse(`The file is larger than ${formatBytes(MAX_SEND_PDF_BYTES)}.`)
  return bytes
}

/** First bytes → type. Images stay at the 5 MB photo limit; only documents get the 25 MB one. */
function sniffMedia(bytes: Buffer, fileName?: string, sourceUrl?: string): SendMedia {
  if (bytes.length >= 3 && bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) {
    if (bytes.length > MAX_SEND_IMAGE_BYTES) refuse(`The image is larger than ${formatBytes(MAX_SEND_IMAGE_BYTES)}.`)
    return { bytes, mediatype: 'image', mimeType: 'image/jpeg', extension: 'jpg', fileName: 'image.jpg' }
  }
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    if (bytes.length > MAX_SEND_IMAGE_BYTES) refuse(`The image is larger than ${formatBytes(MAX_SEND_IMAGE_BYTES)}.`)
    return { bytes, mediatype: 'image', mimeType: 'image/png', extension: 'png', fileName: 'image.png' }
  }
  if (bytes.length >= 5 && bytes.subarray(0, 5).toString('latin1') === '%PDF-') {
    return {
      bytes,
      mediatype: 'document',
      mimeType: 'application/pdf',
      extension: 'pdf',
      fileName: documentName(fileName, sourceUrl),
    }
  }
  const found = bytes.subarray(0, 6).toString('latin1').startsWith('GIF8')
    ? 'a GIF'
    : bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP'
      ? 'a WebP image'
      : /^\s*</.test(bytes.subarray(0, 64).toString('latin1'))
        ? 'an HTML or XML page, not a media file'
        : bytes.subarray(0, 4).toString('latin1') === 'PK\u0003\u0004'
          ? 'a ZIP/OOXML file'
          : 'not a JPEG, PNG or PDF file'
  refuse(`That file is ${found}. Only JPEG and PNG images and PDF documents can be sent.`)
}

/** Prefer the explicit name, then the URL's last path segment, then a default. */
function documentName(fileName: string | undefined, sourceUrl: string | undefined): string {
  const fromUrl = sourceUrl ? decodeURIComponent(new URL(sourceUrl).pathname.split('/').filter(Boolean).pop() ?? '') : ''
  const base = (fileName || fromUrl || 'document').replace(/[\\/]*/g, '')
  return base.toLowerCase().endsWith('.pdf') ? base : `${base}.pdf`
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])

async function fetchMedia(rawUrl: string): Promise<Buffer> {
  const signal = AbortSignal.timeout(MEDIA_FETCH_DEADLINE_MS)
  let url = new URL(rawUrl)
  for (let hop = 0; ; hop++) {
    const response = await getPinned(url, signal)
    const status = response.statusCode ?? 0
    if (status >= 300 && status < 400 && response.headers.location) {
      response.resume()
      if (hop >= MAX_REDIRECTS) refuse(`The media URL redirected more than ${MAX_REDIRECTS} times.`)
      try {
        url = new URL(response.headers.location, url)
      }
      catch {
        refuse('The media URL redirected to an invalid address.')
      }
      continue
    }
    if (status !== 200) {
      response.resume()
      refuse(`The media URL answered HTTP ${status}${status === 401 || status === 403 ? ' — it needs signing in, so this server cannot download it' : ''}.`)
    }
    if (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity') {
      response.resume()
      refuse('The media URL answered with a compressed body, which this server does not unpack.')
    }
    return readCapped(response, signal)
  }
}

/** One GET, dialled at the guard-approved address. */
async function getPinned(url: URL, signal: AbortSignal): Promise<IncomingMessage> {
  // Guards http(s) only and refuses private and own-infrastructure addresses;
  // its 422 names the URL label.
  const { address } = await assertPublicUrl(url.href, 'Media URL')
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const secure = url.protocol === 'https:'
  const request = secure ? httpsRequest : httpRequest

  return await new Promise<IncomingMessage>((resolve, reject) => {
    const req = request({
      method: 'GET',
      hostname: address,
      port: Number(url.port) || (secure ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      // Certificate checked against the name, not the address we dial.
      ...(secure && !isIP(host) && { servername: host }),
      headers: {
        'host': url.host,
        'accept': 'image/jpeg, image/png, application/pdf',
        'accept-encoding': 'identity',
        'user-agent': 'Automata-MediaFetch/1.0',
      },
      signal,
      agent: false,
    }, resolve)
    req.on('error', (error) => {
      reject(signal.aborted
        ? createError({ statusCode: 422, message: `The media URL did not finish downloading within ${MEDIA_FETCH_DEADLINE_MS / 1000} s. Nothing was sent.` })
        : createError({ statusCode: 422, message: `The media URL could not be reached (${(error as NodeJS.ErrnoException).code ?? error.message}). Nothing was sent.` }))
    })
    req.end()
  })
}

async function readCapped(response: IncomingMessage, signal: AbortSignal): Promise<Buffer> {
  const declared = Number(response.headers['content-length'])
  if (Number.isFinite(declared) && declared > MAX_SEND_PDF_BYTES) {
    response.destroy()
    refuse(`The file is ${formatBytes(declared)}, over the ${formatBytes(MAX_SEND_PDF_BYTES)} limit.`)
  }
  const chunks: Buffer[] = []
  let size = 0
  try {
    for await (const chunk of response) {
      size += (chunk as Buffer).length
      if (size > MAX_SEND_PDF_BYTES) {
        response.destroy()
        refuse(`The file is larger than ${formatBytes(MAX_SEND_PDF_BYTES)}.`)
      }
      chunks.push(chunk as Buffer)
    }
  }
  catch (error) {
    if ((error as { statusCode?: number }).statusCode) throw error
    refuse(signal.aborted
      ? `The media URL did not finish downloading within ${MEDIA_FETCH_DEADLINE_MS / 1000} s.`
      : 'The media download was cut off.')
  }
  if (size === 0) refuse('The media URL answered with an empty body.')
  return Buffer.concat(chunks, size)
}