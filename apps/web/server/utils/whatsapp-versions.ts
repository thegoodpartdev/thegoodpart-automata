/**
 * What a stored WhatsApp row says about its media beyond the file itself: how
 * long and how large it is, and which other message it is a version of.
 *
 * Imports nothing, so `pnpm test:versions` loads it into plain Node.
 *
 * **HD uploads are two messages.** Sending a photo or video "in HD" sends a
 * compressed copy first, as an ordinary `imageMessage` / `videoMessage`, and the
 * HD copy after it as an `associatedChildMessage` — a second record with its own
 * id, file and size. The child names the first message in
 * `messageContextInfo.messageAssociation`; the first message says nothing about
 * the child. On production the child's `messageTimestamp` runs from seconds
 * before its parent's to over an hour after it, and a parent has one child.
 */

/** Baileys' `MessageAssociation.AssociationType`, the values that mean "another version of the same file". */
const HD_VIDEO_DUAL_UPLOAD = 5
const HD_IMAGE_DUAL_UPLOAD = 10
/** The same video re-encoded as HEVC. A version, but not a claim about quality. */
const HEVC_VIDEO_DUAL_UPLOAD = 19
/** Likewise, as AV1. */
const AV1_VIDEO_DUAL_UPLOAD = 21
const STREAMED_HD_VIDEO = 22
/** The file as the sender had it, whatever its resolution. */
const ORIGINAL_VIDEO = 23

const VERSION_TYPES: Record<string, number> = {
  HD_VIDEO_DUAL_UPLOAD,
  HD_IMAGE_DUAL_UPLOAD,
  HEVC_VIDEO_DUAL_UPLOAD,
  AV1_VIDEO_DUAL_UPLOAD,
  STREAMED_HD_VIDEO,
  ORIGINAL_VIDEO,
}

/** Those that say the copy is the HD one. */
const HD_TYPES: readonly number[] = [HD_VIDEO_DUAL_UPLOAD, HD_IMAGE_DUAL_UPLOAD, STREAMED_HD_VIDEO]

export interface MediaVersion {
  /** The `id` of the message this one is another version of. */
  versionOf: string
  /** This is the HD copy. Never `false`: absent says nothing about quality. */
  hd?: true
}

/**
 * The message this row is another version of, or undefined.
 *
 * Read from the **raw** stored payload: the association sits beside the
 * `associatedChildMessage` wrapper, so it is gone once `classifyContent` has
 * unwrapped it. Looked for inside the wrapper too, in case a client nests it.
 *
 * Other associations are not versions and answer undefined: an album item (1)
 * is a different photo, and a motion photo's clip (12) a different kind of file.
 */
export function mediaVersionOf(message: unknown): MediaVersion | undefined {
  const version = versionIn(message)
  return version && { versionOf: version.versionOf, ...(HD_TYPES.includes(version.type) && { hd: true as const }) }
}

/**
 * The `id` of the first copy when this row is the HD copy of a **photo**, or
 * undefined. WhatsApp shows the pair as the first copy, so a reaction to the HD
 * copy is accepted and never appears (#428). Photos only: that is what was seen
 * on a real account, and nothing has shown how the video versions behave.
 */
export function hdPhotoOriginalOf(message: unknown): string | undefined {
  const version = versionIn(message)
  return version?.type === HD_IMAGE_DUAL_UPLOAD ? version.versionOf : undefined
}

function versionIn(message: unknown): { type: number, versionOf: string } | undefined {
  const payload = record(message)
  const association = associationIn(payload)
    ?? associationIn(record(record(payload?.associatedChildMessage)?.message))
  if (!association) return undefined

  const type = associationType(association.associationType)
  const versionOf = record(association.parentMessageKey)?.id
  if (type === undefined || typeof versionOf !== 'string' || !versionOf) return undefined
  return { type, versionOf }
}

function associationIn(payload: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  return record(record(payload?.messageContextInfo)?.messageAssociation)
}

/** Stored as a number today; a name is accepted for the reason `protocolSubtype` accepts one. */
function associationType(raw: unknown): number | undefined {
  const value = typeof raw === 'string' ? VERSION_TYPES[raw] ?? Number(raw) : raw
  return Object.values(VERSION_TYPES).find(type => type === value)
}

export interface MediaDetails {
  /** Seconds of video or audio. */
  durationSeconds?: number
  /** Pixels. */
  width?: number
  height?: number
}

/**
 * Duration and dimensions off a media node (`imageMessage`, `videoMessage`, …).
 *
 * The sender's claims, like `fileLength`: they describe, nothing depends on
 * them. Zero means the sender did not say (proto3's default), so only positive
 * whole numbers are reported, and width and height only as a pair.
 */
export function mediaDetailsOf(node: Record<string, unknown>): MediaDetails {
  const durationSeconds = positive(node.seconds)
  const width = positive(node.width)
  const height = positive(node.height)
  return {
    ...(durationSeconds !== undefined && { durationSeconds }),
    ...(width !== undefined && height !== undefined && { width, height }),
  }
}

function positive(raw: unknown): number | undefined {
  const value = typeof raw === 'string' && /^\d{1,10}$/.test(raw) ? Number(raw) : raw
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}
