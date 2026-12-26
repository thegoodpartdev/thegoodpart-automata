/**
 * Which backends of one kind — Telegram bridges, Evolution servers — belong to
 * this deployment. The rules, with no I/O and no imports, so the tests can load
 * them into plain Node; telegram-bridges.ts and evolution-servers.ts give them
 * their names, telegram.ts and evolution.ts feed them runtimeConfig.
 *
 * A deployment has one backend of a kind (the primary, from `NUXT_…_URL`,
 * `_ADMIN_KEY` and `_DATABASE_URL`), and may list more in a `NUXT_…_EXTRA_…`
 * variable — the hosted offering does, once one backend's process or database is
 * full enough. Unset, the list is the one backend and nothing behaves
 * differently: self-hosted installs never set it.
 *
 * Every backend in the list is "ours" exactly as the primary is: its rows are
 * not host-guarded, read its database unguarded, get its admin key and nobody
 * else's, and count as the deployment's backend for plan limits. A row whose
 * `base_url` matches none of them is bring-your-own. That is why a malformed
 * value must refuse to start rather than be skipped: dropping an entry silently
 * turns every connection on that backend into a guarded bring-your-own one —
 * refused as a private address, unreadable, and after the alert grace period
 * reported to its users as down.
 *
 * Errors name the entry and the field, never a value: the values are admin keys
 * and database URLs.
 */

export interface DeploymentBackend {
  /** Short id for logs and pool keys. `default` is the primary. Never shown to users. */
  name: string
  url: string
  adminKey: string
  /** Read-only reader URL for this backend's database; '' when not configured. */
  databaseUrl: string
  /**
   * This backend's share of new connections: each goes to the backend with the
   * fewest connections per unit of weight. 1 unless set; 0 takes none. At least
   * one backend has a weight above 0.
   */
  weight: number
}

/** The primary's settings, as runtimeConfig holds them. */
export interface PrimaryBackendConfig {
  url: string
  adminKey: string
  databaseUrl: string
  /** `NUXT_…_WEIGHT`: unset or '' is 1. Nuxt may hand it over as a number. */
  weight?: unknown
}

/** What a kind of backend is called in errors, and the settings that name it. */
export interface BackendWording {
  /** The variable listing the extra ones. */
  extraSetting: string
  /** The primary's URL variable. */
  primarySetting: string
  /** The primary's weight variable. */
  primaryWeightSetting: string
  /** Singular; the plural adds an `s`. */
  noun: string
}

export const PRIMARY_BACKEND = 'default'

const NAME = /^[a-z0-9-]{1,20}$/
/**
 * `newSessions` is the deprecated field from when one backend took every new
 * connection. Still accepted so a deployment that sets it keeps starting, and
 * ignored (`deprecatedBackendFields` says so at boot).
 */
const FIELDS = new Set(['name', 'url', 'adminKey', 'databaseUrl', 'weight', 'newSessions'])
/** Generous; a larger ratio is more likely a typo than a plan. */
const MAX_WEIGHT = 100

function isWeight(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_WEIGHT
}

/** The primary's weight from its setting: unset or blank is 1, else a number from 0 to 100. */
function primaryWeight(raw: unknown, wording: BackendWording): number {
  if (raw === undefined || raw === null || (typeof raw === 'string' && !raw.trim())) return 1
  const value = typeof raw === 'string' ? Number(raw.trim()) : raw
  if (!isWeight(value)) throw new Error(`${wording.primaryWeightSetting}: must be a number from 0 to ${MAX_WEIGHT}`)
  return value
}
/** The Telegram bridge refuses a shorter admin key; the Evolution fork warns below 32. */
const MIN_ADMIN_KEY = 24

/**
 * Compare two backend URLs the way a person would: by origin.
 *
 * A raw string comparison makes a trailing slash, a case change or an added
 * default port look like a different backend — and every row stores `base_url`
 * as it was configured when the connection was created, so one cosmetic edit to
 * the variable would reclassify all of them as bring-your-own. They would then
 * be host-guarded, and a private address such as `http://evolution:8080` is
 * correctly refused, so status, pairing and sending would all answer 422.
 */
