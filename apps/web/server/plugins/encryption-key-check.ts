/**
 * Check the content encryption keys at boot (content-keys.ts).
 *
 * Malformed = refuse to start: read as "no key", it would stop mail sync with
 * a misleading error; read as some other key, it would leave every sealed
 * value unopenable. Unset = one error line here, where an operator will see
 * it — mail connections stop syncing and say so on their dashboards, and the
 * rest of the app works.
 */
export default defineNitroPlugin(() => {
  let configured: boolean
  try {
    configured = encryptionConfigured()
  }
  catch (error) {
    console.error(`[startup] refusing to start: ${(error as Error).message}`)
    throw error
  }
  if (configured) return
  console.error(
    '[startup] NUXT_ENCRYPTION_MASTER_KEY is not set. Mail (IMAP) connections are stored encrypted, so they '
    + 'stop syncing and can\'t be read until it is. Generate one with `openssl rand -base64 32`; see '
    + 'docs/encryption.md.',
  )
})
