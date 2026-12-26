import { throttleAddress } from '../../utils/attempt-log'

/**
 * RFC 7591 dynamic client registration (#413). Anonymous, so the only rows a
 * stranger can create: throttled per client address (`registerClient`), and
 * pruned after 7 days unless a grant names them (`oauth:prune`). Never reads a
 * cookie (`session.ts` skips it). See server/utils/oauth-clients.ts.
 */
export default defineEventHandler(async (event) => {
  openOAuthEndpoint(event)
  let body: unknown
  try {
    body = await readBody(event)
  }
  catch {
    return oauthError(event, 400, 'invalid_client_metadata', 'The body must be a JSON object.')
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return oauthError(event, 400, 'invalid_client_metadata', 'The body must be a JSON object.')
  }
  try {
    const registered = await registerClient(
      body as Record<string, unknown>,
      throttleAddress(clientIp(event)),
      retryInMs => throwThrottled(event, retryInMs, 'Too many registrations from this address. Try again later.'),
    )
    setResponseStatus(event, 201)
    return registered
  }
  catch (error) {
    const data = (error as { data?: { error?: string, error_description?: string } }).data
    if ((error as { statusCode?: number }).statusCode === 400 && data?.error) {
      return oauthError(event, 400, data.error, data.error_description)
    }
    if ((error as { statusCode?: number }).statusCode) throw error
    console.error('[oauth] registration failed:', (error as Error)?.message ?? error)
    throw appDbUnavailable(error)
  }
})
