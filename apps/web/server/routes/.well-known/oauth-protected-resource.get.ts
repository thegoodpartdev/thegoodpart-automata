// RFC 9728 metadata at the root, for a client that falls back there. The MCP
// toolkit registers a 404 stub on this path; a static route wins over it.
export default defineEventHandler(event => serveOAuthMetadata(event, issuer => protectedResourceMetadata(issuer)))
