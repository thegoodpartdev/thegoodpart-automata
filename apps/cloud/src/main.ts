import { Billing } from './billing.ts'
import { type CloudConfig, loadConfig } from './config.ts'
import { ConsentRegions } from './consent-region.ts'
import { AnalyticsErasure } from './analytics-erasure.ts'
import { Crm } from './crm.ts'
import { syncActivityDates } from './crm-activity.ts'
import { connect, ensureCloudSchema, waitForApp } from './db.ts'
import { createCloudServer } from './http.ts'
import { describeError } from './http-error.ts'
import { consumeAnalyticsErasureEvents, consumeBillingEvents, consumeCrmEvents } from './outbox.ts'
import { applyPlanEntitlements, recordPlanChanges, writeEntitlementDefaults } from './plans.ts'
import { markReconciled, snapshotRevenue } from './revenue.ts'
import { SelfHostUpdates } from './self-host-updates.ts'

/**
 * The hosted offering's service: everything the hosted deployment does that a
 * self-hosted one never should: plans and Stripe, and the Brevo CRM sync, both
 * fed by the web app's event outbox. PostHog telemetry joins them later.
 *
 * The web app enforces limits from its own database and knows no plan; this
 * service writes those limits. It never serves a browser — the web app calls
 * it with an admin key — and Stripe calls its webhook.
 */

const OUTBOX_INTERVAL_MS = 15_000
/** How often to ask whether a daily job (activity dates, revenue snapshot) is due; each runs once per day. */
const DAILY_CHECK_INTERVAL_MS = 10 * 60_000
const RECONCILE_INTERVAL_MS = 60 * 60 * 1000
const RECONCILE_FIRST_DELAY_MS = 60_000
const SELF_HOST_SYNC_INTERVAL_MS = 10 * 60_000

// Defence in depth: every request path catches its own rejections; one that
// slips through is logged and the process keeps serving. Exiting would stop
// the Stripe webhook, the outbox consumers and the Billing page for one failed
// operation, and every write here is idempotent and re-driven by reconcile.
// Failures that must restart the process (startWork) exit explicitly; thrown
// (uncaught) exceptions stay fatal.
process.on('unhandledRejection', (error) => {
  console.error(`[cloud] unhandled rejection: ${describeError(error)}`)
})

let config: CloudConfig
try {
  config = loadConfig()
}
catch (error) {
  console.error((error as Error).message)
  process.exit(1)
}

const sql = connect(config.databaseUrl)

try {
  await ensureCloudSchema(sql)
}
catch (error) {
  console.error(`cloud cannot start: could not prepare schema "cloud": ${describeError(error)}`)
  await sql.end({ timeout: 5 })
  process.exit(1)
}

const billing = new Billing(sql, config.stripe, config.appUrl)
const crm = new Crm(sql, config.brevo)
const erasure = new AnalyticsErasure(config.posthog)
const state = { appReady: false, stopped: false }
const regions = new ConsentRegions(config.ipLookupUrl)
const selfHost = new SelfHostUpdates(sql, crm, config.brevo?.selfHostList, config.brevo?.selfHostDoi)
const server = createCloudServer(billing, crm, erasure, regions, selfHost, config, state)

// :: accepts IPv6 and IPv4 (legacy Railway private networking is IPv6-only).
// A host with IPv6 disabled refuses :: outright, so fall back to IPv4 there.
await new Promise<void>((resolve, reject) => {
  server.once('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EAFNOSUPPORT') return reject(error)
    server.listen(config.port, '0.0.0.0', resolve)
  })
  server.listen(config.port, '::', resolve)
})
console.info(`[cloud] listening on :${config.port}`)
if (!billing.configured) {
  console.warn('[cloud] STRIPE_SECRET_KEY is not set — running without billing. Plan limits are still written; starting Pro answers 503.')
  if (config.ignoredStripeVars.length > 0) {
    console.warn(`[cloud] ignoring ${config.ignoredStripeVars.join(', ')}: they do nothing without STRIPE_SECRET_KEY.`)
  }
}
if (!crm.configured) {
  console.info('[cloud] BREVO_API_KEY is not set — running without the CRM sync.')
  if (config.ignoredBrevoVars.length > 0) {
    console.warn(`[cloud] ignoring ${config.ignoredBrevoVars.join(', ')}: they do nothing without BREVO_API_KEY.`)
  }
}

if (!erasure.configured) {
  console.info('[cloud] POSTHOG_PERSONAL_API_KEY is not set — deleted accounts are not erased from PostHog; delete their persons by hand.')
  if (config.ignoredPosthogVars.length > 0) {
    console.warn(`[cloud] ignoring ${config.ignoredPosthogVars.join(', ')}: they do nothing without POSTHOG_PERSONAL_API_KEY.`)
  }
}

