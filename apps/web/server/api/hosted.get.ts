/**
 * Whether this deployment is the hosted offering, and whether MCP clients can
 * sign in with OAuth. Public, and read by the layout on every page, so it
 * touches no database: both answers are config.
 * The UI uses `hosted` for what belongs to the hosted service alone — its terms
 * and privacy policy — and to hide what the hosted service refuses
 * (bring-your-own servers); `oauth` decides whether connect instructions lead
 * with signing in. Presentation only: the server enforces every such rule
 * itself, and nothing may depend on the UI having hidden it.
 */
export default defineEventHandler(() => ({ hosted: hostedMode(), oauth: Boolean(oauthIssuer()) }))
