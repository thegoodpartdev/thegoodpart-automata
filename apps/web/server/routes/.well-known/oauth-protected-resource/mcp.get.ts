// RFC 9728 metadata for the bare `/mcp` URL (legacy connectors).
export default defineEventHandler(event => serveOAuthMetadata(event, issuer => protectedResourceMetadata(issuer)))
