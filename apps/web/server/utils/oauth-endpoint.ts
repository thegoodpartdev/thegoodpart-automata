import type { H3Event } from 'h3'

/**
 * Plumbing shared by the OAuth machine endpoints (`/oauth/token`,
 * `/oauth/register`, `/oauth/revoke`): CORS, no caching, RFC 6749 §5.2 error
 * bodies, and the form body clients send.
 */

/** 404 while OAuth is off; else CORS + no-store, and the issuer. */
export function openOAuthEndpoint(event: H3Event): string {
  const issuer = oauthIssuer()
  if (!issuer) throw createError({ statusCode: 404, statusMessage: 'Not Found' })
  setOAuthCors(event)
  setResponseHeaders(event, { 'cache-control': 'no-store', 'pragma': 'no-cache' })
  return issuer
}

/** An RFC 6749 §5.2 error answer. */
export function oauthError(event: H3Event, status: number, error: string, description?: string) {
  setResponseStatus(event, status)
  return { error, ...(description && { error_description: description }) }
}

/**
 * The request body as single string values: form-encoded (what RFC 6749
 * specifies) or JSON (what some clients send). A repeated parameter is refused
 * (`undefined` + `repeated`), never resolved by picking one.
 */
export async function readOAuthForm(event: H3Event): Promise<{ form: Record<string, string>, repeated?: string }> {
  let raw: unknown
  try {
    raw = await readBody(event)
  }
  catch {
    return { form: {}, repeated: 'body' }
  }
  const form: Record<string, string> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { form }
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'string') form[key] = value
    else if (Array.isArray(value)) return { form, repeated: key }
  }
  return { form }
}

/**
 * The client id a request presents: the form's `client_id`, or HTTP Basic's
 * user part (secret ignored — every client is public). Both present and
 * different = refused.
 */
export function presentedClientId(event: H3Event, form: Record<string, string>): { clientId?: string, conflict?: boolean, basic?: boolean } {
  const header = getRequestHeader(event, 'authorization')
  let basic: string | undefined
  if (header?.toLowerCase().startsWith('basic ')) {
    try {
      const decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8')
      const user = decoded.split(':')[0]
      basic = user ? decodeURIComponent(user) : undefined
    }
    catch {
      return { conflict: true, basic: true }
    }
  }
  if (basic && form.client_id && basic !== form.client_id) return { conflict: true, basic: true }
  return { clientId: basic ?? form.client_id, basic: Boolean(basic) }
}
