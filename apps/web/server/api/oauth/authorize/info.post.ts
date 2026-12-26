import { z } from 'zod'

const body = z.object({ params: z.record(z.string(), z.unknown()) })

/**
 * What the consent screen (`/oauth/authorize`) shows: who is asking, for which
 * connection, and what the signed-in member may do there (#413). Reads only —
 * nothing is spent or written but a metadata document's cache. A POST so the
 * request's parameters never land in a log line as a query string.
 *
 * An invalid client or redirect URI is a 400 the page shows; any later
 * problem answers `{ redirect }`, the error to send back to the client.
 */
export default defineEventHandler(async (event) => {
  const actor = await requireMembership(event)
  const { params } = await parseBody(event, body)
  const checked = await checkAuthorizeRequest(params, actor.user.id)
  if (!checked.ok) return { redirect: checked.redirect }
  return { info: await consentInfo(actor, checked.request) }
})
