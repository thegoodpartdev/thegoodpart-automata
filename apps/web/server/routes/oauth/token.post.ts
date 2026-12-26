/**
 * The OAuth token endpoint (#413): `authorization_code` and `refresh_token`,
 * nothing else — Claude.ai tries `jwt-bearer` first and must hear
 * `unsupported_grant_type` to fall back. Public clients only: `client_id` from
 * the form or HTTP Basic, any secret or `client_assertion` ignored.
 *
 * Never reads a cookie (`session.ts` skips it). Errors are RFC 6749 §5.2
 * bodies; a database failure is 503, never `invalid_grant`, which would make
 * the client throw away a refresh token that still works.
 *
 * Not throttled, on purpose: codes and refresh tokens are 256-bit random and
 * single use, so a cap buys nothing against guessing — and hosted clients
 * (Claude.ai, ChatGPT) call from shared addresses, where a per-address cap on
 * failures (revoked grants refreshing) would lock out every one of their users.
 * See server/utils/oauth-grants.ts.
 */
export default defineEventHandler(async (event) => {
  const issuer = openOAuthEndpoint(event)
  const { form, repeated } = await readOAuthForm(event)
  if (repeated) return oauthError(event, 400, 'invalid_request', `Parameter ${repeated} is repeated or unreadable.`)

  const presented = presentedClientId(event, form)
  if (presented.conflict) return oauthError(event, presented.basic ? 401 : 400, 'invalid_client', 'The client id does not match.')
  const clientId = presented.clientId
  if (!clientId) return oauthError(event, 400, 'invalid_request', 'client_id is required.')

  try {
    switch (form.grant_type) {
      case 'authorization_code': {
        if (!form.code) return oauthError(event, 400, 'invalid_request', 'code is required.')
        const result = await exchangeCode(issuer, {
          code: form.code,
          clientId,
          redirectUri: form.redirect_uri,
          verifier: form.code_verifier,
          resource: form.resource,
        })
        if (!result.ok) return oauthError(event, 400, result.error, result.description)
        touchClient(clientId)
        event.waitUntil(notifyOAuthConnected(result.grant, result.instance, clientId))
        return result.pair
      }
      case 'refresh_token': {
        if (!form.refresh_token) return oauthError(event, 400, 'invalid_request', 'refresh_token is required.')
        const result = await refreshGrant(issuer, { refreshToken: form.refresh_token, clientId, resource: form.resource })
        if (!result.ok) return oauthError(event, 400, result.error, result.description)
        return result.pair
      }
      default:
        return oauthError(event, 400, 'unsupported_grant_type', 'Only authorization_code and refresh_token are supported.')
    }
  }
  catch (error) {
    // Logged with no request detail: the form holds codes and tokens.
    console.error(`[oauth] token request (${form.grant_type}) failed:`, (error as Error)?.message ?? error)
    return oauthError(event, 503, 'temporarily_unavailable', 'Try again shortly.')
  }
})