function sameOrigin(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false
  try {
    return new URL(a).origin.toLowerCase() === new URL(b).origin.toLowerCase()
  }
  catch {
    return a.trim().replace(/\/+$/, '') === b.trim().replace(/\/+$/, '')
  }
}

function isUrlWith(value: string, protocols: readonly string[]): boolean {
  try {
    const url = new URL(value)
    return protocols.includes(url.protocol) && Boolean(url.hostname)
  }
  catch {
    return false
  }
}

/** Same database: host, port and database name. Credentials don't make it another one. */
function sameDatabase(a: string, b: string): boolean {
  try {
    const x = new URL(a)
    const y = new URL(b)
    return x.hostname.toLowerCase() === y.hostname.toLowerCase()
      && (x.port || '5432') === (y.port || '5432')
      && x.pathname === y.pathname
  }
  catch {
    return a === b
  }
}

/**
 * The boot warning for a deprecated field in the extra list, or undefined.
 * `newSessions` once picked the one backend taking new connections; every
 * backend now takes them by weight, so it is ignored rather than refused — a
 * deployment that still sets it keeps starting.
 */
export function deprecatedBackendFields(extraRaw: string, wording: BackendWording): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(extraRaw)
  }
  catch {
    return undefined
  }
  if (!Array.isArray(parsed)) return undefined
  const named = parsed
    .filter(entry => entry && typeof entry === 'object' && Object.hasOwn(entry, 'newSessions'))
    .map(entry => typeof entry.name === 'string' ? `"${String(entry.name).slice(0, 20)}"` : '(unnamed)')
  if (!named.length) return undefined
  return `${wording.extraSetting}: "newSessions" is ignored (set on ${named.join(', ')}). Every ${wording.noun}, `
    + `${wording.primarySetting} included, now takes new connections by "weight" (default 1; 0 takes none). Remove it.`
}

/**
 * The extra list as text. Nuxt parses a JSON-looking NUXT_* value before it
 * lands in runtimeConfig (destr), so a well-formed list arrives as an array and
 * only a malformed one as a string. Back to text either way: one parser, one set
 * of errors.
 */
export function extraBackendsText(value: unknown): string {
  return typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value)
}

/**
 * The deployment's backends: the primary first, then `extraRaw`'s entries.
 *
 * Throws on anything malformed, with a message fit for a boot log. An empty
 * `extraRaw` is no extras — the single backend, and the primary takes new
 * connections. No primary URL with no extras is no backends at all
 * (bring-your-own only); extras without a primary are refused, since every rule
 * here and every existing row assumes the primary exists.
 */
