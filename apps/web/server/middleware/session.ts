/**
 * Attaches the session cookie's user to `event.context.user` for the UI.
 *
 * The MCP surface is excluded before anything else happens. This is load-bearing:
 * if cookies were parsed on /mcp, a browser that is signed in to this app and
 * also has an MCP client pointed at it could authenticate a tool call with a
 * cookie instead of a token. MCP auth lives entirely in server/mcp/index.ts.
 */
export default defineEventHandler(async (event) => {
  if (isMcpPath(event.path)) return

  // Webhooks authenticate with a shared secret, not a cookie.
  if (event.path.startsWith('/api/webhook/')) return

  // OAuth's machine endpoints and public documents: the client authenticates
  // with a code, refresh token or nothing, never a cookie. Only the consent page
  // (`/oauth/authorize`) and `/api/oauth/*` are session surfaces.
  if (isOAuthMachinePath(event.path)) return

  event.context.user = await getSessionUser(event)
})
