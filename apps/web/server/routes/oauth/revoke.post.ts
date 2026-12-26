import { OAUTH_FAMILY_PREFIX } from '../../utils/oauth-rules'

/**
 * RFC 7009 token revocation (#413). A client signing out ends its grant: the
 * token's OAuth sessions are deleted and the token row revoked, as Revoke in
 * the token list does. Always 200 for a well-formed request, whether or not
 * anything was found. Never reads a cookie (`session.ts` skips it). See
 * `revokeByToken` in server/utils/oauth-grants.ts.
 */
export default defineEventHandler(async (event) => {
  openOAuthEndpoint(event)
  const { form, repeated } = await readOAuthForm(event)
  if (repeated) return oauthError(event, 400, 'invalid_request', `Parameter ${repeated} is repeated or unreadable.`)
  const presented = presentedClientId(event, form)
  if (presented.conflict) return oauthError(event, presented.basic ? 401 : 400, 'invalid_client', 'The client id does not match.')
  if (!form.token) return oauthError(event, 400, 'invalid_request', 'token is required.')
  // Only our own token shapes are looked up; anything else was never ours.
  if (form.token.startsWith(OAUTH_FAMILY_PREFIX)) {
    try {
      await revokeByToken(form.token, presented.clientId)
    }
    catch (error) {
      console.error('[oauth] revocation failed:', (error as Error)?.message ?? error)
      return oauthError(event, 503, 'temporarily_unavailable', 'Try again shortly.')
    }
  }
  return {}
})