export function parseDeploymentBackends(
  primary: PrimaryBackendConfig,
  extraRaw: string,
  wording: BackendWording,
): DeploymentBackend[] {
  const { noun } = wording
  const raw = extraRaw.trim()
  if (!raw) {
    if (!primary.url) return []
    // Alone, the primary takes every new connection whatever its weight says,
    // unless that is 0 — then there is nowhere to create one, refused below.
    const weight = primaryWeight(primary.weight, wording)
    if (weight === 0) throw new Error(`${wording.primaryWeightSetting}: 0 leaves no ${noun} for new connections`)
    return [{ name: PRIMARY_BACKEND, url: primary.url, adminKey: primary.adminKey, databaseUrl: primary.databaseUrl, weight }]
  }

  const fail = (why: string): never => {
    throw new Error(`${wording.extraSetting}: ${why}`)
  }

  if (!primary.url) fail(`extra ${noun}s need the primary ${noun} too — set ${wording.primarySetting}`)

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  }
  catch {
    fail('not valid JSON (expected an array of {name, url, adminKey, databaseUrl, weight?})')
  }
  if (!Array.isArray(parsed)) fail('expected a JSON array')
  const entries = parsed as unknown[]

  const extras: DeploymentBackend[] = entries.map((entry, index) => {
    const at = `entry ${index + 1}`
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail(`${at} is not an object`)
    const record = entry as Record<string, unknown>

    for (const key of Object.keys(record)) {
      // A typo such as "newSession" would otherwise do nothing, silently.
      if (!FIELDS.has(key)) fail(`${at} has an unknown field "${key.slice(0, 40)}"`)
    }
    const { name, url, adminKey, databaseUrl, newSessions, weight } = record

    if (typeof name !== 'string' || !NAME.test(name)) fail(`${at}: "name" must be 1–20 of a-z, 0-9, -`)
    if (name === PRIMARY_BACKEND) fail(`${at}: "name" may not be "${PRIMARY_BACKEND}" (that is ${wording.primarySetting})`)
    const label = `${noun} "${name as string}"`
    if (typeof url !== 'string' || !isUrlWith(url, ['http:', 'https:'])) fail(`${label}: "url" must be an http(s) URL`)
    if (typeof adminKey !== 'string' || adminKey.length < MIN_ADMIN_KEY) fail(`${label}: "adminKey" must be at least ${MIN_ADMIN_KEY} characters`)
    if (typeof databaseUrl !== 'string' || !isUrlWith(databaseUrl, ['postgres:', 'postgresql:'])) fail(`${label}: "databaseUrl" must be a postgres:// URL`)
    if (newSessions !== undefined && typeof newSessions !== 'boolean') fail(`${label}: "newSessions" must be true or false`)
    if (weight !== undefined && !isWeight(weight)) fail(`${label}: "weight" must be a number from 0 to ${MAX_WEIGHT}`)

    return {
      name: name as string,
      url: url as string,
      adminKey: adminKey as string,
      databaseUrl: databaseUrl as string,
      weight: weight === undefined ? 1 : weight as number,
    }
  })

  const all: DeploymentBackend[] = [
    { name: PRIMARY_BACKEND, url: primary.url, adminKey: primary.adminKey, databaseUrl: primary.databaseUrl, weight: primaryWeight(primary.weight, wording) },
    ...extras,
  ]

  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      const [a, b] = [all[i]!, all[j]!]
      if (a.name === b.name) fail(`two ${noun}s are named "${b.name}"`)
      if (sameOrigin(a.url, b.url)) fail(`${noun}s "${a.name}" and "${b.name}" have the same URL`)
      if (a.databaseUrl && b.databaseUrl && sameDatabase(a.databaseUrl, b.databaseUrl)) {
        fail(`${noun}s "${a.name}" and "${b.name}" name the same database; each ${noun} owns its own`)
      }
    }
  }

  // Every backend shares new connections by weight (`rankBackendsForNewConnections`),
  // the primary included: connections leave every backend over time, and the
  // room they free is taken up again. 0 opts one out; all of them can't be.
  if (!all.some(backend => backend.weight > 0)) {
    fail(`every ${noun} has weight 0 (with ${wording.primaryWeightSetting}), so new connections have nowhere to go`)
  }

  return all
}

/** The backend a connection's `base_url` names, or undefined (bring-your-own). */
export function findDeploymentBackend(
  backends: readonly DeploymentBackend[],
  baseUrl: string | undefined,
): DeploymentBackend | undefined {
  if (!baseUrl) return undefined
  return backends.find(backend => sameOrigin(backend.url, baseUrl))
}

/** The two columns of a connection row that say which backend it is on. */
export interface BackendRow {
  admin_key?: string
  base_url?: string
}

/**
 * Where a connection lives, as one answer: whether it is on one of this
 * deployment's backends (`ours`), and which one (`backend`).
 *
 * The single rule behind `onDeploymentServer` / `deploymentServerOf` and their
 * Telegram twins — computing "is this ours" slightly differently in two places
 * already produced one bug, so both halves come from here:
 *
 * - A row carrying its own admin key is bring-your-own, whatever its URL.
 * - An empty `base_url` is the primary, as it always was (rows created before
 *   the URL was stored point at whatever the primary setting is).
 * - Otherwise the backend whose URL has the row's origin, or none.
 * - With no backend configured at all, a row without its own key still counts
 *   as ours (`ours` true, `backend` undefined) — unchanged from before there
 *   could be several.
 */
export function placeOnDeployment(
  backends: readonly DeploymentBackend[],
  row: BackendRow,
): { ours: boolean, backend: DeploymentBackend | undefined } {
  if (row.admin_key) return { ours: false, backend: undefined }
  const backend = row.base_url ? findDeploymentBackend(backends, row.base_url) : backends[0]
  return { ours: backend !== undefined || backends.length === 0, backend }
}

