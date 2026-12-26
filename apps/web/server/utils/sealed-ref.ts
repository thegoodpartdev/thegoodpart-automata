import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'

/**
 * Claims sealed into a URL path: media links (`media.ts`) and webhook file
 * links (`webhook-files.ts`). Encrypted, not only signed (AES-256-GCM): a claim
 * names a chat, which can be a phone number, and proxies log paths this app
 * cannot redact.
 */

/** Used when NUXT_MEDIA_URL_SECRET is unset: links then die with the process. */
const processKey = randomBytes(32)

/**
 * From `NUXT_MEDIA_URL_SECRET` when set (needed for links to survive a restart
 * or work across replicas), else a random key per process. Never derived from
 * the webhook secret: that one is handed to every Evolution server and bridge,
 * bring-your-own ones included. `purpose` gives each sort of link its own key,
 * so one can never be opened as another.
 */
function sealingKey(purpose: string): Buffer {
  const secret = String(useRuntimeConfig().mediaUrlSecret ?? '')
  return createHmac('sha256', secret || processKey).update(purpose).digest()
}

export function sealRef(purpose: string, claim: object): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', sealingKey(purpose), iv)
  const sealed = Buffer.concat([cipher.update(JSON.stringify(claim), 'utf8'), cipher.final()])
  return Buffer.concat([iv, sealed, cipher.getAuthTag()]).toString('base64url')
}

/** The claim as it was sealed, or `undefined` when this server did not seal it for this purpose. Its shape is the caller's to check. */
export function openRef(purpose: string, blob: string | undefined): unknown {
  if (!blob || blob.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(blob)) return undefined
  const raw = Buffer.from(blob, 'base64url')
  if (raw.length < 12 + 16 + 2) return undefined
  try {
    const decipher = createDecipheriv('aes-256-gcm', sealingKey(purpose), raw.subarray(0, 12))
    decipher.setAuthTag(raw.subarray(raw.length - 16))
    const plain = Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()])
    return JSON.parse(plain.toString('utf8'))
  }
  catch {
    return undefined
  }
}
