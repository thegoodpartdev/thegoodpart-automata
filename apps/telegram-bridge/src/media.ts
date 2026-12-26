import { Api } from 'teleproto'

/**
 * What a message's media is, before anything is downloaded: the kind callers
 * see, the type and name to hand back, and the size Telegram reports — so an
 * oversized file is refused without fetching it. Undefined for media with no
 * file to download (a location, a contact, a poll, a link preview) and for
 * self-destructing media, which the sender meant to be seen once.
 */
export interface MediaInfo {
  mediaType: 'photo' | 'video' | 'video-note' | 'audio' | 'voice' | 'sticker' | 'document'
  mimeType: string
  fileName?: string
  /** Exact length of what is downloaded (a document's, or the photo size's), never an estimate; absent when unknown. */
  size?: number
  /** Whole seconds of video or audio. */
  duration?: number
  /** Pixels, both or neither. */
  width?: number
  height?: number
}

export function mediaInfoOf(media: Api.TypeMessageMedia | undefined): MediaInfo | undefined {
  if (media instanceof Api.MessageMediaPhoto) {
    if (media.ttlSeconds || !(media.photo instanceof Api.Photo)) return undefined
    const chosen = downloadablePhotoSize(media.photo)
    // Only inline thumbnails: no file to fetch.
    if (!chosen) return undefined
    return {
      mediaType: 'photo',
      mimeType: 'image/jpeg',
      size: chosen.size,
      ...dimensions(chosen.width, chosen.height),
    }
  }

  if (media instanceof Api.MessageMediaDocument) {
    if (media.ttlSeconds || !(media.document instanceof Api.Document)) return undefined
    const document = media.document
    let mediaType: MediaInfo['mediaType'] = 'document'
    let fileName: string | undefined
    let seconds: number | undefined
    let pixels: ReturnType<typeof dimensions> = {}
    for (const attribute of document.attributes) {
      if (attribute instanceof Api.DocumentAttributeAudio || attribute instanceof Api.DocumentAttributeVideo) seconds = attribute.duration
      if (attribute instanceof Api.DocumentAttributeVideo || attribute instanceof Api.DocumentAttributeImageSize) pixels = dimensions(attribute.w, attribute.h)
      if (attribute instanceof Api.DocumentAttributeFilename) fileName = attribute.fileName
      else if (attribute instanceof Api.DocumentAttributeSticker) mediaType = 'sticker'
      else if (attribute instanceof Api.DocumentAttributeAudio && mediaType === 'document') mediaType = attribute.voice ? 'voice' : 'audio'
      else if (attribute instanceof Api.DocumentAttributeVideo && mediaType === 'document') mediaType = attribute.roundMessage ? 'video-note' : 'video'
    }
    const size = Number(document.size.toString())
    return {
      mediaType,
      mimeType: cleanMimeType(document.mimeType),
      ...(fileName && { fileName }),
      ...(Number.isSafeInteger(size) && size >= 0 && { size }),
      // A video's is fractional. A clip under a second still has a length.
      ...(seconds !== undefined && seconds > 0 && Number.isFinite(seconds) && { duration: Math.max(1, Math.round(seconds)) }),
      ...pixels,
    }
  }

  return undefined
}

/** Zero means the sender's app did not say. */
function dimensions(width: number, height: number): { width?: number, height?: number } {
  return Number.isSafeInteger(width) && Number.isSafeInteger(height) && width > 0 && height > 0 ? { width, height } : {}
}

/**
 * `mediaInfoOf` as stored with the message (`messages.media_info`). The app
 * reads these keys: add to them, never rename one.
 *
 * The file name is the sender's text. Postgres refuses a NUL or half a surrogate
 * pair in jsonb, and one refused row fails its whole batch, so it is cleaned
 * and clipped first.
 */
export function storedMediaInfo(media: Api.TypeMessageMedia | undefined): Record<string, string | number> | null {
  const info = mediaInfoOf(media)
  if (!info) return null
  const { fileName, ...rest } = info
  const name = fileName && Array.from((fileName as string & { toWellFormed(): string }).toWellFormed()
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '_').trim()).slice(0, 200).join('')
  return { ...rest, ...(name && { fileName: name }) }
}

/**
 * The photo size we download: the largest **downloadable** entry of `sizes` —
 * a `PhotoSize` or `PhotoSizeProgressive` (its last stage is the whole image).
 * Never a stripped (`i`), cached or path (`j`) entry: those are inline
 * thumbnails with no file behind them, and asking `upload.getFile` for one is
 * refused (#365: a 64×64 photo in Saved Messages failed every time with
 * FILE_REFERENCE_EXPIRED). teleproto's own choice (`getFileInfo`) is the
 * **last** entry whatever it is, so the download names its location itself
 * (`downloadLocationOf`) rather than handing teleproto the message.
 *
 * The size is treated as exact (a short or long stream fails with 502).
 */
function downloadablePhotoSize(photo: Api.Photo): { type: string, size: number, width: number, height: number } | undefined {
  let best: { type: string, size: number, width: number, height: number } | undefined
  for (const entry of photo.sizes) {
    if (!(entry instanceof Api.PhotoSize || entry instanceof Api.PhotoSizeProgressive)) continue
    const size = entry instanceof Api.PhotoSize ? entry.size : entry.sizes[entry.sizes.length - 1]
    if (size === undefined || !Number.isSafeInteger(size) || size <= 0) continue
    if (!best || size >= best.size) best = { type: entry.type, size, width: entry.w, height: entry.h }
  }
  return best
}

/**
 * Where a message's file is: the `upload.getFile` location and its data
 * centre, built from the message just fetched (its file reference is fresh).
 * Same entry `mediaInfoOf` sized. Undefined when there is nothing to download.
 */
export function downloadLocationOf(message: Api.Message): { location: Api.TypeInputFileLocation, dcId: number } | undefined {
  const media = message.media
  if (media instanceof Api.MessageMediaPhoto && media.photo instanceof Api.Photo) {
    const chosen = downloadablePhotoSize(media.photo)
    if (!chosen) return undefined
    return {
      dcId: media.photo.dcId,
      location: new Api.InputPhotoFileLocation({
        id: media.photo.id,
        accessHash: media.photo.accessHash,
        fileReference: media.photo.fileReference,
        thumbSize: chosen.type,
      }),
    }
  }
  if (media instanceof Api.MessageMediaDocument && media.document instanceof Api.Document) {
    return {
      dcId: media.document.dcId,
      location: new Api.InputDocumentFileLocation({
        id: media.document.id,
        accessHash: media.document.accessHash,
        fileReference: media.document.fileReference,
        thumbSize: '',
      }),
    }
  }
  return undefined
}

/** Telegram's answer to a stale file reference (`FILE_REFERENCE_EXPIRED`, `_INVALID`, `_EMPTY`). */
export function isFileReferenceError(error: unknown): boolean {
  const code = (error as { errorMessage?: unknown } | undefined)?.errorMessage
  return typeof code === 'string' && code.startsWith('FILE_REFERENCE_')
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / (1024 * 1024) * 10) / 10} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} bytes`
}

/**
 * A sender-chosen MIME type reduced to `type/subtype`, else octet-stream: it
 * goes out as a response header, where anything else would be refused by Node
 * or reinterpreted by a browser.
 */
export function cleanMimeType(raw: string | undefined): string {
  const base = (raw ?? '').split(';')[0]!.trim().toLowerCase()
  return /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/.test(base) ? base : 'application/octet-stream'
}
