import { z } from 'zod'

const body = z.object({
  params: z.record(z.string(), z.unknown()),
  action: z.enum(['grant', 'collect', 'request']),
  /** The connection, when the connector URL named none (bare `/mcp`). */
  instance: z.string().min(1).optional(),
  /** `collect`: which of the member's own tokens this client takes over. */
  tokenId: z.string().min(1).optional(),
  label: z.string().max(100).optional(),
  expiry: expirySchema,
}).and(scopeSchema).and(disclaimerSchema)

/**
 * The consent screen's answer (#413). Re-checks the whole authorization
 * request and the member's rights — nothing from `info` is trusted — then:
 *
 * - `grant` (managers): a code carrying the approved label, expiry and scope;
 *   the token row is created when the client exchanges it, under the plan's
 *   token limit.
 * - `collect` (anyone): a code naming one of the member's own live tokens,
 *   which becomes this client's grant at exchange.
 * - `request` (members who cannot mint): an ordinary token request, mailed to
 *   the approvers; the client is told `access_denied`, and connecting again
 *   once it is approved collects it.
 *
 * Cancelling needs no call: the page follows `info`'s `cancelUrl`.
 *
 * Answers `{ redirect }` — the client's redirect URI with `code` or `error`,
 * `state` and `iss` — which the page follows. Same-origin only.
 */
export default defineEventHandler(async (event) => {
  const issuer = oauthIssuer()
  if (!issuer) throw createError({ statusCode: 404, statusMessage: 'Not Found' })
  assertSameOrigin(event, issuer)
  const actor = await requireMembership(event)
  const parsed = await parseBody(event, body)

  const checked = await checkAuthorizeRequest(parsed.params, actor.user.id)
  if (!checked.ok) return { redirect: checked.redirect }
  const request = checked.request

  const instanceId = request.resource.instance ?? parsed.instance
  if (request.resource.instance && parsed.instance && parsed.instance !== request.resource.instance) {
    throw createError({ statusCode: 400, statusMessage: 'This sign-in is for a different connection.' })
  }
  const { instance } = await requireReadableInstance(event, instanceId)
  const manages = actorManages(actor, instance)
  const label = parsed.label?.trim() || request.client.name || 'Signed-in app'

  if (parsed.action === 'request') {
    if (manages) {
      throw createError({ statusCode: 409, statusMessage: 'You manage this connection, so you can approve access yourself.' })
    }
    try {
      await createTokenRequest(actor, instance, {
        label,
        preset: parsed.expiry,
        scope: scopeFromInput(parsed),
        sendDisclaimer: parsed.send_disclaimer,
      })
    }
    catch (error) {
      if ((error as { statusCode?: number }).statusCode === 409) {
        throw createError({
          statusCode: 409,
          statusMessage: 'You already asked for access to this connection. Once it is approved, connect again from the app.',
        })
      }
      throw error
    }
    const notified = await notifyTokenRequest(actor, instance, label)
    return { requested: true, notified, redirect: deniedRedirect(request, 'access requested; connect again once it is approved') }
  }

  const codeFor = {
    clientId: request.client.id,
    userId: actor.user.id,
    redirectUri: request.redirectUri,
    codeChallenge: request.codeChallenge,
    resource: request.resource.resource,
  }
  let code: string
  if (parsed.action === 'grant') {
    if (!manages) {
      throw createError({
        statusCode: 403,
        statusMessage: 'Only an organization admin or the member who created this connection can approve new access to it.',
      })
    }
    // A read of the limit now, so a full plan is said here rather than as an
    // opaque failure in the app; the exchange checks it again under the lock.
    const sql = await appDb()
    await assertCanAdd(sql, actor.org.id, 'token')
    code = await mintAuthorizationCode({
      ...codeFor,
      newGrant: {
        instance: instance.id,
        label,
        expiry: parsed.expiry,
        scope: scopeToInput(scopeFromInput(parsed)),
        sendDisclaimer: parsed.send_disclaimer,
      },
    })
  }
  else {
    const token = parsed.tokenId ? await ownLiveToken(actor, instance.id, parsed.tokenId) : undefined
    if (!token) throw createError({ statusCode: 404, statusMessage: 'That token is not one of your active tokens on this connection.' })
    code = await mintAuthorizationCode({ ...codeFor, tokenId: token.id })
  }
  touchClient(request.client.id)
  return { redirect: clientRedirect(request.redirectUri, request.issuer, request.state, { code }) }
})
