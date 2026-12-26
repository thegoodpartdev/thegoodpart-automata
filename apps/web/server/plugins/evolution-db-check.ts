/**
 * Check this deployment's Evolution servers at boot.
 *
 * 1. A malformed `NUXT_EVOLUTION_EXTRA_SERVERS` refuses to start. Skipping a bad
 *    entry instead would turn every connection on that server into a guarded
 *    bring-your-own one — refused, unreadable, and after the alert grace period
 *    reported to its users as down (see deployment-backends.ts). Self-hosted
 *    installs never set it, so this cannot reach them.
 * 2. With extra servers, one line names them (hosts only, never keys or URLs
 *    with passwords) and the weight of any not taking the default share of new
 *    connections. A deprecated field (`newSessions`) is named, not refused.
 * 3. A server without a message-database URL is announced. `read-messages` and
 *    `search-messages` both read Evolution's database directly — its API cannot
 *    deduplicate the rows a re-pair leaves behind, and cannot search message
 *    content at all. Without the URL both answer 500, while the web UI, pairing
 *    and `send-text-message` carry on working: a confusing state to debug from a
 *    client, so it is said once, where an operator reading the log will see it.
 *
 * The third is scoped to accounts on *this deployment's* servers. One that
 * brought its own server carries its own database URL and reads fine without
 * it, so the message must not claim reading is broken outright.
 */
export default defineNitroPlugin(() => {
  let servers
  try {
    servers = deploymentEvolutionServers()
  }
  catch (error) {
    console.error(`[startup] refusing to start: ${(error as Error).message}`)
    throw error
  }
  const deprecated = evolutionServersDeprecation(extraBackendsText(useRuntimeConfig().evolutionExtraServers))
  if (deprecated) console.warn(`[startup] ${deprecated}`)

  if (servers.length > 1) console.log(`[evolution] deployment servers: ${describeDeploymentBackends(servers)}`)

  // Only the primary can lack one: an extra entry without it refuses to start.
  if (!evolutionServersWithoutDatabase().length) return

  console.error(
    '[startup] NUXT_EVOLUTION_DATABASE_URL is not set. Reading and searching messages '
    + `will fail for accounts on this deployment's ${servers.length > 1 ? 'primary ' : ''}Evolution server; pairing and sending `
    + 'still work, and an account on its own Evolution server reads through the database URL '
    + 'stored on that connection. See docs/whatsapp.md "Reading and searching messages".',
  )
})
