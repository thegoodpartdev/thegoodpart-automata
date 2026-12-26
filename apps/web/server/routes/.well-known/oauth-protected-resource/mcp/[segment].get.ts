import { looksLikeConnectionId } from '~~/server/utils/oauth-rules'

// RFC 9728 metadata for `/mcp/<connection id>`, the URL the UI hands out. The id
// is echoed, never looked up, so the answer says nothing about whether the
// connection exists; anything not shaped like an id (a token pasted into the
// path included) is 404 and never echoed. Static and named-param routes win over
// the MCP toolkit's `/**` stub here; a catch-all would not.
export default defineEventHandler((event) => {
  const segment = getRouterParam(event, 'segment')
  return serveOAuthMetadata(event, issuer =>
    looksLikeConnectionId(segment) ? protectedResourceMetadata(issuer, segment) : undefined)
})
