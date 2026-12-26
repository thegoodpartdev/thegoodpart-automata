// ChatGPT asks here before RFC 8414's path; same document. Not an OpenID
// provider: no ID tokens, no userinfo.
export default defineEventHandler(event => serveOAuthMetadata(event, authorizationServerMetadata))
