import {
  deprecatedBackendFields,
  parseDeploymentBackends,
  PRIMARY_BACKEND,
  type BackendWording,
  type DeploymentBackend,
  type PrimaryBackendConfig,
} from './deployment-backends.ts'

/**
 * Which Telegram bridges belong to this deployment: `NUXT_TELEGRAM_URL` and any
 * in `NUXT_TELEGRAM_EXTRA_BRIDGES`. The rules are deployment-backends.ts's,
 * shared with Evolution servers; this file names them for bridges. No Nuxt
 * imports, so test/telegram-bridges.test.mjs can load it into plain Node.
 * `deploymentTelegramBridges()` in telegram.ts feeds it runtimeConfig.
 */

export type DeploymentTelegramBridge = DeploymentBackend

const WORDING: BackendWording = {
  extraSetting: 'NUXT_TELEGRAM_EXTRA_BRIDGES',
  primarySetting: 'NUXT_TELEGRAM_URL',
  primaryWeightSetting: 'NUXT_TELEGRAM_WEIGHT',
  noun: 'bridge',
}

export function parseTelegramBridges(
  primary: PrimaryBackendConfig,
  extraRaw: string,
): DeploymentTelegramBridge[] {
  return parseDeploymentBackends(primary, extraRaw, WORDING)
}

/** The boot warning for a deprecated field in NUXT_TELEGRAM_EXTRA_BRIDGES, or undefined. */
export function telegramBridgesDeprecation(extraRaw: string): string | undefined {
  return deprecatedBackendFields(extraRaw, WORDING)
}

/**
 * The shared reader pool's key for this bridge's database: the primary keeps
 * `tg:default`, an extra bridge gets `tg:default:<name>`. One key per database
 * matters — the pool cache treats a different URL under one key as a rotated
 * secret and would rebuild the pool on every alternating read.
 */
export function telegramBridgePoolKey(bridge: DeploymentTelegramBridge): string {
  return bridge.name === PRIMARY_BACKEND ? 'tg:default' : `tg:default:${bridge.name}`
}

/** The setting that holds this bridge's reader URL, for error messages. */
export function telegramBridgeDatabaseSetting(bridge: DeploymentTelegramBridge | undefined): string {
  return !bridge || bridge.name === PRIMARY_BACKEND
    ? 'NUXT_TELEGRAM_DATABASE_URL'
    : `"databaseUrl" of bridge "${bridge.name}" in NUXT_TELEGRAM_EXTRA_BRIDGES`
}
