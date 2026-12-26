import { z } from 'zod'

const body = z.object({
  label: z.string().max(100).optional(),
  expiry: expirySchema,
  /** The member to issue it to. Defaults to the actor. */
  assignedTo: z.string().min(1).optional(),
}).and(scopeSchema).and(disclaimerSchema)

/**
 * Mint a connector token for this connection.
 *
 * Manager-only — an admin, or the member who created the connection: what a
 * token may reach is the manager's decision, and any other member who could
 * mint one could grant themselves any scope the connection has. Their recourse
 * for a compromised token is to rotate its secret, which changes nothing about
 * what it reaches.
 *
 * A manager may issue a token **to** a colleague, and that member must already reach
 * this connection — be an admin, or hold an assignment on it. A token minted for
 * someone who does not is born dead: it would render as "Active" and answer 401
 * on every call, with nothing in the Nitro log. Refusing with a 422 that says to
 * assign the connection first is the difference between a clear error and an
 * afternoon of debugging.
 *
 * The assignment is deliberately **not** created as a side effect of minting.
 * That would quietly make "give them a token" mean "give them the dashboard".
 *
 * The plaintext is in this response and nowhere else — only its SHA-256 hash is
 * stored. The UI must show it once and say so.
 *
 * While OAuth is on (`oauthIssuer()`), no secret is minted: `token` is null and
 * the row waits like an approved request nobody has collected. The holder's AI
 * signs in and the consent page collects this row (its default for a row with
 * no secret), so signing in does not leave a second, unused row beside it; an
 * assistant that cannot sign in gets a secret by rotating ("Generate token").
 */
export default defineEventHandler(async (event) => {
  const { instance, actor } = await requireManagedInstance(event, getRouterParam(event, 'id'))
  const parsed = await parseBody(event, body)

  const assignedTo = parsed.assignedTo ?? actor.user.id

  if (assignedTo !== actor.user.id) {
    const member = await requireOrgMember(actor.org.id, assignedTo)
    if (!await memberReaches(member, actor.org.id, instance)) {
      throw createError({
        statusCode: 422,
        statusMessage: `${member.email} cannot reach this connection, so a token issued to them `
          + 'would not work. Assign the connection to them first.',
      })
    }
  }

  // The plan's token limit and the insert in one transaction, under the
  // organization row lock `assertCanAdd` takes, so two racing mints at the limit
  // cannot both land.
  const sql = await appDb()
  const { token, record } = await sql.begin(async (tx) => {
    await assertCanAdd(tx, actor.org.id, 'token')
    const minted = await createToken({
      instanceId: instance.id,
      assignedTo,
      createdBy: actor.user.id,
      label: parsed.label ?? '',
      preset: parsed.expiry,
      scope: scopeFromInput(parsed),
      sendDisclaimer: parsed.send_disclaimer,
      issueSecret: !oauthIssuer(),
    }, tx)
    await recordHostedEvent(tx, {
      type: 'token.created',
      org: actor.org.id,
      userId: assignedTo,
      payload: { id: minted.record.id, connection: instance.id, kind: instance.kind },
    })
    return minted
  })

  return { token, record }
})
