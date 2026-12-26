import {
  countConnectionsByBackend,
  describeBackendLoad,
  backendsForNewConnections,
  rankBackendsForNewConnections,
  type BackendCountRow,
  type DeploymentBackend,
} from './deployment-backends'

/**
 * Which of this deployment's backends a new connection should be created on,
 * best first. The rule is `rankBackendsForNewConnections` (fewest connections per unit
 * of weight, every backend of weight above 0, the primary included); this file
 * supplies the counts.
 *
 * With one backend taking new connections — every self-hosted install — this
 * answers that one backend without a query, exactly as before there could be
 * several.
 *
 * The count is one grouped read of the app database, never a request to a
 * backend. If it fails the list order is used instead: the create that follows
 * writes to the same database and gives the real answer.
 */
export interface NewConnectionPlan<B extends DeploymentBackend> {
  /** The backends to try, in order. Empty when the deployment has none. */
  ranked: B[]
  /** The log fragment saying why, when there was a choice to make. */
  why?: string
}

export async function planNewConnection<B extends DeploymentBackend>(
  kind: 'whatsapp' | 'telegram',
  backends: readonly B[],
): Promise<NewConnectionPlan<B>> {
  const eligible = backendsForNewConnections(backends) as B[]
  if (eligible.length <= 1) return { ranked: eligible }

  let rows: BackendCountRow[]
  try {
    const sql = await appDb()
    // Rows carrying their own admin key are on a server a user supplied, not ours.
    rows = await sql<BackendCountRow[]>`
      SELECT base_url, count(*)::int AS connections
      FROM app.instances
      WHERE kind = ${kind} AND coalesce(admin_key, '') = ''
      GROUP BY base_url`
  }
  catch (error) {
    console.error(`[${kind}] could not count connections per backend; trying them in list order: ${(error as Error | undefined)?.message}`)
    return { ranked: eligible }
  }

  const counts = countConnectionsByBackend(backends, rows)
  const ranked = rankBackendsForNewConnections(backends, counts) as B[]
  return { ranked, why: describeBackendLoad(ranked, counts) }
}
