/**
 * CORS preflight for OAuth's public documents and its machine endpoints
 * (token, registration, revocation), which browser-based clients call
 * cross-origin. Answered only while OAuth is on; otherwise falls through to
 * whatever answered before. Grants nothing: none of these reads a cookie
 * (`session.ts` skips them). See server/utils/oauth.ts.
 */
export default defineEventHandler((event) => {
  if (event.method !== 'OPTIONS') return
  const [pathname = ''] = event.path.split('?')
  // `isOAuthMachinePath` covers the three endpoints and every `/.well-known/`
  // document; CORS answers only OAuth's own documents among the latter.
  const oauth = pathname.startsWith('/.well-known/')
    ? pathname.startsWith('/.well-known/oauth-') || pathname === '/.well-known/openid-configuration'
    : isOAuthMachinePath(pathname)
  if (!oauth) return
  if (!oauthIssuer()) return
  setOAuthCors(event)
  setResponseStatus(event, 204)
  return ''
})
