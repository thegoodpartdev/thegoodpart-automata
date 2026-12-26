/**
 * Where sign-in returns to after an app's OAuth request sent the user there:
 * the consent screen with its query, and nothing else. Starting with
 * `/oauth/authorize?` keeps it a path on this origin — a `redirect` naming any
 * other page, or another site (`//evil.example`), is ignored.
 */
export function oauthReturn(redirect: unknown): string | undefined {
  return typeof redirect === 'string' && redirect.startsWith('/oauth/authorize?') && !redirect.includes('\\')
    ? redirect
    : undefined
}
