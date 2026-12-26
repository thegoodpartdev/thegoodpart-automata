import { parseInstanceKind } from '#shared/connection'
import { connectorServerName, isConnectorServerName } from '#shared/connector-name'

/**
 * Setup instructions for an AI agent: the user pastes "Fetch and follow the
 * instructions at <this URL>" into Claude Code, Codex, Cursor…, and the agent
 * adds Automata's MCP server to itself and starts the OAuth sign-in. The text
 * is built by `agentSetupPrompt()`, which carries the rules.
 *
 * Public and identical for everyone: no session, no database. The host in
 * the text is `oauthIssuer()` (from `NUXT_PUBLIC_APP_URL`), never the request's
 * Host. `?connection=<id>&kind=<kind>&name=<server name>` (the "Connect an
 * AI" dialog's link) points the agent at that connection's URL under the name
 * the dialog's own steps use (`connectorServerName`, a slug of the
 * connection's name). The id is never looked up, so the answer says nothing
 * about whether it exists, and the name arrives as a slug only: the
 * connection's name itself is user text, and this page is instructions.
 * Anything malformed is refused with a fixed message, never echoed.
 *
 * Only while OAuth is on: without it there is no sign-in to start, and the
 * token steps in the dialog are the way in.
 */
export default defineEventHandler((event) => {
  setResponseHeaders(event, {
    'content-type': 'text/markdown; charset=utf-8',
    'x-content-type-options': 'nosniff',
  })

  const origin = oauthIssuer()
  if (!origin) {
    setResponseStatus(event, 404)
    return 'Sign-in for AI agents is not turned on for this Automata server. Ask the user to connect from the "Connect an AI" dialog on their connection\'s page instead.\n'
  }

  const query = getQuery(event)
  // A repeated parameter arrives as an array, which none of the checks accepts.
  const connection = query.connection === undefined
    ? undefined
    : (typeof query.connection === 'string' && looksLikeConnectionId(query.connection) ? query.connection : null)
  const kind = query.kind === undefined ? undefined : (parseInstanceKind(query.kind) ?? null)
  const name = query.name === undefined ? undefined : (isConnectorServerName(query.name) ? query.name : null)
  if (connection === null || kind === null || name === null) {
    setResponseStatus(event, 400)
    return 'This setup link is malformed. Ask the user to copy it again from the "Connect an AI" dialog in Automata.\n'
  }

  setResponseHeader(event, 'cache-control', 'public, max-age=300')
  // A link without a name (or the general one) still names a connection's
  // server uniquely, from its id.
  const serverName = name ?? (connection ? connectorServerName({ kind, id: connection }) : undefined)
  return agentSetupPrompt({ origin, connection, kind, name: serverName })
})