if (selfHost.status === 'stored-only') {
  console.info('[cloud] BREVO_SELF_HOST_LIST is not set — self-hoster update signups are stored and added to the list once it is.')
}
else if (selfHost.status === 'confirming') {
  console.info('[cloud] self-hoster update signups confirm by email (BREVO_SELF_HOST_DOI_TEMPLATE) before joining the list.')
}

const timers: NodeJS.Timeout[] = []

/** Run `pass` every interval, skipping a tick while the previous pass is still going. */
function everyTick(label: string, pass: () => Promise<unknown>, intervalMs = OUTBOX_INTERVAL_MS): void {
  let running = false
  timers.push(setInterval(() => {
    if (running) return
    running = true
    pass()
      .catch(error => console.error(`[${label}] pass failed: ${describeError(error)}`))
      .finally(() => { running = false })
  }, intervalMs))
}

// Self-hoster update signups that did not reach Brevo when they arrived. Needs
// only the cloud schema, so it does not wait for the web app.
everyTick('self-host', () => selfHost.syncPending(), SELF_HOST_SYNC_INTERVAL_MS)

/**
 * Once the web app's schema is there: publish Free's limits for new
 * organizations, bring every organization's limits into line with its stored
 * plan, then start the outbox consumers and the reconcile.
 */
async function startWork(): Promise<void> {
  await waitForApp(sql, state)
  if (state.stopped) return

  await writeEntitlementDefaults(sql)
  await sql.begin(async (tx) => {
    const changes = await applyPlanEntitlements(tx)
    await recordPlanChanges(tx, changes)
    if (changes.length) console.info(`[cloud] set plan limits on ${changes.length} organization(s)`)
  })
  state.appReady = true
  console.info('[cloud] ready')

  everyTick('outbox', () => consumeBillingEvents(sql, billing))
  // A separate guard and cursor: a slow or paused Brevo never holds up seats
  // and cancellations, and the reverse.
  if (crm.configured) everyTick('crm', () => consumeCrmEvents(sql, crm))
  // Own guard and cursor too: PostHog down never holds up seats or contacts.
  if (erasure.configured) everyTick('analytics-erasure', () => consumeAnalyticsErasureEvents(sql, erasure))
  // Last-call dates, once per UTC day (crm-activity.ts). Checked every ten
  // minutes so a restart or a paused run resumes soon; the lease and the
  // finished day keep it to one run per day across replicas.
  if (crm.configured) everyTick('crm-activity', () => syncActivityDates(sql, crm), DAILY_CHECK_INTERVAL_MS)

  // The backstop for a lost webhook and a seat sync that failed: re-read every
  // billed organization. Idempotent, so several replicas may run it.
  const reconcile = async () => {
    if (!billing.configured) return
    let synced = 0
    let failed = 0
    for (const orgId of await billing.billedOrgIds()) {
      try {
        await billing.syncOrg(orgId)
        await billing.syncSeats(orgId)
        synced++
      }
      catch (error) {
        failed++
        console.error(`[reconcile] organization ${orgId} failed: ${describeError(error)}`)
      }
    }
    if (synced || failed) console.info(`[reconcile] ${synced} organization(s) synced, ${failed} failed`)
    // A finished pass, failures included (they are logged): the revenue
    // snapshot waits for one that ended after the day it describes.
    await markReconciled(sql)
  }
  const runReconcile = () => { reconcile().catch(error => console.error(`[reconcile] failed: ${describeError(error)}`)) }
  timers.push(setInterval(runReconcile, RECONCILE_INTERVAL_MS))
  // Once soon after boot too: an interval restarted by every deploy would
  // otherwise never fire on a day with deploys less than an hour apart, and
  // cloud.stripe_subscriptions promises to be within an hour of Stripe.
  timers.push(setTimeout(runReconcile, RECONCILE_FIRST_DELAY_MS))

  // Yesterday's revenue row (revenue.ts), from what the reconcile stored.
  // Checked every ten minutes; claimed once per Eastern day across replicas.
  if (billing.configured) everyTick('revenue', () => snapshotRevenue(sql), DAILY_CHECK_INTERVAL_MS)
}

startWork().catch((error) => {
  // Without the defaults row the web app refuses signups, so this must not be
  // a silent failure; exiting lets the platform restart and retry.
  console.error(`[cloud] could not start work: ${describeError(error)}`)
  process.exit(1)
})

async function stop(signal: string): Promise<void> {
  if (state.stopped) return
  state.stopped = true
  console.info(`[cloud] ${signal}: stopping`)
  for (const timer of timers) clearInterval(timer)
  server.close()
  await sql.end({ timeout: 5 })
  process.exit(0)
}

process.on('SIGTERM', () => { void stop('SIGTERM') })
process.on('SIGINT', () => { void stop('SIGINT') })