/** A parsed backend list and the raw config it was parsed from. */
export interface BackendsMemo {
  key: string
  backends: DeploymentBackend[]
}

/**
 * Parse the backends unless `memo` already holds them for these exact config
 * values. Memoised on the raw values rather than once, so nothing reads
 * runtimeConfig at module load (the TDZ trap, see CLAUDE.md): the caller keeps
 * the memo in its own module-level `let` and passes it in.
 */
export function memoDeploymentBackends(
  memo: BackendsMemo | undefined,
  primary: PrimaryBackendConfig,
  extraRaw: string,
  parse: (primary: PrimaryBackendConfig, extraRaw: string) => DeploymentBackend[],
): BackendsMemo {
  const key = [primary.url, primary.adminKey, primary.databaseUrl, String(primary.weight ?? ''), extraRaw].join('\u0000')
  return memo?.key === key ? memo : { key, backends: parse(primary, extraRaw) }
}

/**
 * The backends new connections may be created on (weight above 0), in list
 * order. Empty only when there is no backend at all.
 */
export function backendsForNewConnections(backends: readonly DeploymentBackend[]): DeploymentBackend[] {
  return backends.filter(backend => backend.weight > 0)
}

/** One `GROUP BY base_url` row: how many connections name that URL. */
export interface BackendCountRow {
  base_url?: string
  connections: number
}

/**
 * Connections per backend name, from counts grouped by `base_url` over rows
 * without their own admin key (bring-your-own rows are someone else's server).
 * Matched by `placeOnDeployment`'s rule, so an empty `base_url` counts for the
 * primary and a cosmetic URL difference still counts for the right backend.
 */
export function countConnectionsByBackend(
  backends: readonly DeploymentBackend[],
  rows: readonly BackendCountRow[],
): Map<string, number> {
  const counts = new Map<string, number>()
  for (const row of rows) {
    const { backend } = placeOnDeployment(backends, { base_url: row.base_url })
    if (backend) counts.set(backend.name, (counts.get(backend.name) ?? 0) + row.connections)
  }
  return counts
}

/**
 * The backends taking new connections, best first: the fewest connections per
 * unit of weight, ties to the earlier in the list. The caller tries them in this
 * order and moves on only when one cannot create — never to a backend of
 * weight 0.
 *
 * Connection count is a proxy for load, and a cheap one: one busy account can
 * cost a backend more than dozens of quiet ones. It is what can be read from
 * the app database without asking any backend anything at create time.
 */
export function rankBackendsForNewConnections(
  backends: readonly DeploymentBackend[],
  counts: ReadonlyMap<string, number>,
): DeploymentBackend[] {
  const load = (backend: DeploymentBackend) => (counts.get(backend.name) ?? 0) / backend.weight
  return backendsForNewConnections(backends).sort((a, b) => load(a) - load(b))
}

/** For the log line saying why a backend was picked: `tg3=12, tg4=15 (weight 2)`. */
export function describeBackendLoad(
  ranked: readonly DeploymentBackend[],
  counts: ReadonlyMap<string, number>,
): string {
  return ranked
    .map(backend => `${backend.name}=${counts.get(backend.name) ?? 0}${backend.weight === 1 ? '' : ` (weight ${backend.weight})`}`)
    .join(', ')
}

/** The host of a backend's URL, for logs and operator mail. */
export function backendHost(backend: DeploymentBackend): string {
  try {
    return new URL(backend.url).host
  }
  catch {
    return '(unparseable)'
  }
}

function weightTag(backend: DeploymentBackend): string {
  if (backend.weight === 0) return ' [no new connections]'
  return backend.weight === 1 ? '' : ` [weight ${backend.weight}]`
}

/** One line for the boot log: names and hosts, never keys or database URLs. */
export function describeDeploymentBackends(backends: readonly DeploymentBackend[]): string {
  return backends
    .map(backend => `${backend.name}=${backendHost(backend)}${backend.databaseUrl ? '' : ' (no database URL)'}${weightTag(backend)}`)
    .join(', ')
}
