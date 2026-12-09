import type { PosthogSettings } from './config.ts'
import { describeError } from './http-error.ts'

/**
 * Erases a deleted account from PostHog, the web UI's product analytics
 * (`app/plugins/posthog.client.ts`). The only file that talks to PostHog's
 * private API; the browser only ever sends events.
 *
 * What the browser leaves there, and what this removes:
 *
 *   person, keyed by user id   bulk-deleted by distinct id, with its events
 *                              (identify carries email + name) and recordings
 *                              (off today; asked anyway, costs nothing)
 *   `organization` group       PostHog has no API that deletes a group, so its
 *                              `name` (on self-signup often the person's own
 *                              name) is unset; the key is the org id, and the
 *                              `plan` left behind says nothing about anyone
 *
 * Events PostHog deletes in a background run, persons within minutes. A
 * person PostHog never saw (deleted before PostHog was added, a browser
 * blocking it) answers `persons_found: 0`, which is done, not a failure.
 *
 * Needs a personal API key with `person:write` and `group:write` (write
 * includes read) on the project. Never sends an email address: the person is
 * found by user id, the group by org id.
 */

const REQUEST_TIMEOUT_MS = 15_000
const AUTH_PAUSE_MS = 60_000
const TRANSIENT_PAUSE_MS = 15_000
/** The group type `posthog.group('organization', …)` creates. */
const ORG_GROUP_TYPE = 'organization'
/**
 * `deletion_errors` steps PostHog documents as not leaving the person behind
 * (bookkeeping after the delete), so not worth a retry.
 */
const HARMLESS_STEPS = new Set(['log_activity', 'publish_clickhouse_tombstone'])

export class PosthogError extends Error {
  /** 0 when PostHog did not answer at all. */
  readonly status: number
  /** When the rate limit resets, if PostHog said. */
  readonly retryAt?: number
  /**
   * A 404 that means the project id or the key is wrong, not that the thing
   * is gone. Treated like a refused key: stop and say so, never skip.
   */
  readonly misconfigured: boolean
  /** A 202 whose body says the person was not deleted: PostHog says retry it. */
  readonly incomplete: boolean

  constructor(status: number, detail?: string, options: { retryAt?: number, misconfigured?: boolean, incomplete?: boolean } = {}) {
    super(status === 0
      ? `PostHog did not answer${detail ? `: ${detail}` : ''}`
      : `PostHog answered ${status}${detail ? `: ${detail}` : ''}`)
    this.status = status
    this.retryAt = options.retryAt
    this.misconfigured = options.misconfigured ?? false
    this.incomplete = options.incomplete ?? false
  }

  get kind(): 'retry' | 'auth' | 'permanent' {
    if (this.status === 0 || this.status >= 500 || this.status === 429 || this.incomplete) return 'retry'
    if (this.status === 401 || this.status === 403 || this.misconfigured) return 'auth'
    return 'permanent'
  }
}

interface BulkDeleteAnswer {
  persons_found?: number
  persons_queued_for_deletion?: number
  persons_deleted?: number
  deletion_errors?: { person_uuid?: string, step?: string }[]
}

export class AnalyticsErasure {
  readonly configured: boolean
  private readonly settings?: PosthogSettings
  private pausedUntil = 0
  /** `undefined` = not looked up yet; `null` = the project has no organization group type. */
  private orgGroupIndex?: number | null

  constructor(settings: PosthogSettings | undefined) {
    this.settings = settings
    this.configured = settings !== undefined
  }

  get status(): 'unconfigured' | 'configured' {
    return this.configured ? 'configured' : 'unconfigured'
  }

  get paused(): boolean {
    return Date.now() < this.pausedUntil
  }

