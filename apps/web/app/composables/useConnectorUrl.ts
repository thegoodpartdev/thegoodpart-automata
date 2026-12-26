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
   */
  function connectorUrl(token: string) {
    return `${origin.value}/mcp/${token}`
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

  /**
   * The page an AI agent fetches to connect itself to this connection
   * (`server/routes/agent-setup/prompt.md.get.ts`). Carries the connection, its
   * kind and its server name (`connectorServerName`), never a credential: the
   * agent signs in with OAuth.
   */
  function agentSetupUrl(instanceId: string, kind: InstanceKind, name: string) {
    const query = new URLSearchParams({ connection: instanceId, kind, name })
    return `${origin.value}/agent-setup/prompt.md?${query}`
  }

  return { origin, connectorUrl, bearerUrl, agentSetupUrl }
}
