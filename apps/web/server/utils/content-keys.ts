import type { AccountKeys, Keyring } from './message-crypto'
import { deriveAccountKeys, parseKeyring } from './message-crypto'

/**
 * The deployment's content keys: `NUXT_ENCRYPTION_MASTER_KEY` (seals
 * everything new) and `NUXT_ENCRYPTION_PREVIOUS_KEYS` (comma-separated, only
 * open old values and answer searches while rotation re-seals them). The
 * crypto itself is message-crypto.ts; this file reads the config and caches
 * each account's derived subkeys.
 *
 * Unset = nothing that needs encrypting can be stored: mail sync stops with
 * `encryption_key_missing` rather than writing plaintext, and mail reads answer
 * 503 naming the setting. Malformed = the server refuses to start
 * (plugins/encryption-key-check.ts), since a typo silently read as "no key"
 * or as another key would lose access to everything sealed.
 *
 * State is built lazily on first use, never at module load: a top-level read
 * of another util's export can crash the built server (Nitro's TDZ).
 */

let keyring: Keyring | null | undefined
const accounts = new Map<string, AccountKeys>()
const MAX_ACCOUNTS = 500

/** The parsed keyring, `null` when no key is set. Throws on a malformed one. */
export function contentKeyring(): Keyring | null {
  if (keyring !== undefined) return keyring
  const config = useRuntimeConfig()
  const current = String(config.encryptionMasterKey ?? '').trim()
  keyring = current ? parseKeyring(current, String(config.encryptionPreviousKeys ?? '')) : null
  return keyring
}

export function encryptionConfigured(): boolean {
  return contentKeyring() !== null
}

/** The handled error every reader and writer answers when no key is set. */
export function encryptionKeyMissing() {
  return createError({
    statusCode: 503,
    message: 'This deployment has no encryption key (NUXT_ENCRYPTION_MASTER_KEY), so mail can\'t be synced or read. '
      + 'Ask whoever runs it to set one; see docs/encryption.md.',
    data: { code: 'encryption_key_missing' },
  })
}

/** One account's subkeys (account = `app.instances.id`). Throws `encryptionKeyMissing()` when no key is set. */
export function contentKeysFor(accountId: string): AccountKeys {
  const cached = accounts.get(accountId)
  if (cached) {
    // Re-insert: Map order is the LRU order.
    accounts.delete(accountId)
    accounts.set(accountId, cached)
    return cached
  }
  const ring = contentKeyring()
  if (!ring) throw encryptionKeyMissing()
  const keys = deriveAccountKeys(ring, accountId)
  accounts.set(accountId, keys)
  if (accounts.size > MAX_ACCOUNTS) accounts.delete(accounts.keys().next().value!)
  return keys
}

/** Whether previous keys are configured, i.e. a rotation may still be in progress. */
export function contentKeyRotating(): boolean {
  return (contentKeyring()?.previous.length ?? 0) > 0
}
