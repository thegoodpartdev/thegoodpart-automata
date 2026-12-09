import type { InstanceKind } from '#shared/connection'

/**
 * Every kind, as a record so a new kind fails to compile here until it is
 * listed — the lookup below would otherwise refuse it silently.
 */
const KNOWN: Record<InstanceKind, true> = {
  whatsapp: true,
  postgres: true,
  telegram: true,
  imap: true,
}

/**
 * The `?kind=` on the create flow (`/instances/new`, `/welcome`): set by
 * "Delete and try again" so the form reopens on the connector just removed.
 * Anything else — absent, repeated, a kind this build does not know — is
 * no preselection, and the picker shows as usual.
 */
export function kindFromQuery(value: unknown): InstanceKind | undefined {
  return typeof value === 'string' && Object.hasOwn(KNOWN, value) ? value as InstanceKind : undefined
}
