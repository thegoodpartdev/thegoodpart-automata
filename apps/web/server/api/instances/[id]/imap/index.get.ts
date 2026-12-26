/**
 * What the sync knows about a mailbox: its folders with counts, the last run,
 * and the limits the backfill works inside. A database read — no login to the
 * mail server — so the dashboard can poll it.
 *
 * Readable by anyone the connection is assigned to; a member already reaches
 * the same facts through `list-mail-folders` and `get-mailbox-status`.
 */
export default defineEventHandler(async (event) => {
  const { instance } = await requireReadableInstanceOfKind(event, getRouterParam(event, 'id'), 'imap')

  const [sync, folders] = await Promise.all([mailSyncState(instance), listMailFolders(instance)])
  const bodies = await mailBodyUsage(instance, { enabled: sync?.storeBodies ?? false })
  return {
    sync: sync && {
      lastAttemptAt: sync.lastAttemptAt,
      lastSuccessAt: sync.lastSuccessAt,
      lastErrorAt: sync.lastErrorAt,
      ...(sync.lastErrorCode && { lastError: imapErrorMessage(sync.lastErrorCode) }),
      authFailed: sync.authFailed,
      // Whether the server searches message text (#330); absent = not probed yet.
      ...(sync.bodySearch && { bodySearch: { verdict: sync.bodySearch.verdict, checkedAt: sync.bodySearch.checkedAt } }),
    },
    folders: folders.map(({ uidvalidity: _, ...folder }) => folder),
    limits: mailSyncLimits(),
    // Email text storage (#331): the switch, how far it has got, and the
    // organization's storage against its limit.
    bodies,
  }
})
