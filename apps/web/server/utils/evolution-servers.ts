import {
  backendHost,
  deprecatedBackendFields,
  parseDeploymentBackends,
  PRIMARY_BACKEND,
  type BackendWording,
  type DeploymentBackend,
  type PrimaryBackendConfig,
} from './deployment-backends.ts'

/**
 * Which Evolution servers belong to this deployment: `NUXT_EVOLUTION_URL` and
 * any in `NUXT_EVOLUTION_EXTRA_SERVERS`. The rules are deployment-backends.ts's,
 * shared with Telegram bridges; this file names them for Evolution. No Nuxt
 * imports, so test/evolution-servers.test.mjs can load it into plain Node.
 * `deploymentEvolutionServers()` in evolution.ts feeds it runtimeConfig.
 *
 * Each server is a whole Evolution of its own — process, Redis and Postgres —
 * and a connection stays on the one it was created on: its WhatsApp session
 * lives in that server's database, so moving it would cost a new QR scan.
 */

export type DeploymentEvolutionServer = DeploymentBackend

const WORDING: BackendWording = {
  extraSetting: 'NUXT_EVOLUTION_EXTRA_SERVERS',
  primarySetting: 'NUXT_EVOLUTION_URL',
  primaryWeightSetting: 'NUXT_EVOLUTION_WEIGHT',
  noun: 'server',
}

export function parseEvolutionServers(
  primary: PrimaryBackendConfig,
  extraRaw: string,
): DeploymentEvolutionServer[] {
  return parseDeploymentBackends(primary, extraRaw, WORDING)
}

/** The boot warning for a deprecated field in NUXT_EVOLUTION_EXTRA_SERVERS, or undefined. */
export function evolutionServersDeprecation(extraRaw: string): string | undefined {
  return deprecatedBackendFields(extraRaw, WORDING)
}

/**
 * The shared pool's key for this server's message database: the primary keeps
 * `evo:default`, an extra server gets `evo:server:<name>`. One key per database
 * matters — the pool cache treats a different URL under one key as a rotated
 * secret and would rebuild the pool on every alternating read.
 *
 * Not `evo:default:<name>`, as Telegram's is: `evo:default:status`, `:counts`,
 * `:lids` and `:names` are the primary's own side pools, so a server given one
 * of those names would share a key with a different database.
 */
export function evolutionServerPoolKey(server: DeploymentEvolutionServer | undefined): string {
  return !server || server.name === PRIMARY_BACKEND ? 'evo:default' : `evo:server:${server.name}`
}

/** The setting that holds this server's message-database URL, for error messages. */
export function evolutionServerDatabaseSetting(server: DeploymentEvolutionServer | undefined): string {
  return !server || server.name === PRIMARY_BACKEND
    ? 'NUXT_EVOLUTION_DATABASE_URL'
    : `"databaseUrl" of server "${server.name}" in NUXT_EVOLUTION_EXTRA_SERVERS`
}

/**
 * What to call this server to the operator, who has to restart the right one:
 * just "the Evolution service" while there is only one, its name and host once
 * there are several. For logs and operator mail only, never a customer.
 */
export function evolutionServiceLabel(
  servers: readonly DeploymentEvolutionServer[],
  server: DeploymentEvolutionServer | undefined,
): string {
  return servers.length > 1 && server
    ? `the Evolution service "${server.name}" (${backendHost(server)})`
    : 'the Evolution service'
}