  /**
   * Delete the person whose distinct id is this user id, with its events and
   * recordings. Answers whether PostHog had one.
   */
  async deletePerson(userId: string): Promise<'deleted' | 'absent'> {
    const answer = await this.call('POST', '/persons/bulk_delete/', {
      distinct_ids: [userId],
      delete_events: true,
      delete_recordings: true,
    }, { notFoundIsConfig: true }) as BulkDeleteAnswer | undefined

    // A 202 reports failures in its body, not its status.
    const failed = (answer?.deletion_errors ?? []).filter(e => !HARMLESS_STEPS.has(e.step ?? ''))
    if (failed.length > 0) {
      throw new PosthogError(202, `deletion did not complete (${failed.map(e => e.step ?? 'unknown step').join(', ')})`, { incomplete: true })
    }
    return (answer?.persons_found ?? 0) > 0 ? 'deleted' : 'absent'
  }

  /**
   * Unset the name on this organization's group. Answers `absent` when the
   * project has no organization groups or none for this org.
   */
  async stripOrgGroup(orgId: string): Promise<'stripped' | 'absent'> {
    const index = await this.organizationGroupIndex()
    if (index === null) return 'absent'
    const query = new URLSearchParams({ group_key: orgId, group_type_index: String(index) })
    try {
      await this.call('POST', `/groups/delete_property/?${query}`, { $unset: 'name' })
      return 'stripped'
    }
    catch (error) {
      // The group type exists (just read), so a 404 here is this group.
      if (error instanceof PosthogError && error.status === 404) return 'absent'
      throw error
    }
  }

  /**
   * Stop passes for a while after a failure that may pass, or a key/project
   * that is wrong. Logged once per pause, since passes stop while paused.
   */
  pauseFor(error: PosthogError): void {
    if (error.kind === 'auth') {
      this.pausedUntil = Date.now() + AUTH_PAUSE_MS
      console.error(`[analytics-erasure] ${error.message}. Check POSTHOG_PERSONAL_API_KEY (scopes person:write, group:write) and POSTHOG_PROJECT_ID. Paused for a minute.`)
      return
    }
    this.pausedUntil = Math.max(error.retryAt ?? 0, Date.now() + TRANSIENT_PAUSE_MS)
    console.warn(`[analytics-erasure] ${error.message}; trying again in ${Math.ceil((this.pausedUntil - Date.now()) / 1000)} s`)
  }

  private async organizationGroupIndex(): Promise<number | null> {
    if (this.orgGroupIndex !== undefined) return this.orgGroupIndex
    const answer = await this.call('GET', '/groups_types/', undefined, { notFoundIsConfig: true }) as
      { group_type?: unknown, group_type_index?: unknown }[] | { results?: { group_type?: unknown, group_type_index?: unknown }[] } | undefined
    const types = Array.isArray(answer) ? answer : answer?.results ?? []
    const found = types.find(t => t.group_type === ORG_GROUP_TYPE)
    const index = typeof found?.group_type_index === 'number' ? found.group_type_index : null
    // A missing type is not cached: the first group may be created any time.
    if (index !== null) this.orgGroupIndex = index
    return index
  }

  private async call(method: 'GET' | 'POST', path: string, body?: unknown, options: { notFoundIsConfig?: boolean } = {}): Promise<unknown> {
    const settings = this.settings
    if (!settings) throw new Error('PostHog erasure is not configured')
    let response: Response
    try {
      response = await fetch(`${settings.apiUrl}/api/projects/${settings.projectId}${path}`, {
        method,
        headers: {
          'authorization': `Bearer ${settings.apiKey}`,
          'accept': 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    }
    catch (error) {
      throw new PosthogError(0, describeError(error))
    }

    const text = await response.text().catch(() => '')
    let json: unknown
    try {
      json = text ? JSON.parse(text) : undefined
    }
    catch {
      json = undefined
    }
    if (response.ok) return json

    // PostHog's error body: { type, code, detail, attr }. `detail` names what
    // was wrong with the request; what we send holds ids only, no address.
    const fields = (json && typeof json === 'object' ? json : {}) as { detail?: unknown }
    const seconds = Number(response.headers.get('retry-after') ?? Number.NaN)
    throw new PosthogError(
      response.status,
      typeof fields.detail === 'string' ? fields.detail.slice(0, 200) : undefined,
      {
        retryAt: Number.isFinite(seconds) && seconds >= 0 ? Date.now() + seconds * 1000 : undefined,
        misconfigured: response.status === 404 && options.notFoundIsConfig === true,
      },
    )
  }
}
