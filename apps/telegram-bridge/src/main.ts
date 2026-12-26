import { type BridgeConfig, loadConfig } from './config.ts'
import { BRIDGE_SCHEMA, connect, ensureBridgeSchema, grantReader, migrate, searchIndexState, trigramIndexExists } from './db.ts'
import { createBridgeServer } from './http.ts'
import { describeError } from './http-error.ts'
import { startLoopMonitor } from './loop-monitor.ts'
import { SessionManager } from './sessions.ts'

// Defence in depth: every request path catches its own rejections; one that
// slips through is logged and the process keeps serving. Exiting would drop
// every tenant's Telegram connection over one failed operation, and nothing
// it could leave behind needs a restart: session locks are re-verified every
// 5 s on their own connection, and shutdown only ever disconnects. Thrown
// (uncaught) exceptions stay fatal.
process.on('unhandledRejection', (error) => {
  console.error(`[bridge] unhandled rejection: ${describeError(error)}`)
})

let config: BridgeConfig
try {
  config = loadConfig()
}
catch (error) {
  console.error((error as Error).message)
  process.exit(1)
}

// Before anything slow, so a stall during boot or catch-up is logged too.
startLoopMonitor()

const sql = connect(config.databaseUrl)

try {
  await ensureBridgeSchema(sql)
}
catch (error) {
  console.error((error as Error).message)
  await sql.end({ timeout: 5 })
  process.exit(1)
}

const applied = await migrate(sql)
if (applied.length > 0) console.info(`[db] applied ${applied.join(', ')} in schema ${BRIDGE_SCHEMA}`)

// Every boot until it is fixed: message search stays on the older trigram index
// meanwhile, which works but costs this database far more. Once the full-text
// index is valid, the trigram index left behind (0011 drops it only where the
// full-text index already existed) is dead weight on every insert.
const searchIndex = await searchIndexState(sql)
if (searchIndex === 'missing') {
  console.warn(
    '[db] messages_text_fts does not exist: migration 0010 does not build it on a large messages table. '
    + 'Build it by hand with CREATE INDEX CONCURRENTLY — see docs/telegram.md "Search index".',
  )
}
else if (searchIndex === 'invalid') {
  console.warn(
    '[db] messages_text_fts is invalid (a CONCURRENTLY build failed or is still running). If no build is running, '
    + 'drop it with DROP INDEX CONCURRENTLY and build it again — see docs/telegram.md "Search index".',
  )
}
else if (await trigramIndexExists(sql)) {
  console.warn(
    '[db] messages_text_trgm is no longer used by search (messages_text_fts is), but every insert still writes to it. '
    + 'Drop it with DROP INDEX CONCURRENTLY IF EXISTS telegram.messages_text_trgm — see docs/telegram.md "Search index".',
  )
}

if (config.readerRole && !(await grantReader(sql, config.readerRole))) {
  console.warn(
    `[db] TELEGRAM_READER_ROLE names "${config.readerRole}", which does not exist. Create it with LOGIN and no other `
    + 'privileges, then restart the bridge to have it granted read access to synced data.',
  )
}

const manager = new SessionManager(sql, config)
const server = createBridgeServer(manager, config)

// :: accepts IPv6 and IPv4. Legacy Railway private networking is IPv6-only.
await new Promise<void>(resolve => server.listen(config.port, '::', resolve))
console.info(`[bridge] listening on :${config.port}${config.testServers ? ' — Telegram TEST servers' : ''}`)
if (!config.telegram) {
  console.warn(
    '[bridge] TELEGRAM_API_ID / TELEGRAM_API_HASH are not set — running without Telegram. '
    + 'Create an app at my.telegram.org and set both to enable it.',
  )
}

await manager.start()

let stopping = false
async function stop(signal: string): Promise<void> {
  if (stopping) return
  stopping = true
  console.info(`[bridge] ${signal}: disconnecting sessions (they stay linked)`)
  server.close()
  await manager.shutdown()
  await sql.end({ timeout: 5 })
  process.exit(0)
}

process.on('SIGTERM', () => { void stop('SIGTERM') })
process.on('SIGINT', () => { void stop('SIGINT') })
