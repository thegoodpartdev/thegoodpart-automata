/**
 * Check this deployment's Telegram bridges at boot.
 *
 * 1. A malformed `NUXT_TELEGRAM_EXTRA_BRIDGES` refuses to start. Skipping a bad
 *    entry instead would turn every connection on that bridge into a guarded
 *    bring-your-own one — refused, unreadable, and after the alert grace period
 *    reported to its users as down (see telegram-bridges.ts). Self-hosted
 *    installs never set it, so this cannot reach them.
 * 2. With extra bridges, one line names them (hosts only, never keys or URLs
 *    with passwords) and the weight of any not taking the default share of new
 *    connections. A deprecated field (`newSessions`) is named, not refused.
 * 3. A bridge without a reader URL for its database is announced: listing,
 *    reading and searching its chats answer 500 while status and sending keep
 *    working — a confusing state to debug from a client.
 *
 * Silent when no default bridge is configured: that deployment either does not
 * use Telegram or only serves bring-your-own bridges, which carry their own URL.
 */
export default defineNitroPlugin(() => {
  let bridges
  try {
    bridges = deploymentTelegramBridges()
  }
  catch (error) {
    console.error(`[startup] refusing to start: ${(error as Error).message}`)
    throw error
  }
  const deprecated = telegramBridgesDeprecation(extraBackendsText(useRuntimeConfig().telegramExtraBridges))
  if (deprecated) console.warn(`[startup] ${deprecated}`)
  if (bridges.length === 0) return

  if (bridges.length > 1) console.log(`[telegram] deployment bridges: ${describeDeploymentBackends(bridges)}`)

  for (const name of telegramBridgesWithoutDatabase()) {
    console.error(
      name === PRIMARY_BACKEND
        ? '[startup] NUXT_TELEGRAM_URL is set but NUXT_TELEGRAM_DATABASE_URL is not. Listing, reading and '
        + 'searching chats will fail for Telegram connections on this deployment\'s bridge; status and '
        + 'sending still work. Point it at the bridge database as the telegram_reader role.'
        : `[startup] Telegram bridge "${name}" has no "databaseUrl" in NUXT_TELEGRAM_EXTRA_BRIDGES. Listing, `
        + 'reading and searching chats will fail for connections on it; status and sending still work.',
    )
  }
})
