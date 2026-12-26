/**
 * The "Test connection" step after a mailbox is added: does this mail server
 * search inside emails? Logs in now and asks (`testMailBodySearch`), so setup
 * can offer email text storage (#331) before the owner connects an AI.
 *
 * Answers the verdict and the organization's email text storage (for the
 * step's wording). `unknown` = the test could not tell — an empty INBOX,
 * nothing but HTML mail — and the sync asks again on its own.
 *
 * Manage-only, like Sync now: it is a login to someone's mailbox on demand.
 * The setup screen calls it once, and not at all when the sync already has a
 * verdict, so a page reload does not log in again.
 */
export default defineEventHandler(async (event) => {
  const { instance } = await requireManagedInstanceOfKind(event, getRouterParam(event, 'id'), 'imap')

  const verdict = await testMailBodySearch(instance)
  const sync = await mailSyncState(instance)
  return {
    verdict,
    bodies: await mailBodyUsage(instance, { enabled: sync?.storeBodies ?? false }),
  }
})
