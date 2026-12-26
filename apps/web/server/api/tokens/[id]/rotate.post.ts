/**
 * Issue a new secret for a token, keeping its scope.
 *
 * Only the member the token was issued to — not an admin, not the
 * connection's creator. The answer is a working secret, so rotating someone
 * else's token would hand its holder's credential to whoever pressed the
 * button (`rotateToken` refuses with 403). Managers revoke instead.
 *
 * The holder needs no approval — a leaked key must be replaceable the moment
 * it is noticed, and waiting on an admin is how a leak stays live over a
 * weekend. What a member still cannot do is change what the token reaches:
 * that is `PATCH`, and it is admin-only.
 *
 * The old secret stops working immediately, and the new plaintext is in this
 * response and nowhere else.
 */
export default defineEventHandler(async (event) => {
  const { token, actor } = await resolveTokenForActor(event, getRouterParam(event, 'id'))
  return await rotateToken(token, actor.user.id)
})
