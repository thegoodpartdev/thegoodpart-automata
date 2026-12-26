// RFC 8414 authorization-server metadata. 404 while OAuth is off.
export default defineEventHandler(event => serveOAuthMetadata(event, authorizationServerMetadata))
