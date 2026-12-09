/**
 * What the tokens table is able to show. The plaintext is returned exactly once,
 * at mint time, and only its SHA-256 hash is stored — so every URL built for an
 * existing token is a shape, not a working address.
 */
export const MASKED_TOKEN = `wamcp_${'•'.repeat(12)}`

/**
 * The one place the connector URL is built. `NUXT_PUBLIC_APP_URL` is what every
 * token handed out points at; get it wrong in one component and only that
 * component's users are misdirected.
 */
export function useConnectorUrl() {
  const config = useRuntimeConfig()

  const origin = computed(
    () => config.public.appUrl || (import.meta.client ? window.location.origin : ''),
  )

  /**
   * The path form is what most people still need: ChatGPT's connectors cannot
   * attach an Authorization header, and Claude.ai's can only in organizations
   * with its Request headers beta, so the token has to ride in the URL. Legacy
   * fallback — `bearerUrl` is preferred where the client can send a header.
   *
   * Falls back to the mask when the token is unknown, which is every case but
   * the reveal dialog.
   */
  function connectorUrl(token?: string | null) {
    return `${origin.value}/mcp/${token || MASKED_TOKEN}`
  }

  /**
   * For clients that can set headers — the token travels in `Authorization`.
   * Carries the connection id because Claude refuses to add a second connector
   * with a URL it already has: with one shared `/mcp`, a second Automata
   * connection could not be added at all. The server refuses a token bound to
   * another connection than the one named. Bare `/mcp` still works for
   * connectors set up before this.
   */
  function bearerUrl(instanceId: string) {
    return `${origin.value}/mcp/${encodeURIComponent(instanceId)}`
  }

  return { origin, connectorUrl, bearerUrl }
}
