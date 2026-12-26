<script setup lang="ts">
import { assertNever } from '#shared/connection'
import { connectorDisplayName, connectorServerName } from '#shared/connector-name'

const props = defineProps<{
  kind: InstanceKind
  /** The connection the token is bound to; its id makes this connector's URL unique. */
  instanceId: string
  /** The connection's own name: names the server in the user's AI (`connectorServerName`). */
  connectionLabel?: string
  /** Which assistant's steps to show (picked in HowToConnectDialog). */
  agent: ConnectAgent
  /**
   * The plaintext token, known only in the moment it is minted or generated.
   * Everywhere else it is null, and each field carrying it (TokenSnippet)
   * holds the Generate token button instead.
   */
  token?: string | null
  /** Why this viewer may not generate a token here; unset when they may (see TokenSnippet). */
  generateBlock?: string
  generating?: boolean
}>()

const emit = defineEmits<{ generate: [] }>()

const known = computed(() => Boolean(props.token))

provide(TOKEN_FIELD, {
  known,
  generateBlock: computed(() => props.generateBlock),
  generating: computed(() => props.generating === true),
  generate: () => emit('generate'),
})

// The sign-in steps for Claude.ai, ChatGPT and grok.com are restated in
// server/utils/agent-setup-prompt.ts, which a chat app relays to the user:
// change both.

/** Assistants that connect from their own servers, so a local app URL is out of their reach. */
const CONNECTS_REMOTELY: ReadonlySet<ConnectAgent> = new Set(['claude', 'chatgpt', 'grokCom', 'grok', 'muse', 'dots'])

const { origin, connectorUrl, bearerUrl: bearerUrlFor } = useConnectorUrl()

/**
 * Whether clients can sign in instead of using a token (#413). When they can,
 * the assistants verified against our OAuth flow — Claude.ai, ChatGPT, Claude
 * Code, Cursor, Codex, Grok — lead with signing in, and their token steps sit closed under
 * "Not working? …". Grok Bot, Meta Muse and Grok CLI stay token-only until
 * someone has seen them sign in.
 *
 * Signing in ends on our consent page, which collects this connection's row
 * when it has no secret yet (what "Connect an AI" makes while OAuth is
 * on), or makes new access.
 */
const oauth = useOAuthSignIn()
const bearerUrl = computed(() => bearerUrlFor(props.instanceId))

// Every value carrying the token reaches the screen only through TokenSnippet,
// which shows it once the plaintext is known; until then it is never rendered.
const tokenValue = computed(() => props.token ?? '')
const url = computed(() => connectorUrl(tokenValue.value))
const authHeader = computed(() => `Authorization: Bearer ${tokenValue.value}`)
/**
 * What Claude.ai's Request headers field takes: it sends the value exactly as
 * typed, adding no scheme, so the value carries `Bearer ` itself.
 */
const headerValue = computed(() => `Bearer ${tokenValue.value}`)
/**
 * The server's name in the user's AI, from the connection's own name
 * (`#shared/connector-name`): an organization holds several connections, often
 * of one kind, and each needs its own entry. The agent setup page uses the
 * same rule, so following both leaves one server.
 */
const serverName = computed(() => connectorServerName({ label: props.connectionLabel, kind: props.kind, id: props.instanceId }))

// Header, not the token URL: the URL
// ends up in client config, history and logs.
const cliCommand = computed(() =>
  `claude mcp add --transport http ${serverName.value} ${bearerUrl.value} --header "Authorization: Bearer ${tokenValue.value}"`)

/** Claude Code with OAuth: no header, it signs in from `/mcp` instead. */
const cliOAuthCommand = computed(() => `claude mcp add --transport http ${serverName.value} ${bearerUrl.value}`)

/** Grok CLI's command takes the same shape as Claude Code's (docs.grok.com/build/features/mcp-servers). */
const grokCommand = computed(() =>
  `grok mcp add --transport http ${serverName.value} ${bearerUrl.value} --header "Authorization: Bearer ${tokenValue.value}"`)

/** Cursor's (now Grok Build's) mcp.json entry. Header, not the token URL, for the same reason. */
const cursorJson = computed(() => JSON.stringify({
  mcpServers: {
    [serverName.value]: { url: bearerUrl.value, headers: { Authorization: `Bearer ${tokenValue.value}` } },
  },
}, null, 2))

/** Cursor's mcp.json entry for signing in: the URL alone; Cursor asks to log in on its own. */
const cursorOAuthJson = computed(() => JSON.stringify({
  mcpServers: { [serverName.value]: { url: bearerUrl.value } },
}, null, 2))

// grok.com's Name field suggests a slug (placeholder `my-mcp-server`), so the
// connector there is named serverName rather than kindCopy's display name.

/**
 * Codex (`codex mcp add`, codex-cli 0.179). The CLI, the Codex app and the IDE
 * extension share ~/.codex/config.toml, so one add covers all three. It has
 * no header flag (only `--bearer-token-env-var`, which needs the variable set
 * wherever Codex starts), so the token form is the config entry itself.
 */
const codexOAuthCommand = computed(() => `codex mcp add ${serverName.value} --url ${bearerUrl.value}`)
const codexToml = computed(() => [
  `[mcp_servers.${serverName.value}]`,
  `url = "${bearerUrl.value}"`,
  `http_headers = { Authorization = "Bearer ${tokenValue.value}" }`,
].join('\n'))

/**
 * What the connector is called in chat apps' lists ("Automata – <connection's
 * name>", or by kind when it has none), and the read-only first prompt that
 * proves it works — each kind's status tool.
 */
const kindCopy = computed(() => {
  const copy = (fallback: string, task: string) => {
    const name = connectorDisplayName(props.connectionLabel) ?? fallback
    return { name, tryPrompt: `Use ${name} to ${task}.` }
  }
  switch (props.kind) {
    case 'whatsapp':
      return copy('Automata WhatsApp', 'check the WhatsApp connection status')
    case 'telegram':
      return copy('Automata Telegram', 'check the Telegram connection status')
    case 'postgres':
      return copy('Automata Postgres', 'list the tables you can see')
    case 'imap':
      return copy('Automata Mail', 'check the mailbox status')
    default:
      return assertNever(props.kind, 'connection kind')
  }
})

/**
 * What Grok Bot and Meta Muse are told in chat. Carries the endpoint, never the
 * token: the key goes into their secure credentials prompt, not the transcript.
 */
const grokMessage = computed(() => [
  'Add a custom MCP server and connect to it.',
  `Name: ${kindCopy.value.name}`,
  `URL: ${bearerUrl.value}`,
  'Auth: API key sent in the Authorization header as Bearer',
].join('\n'))

const museMessage = computed(() => [
  'Create a Custom Connector for a new remote MCP server, then connect to it:',
  `Name: ${kindCopy.value.name}`,
  'Transport: remote streamable HTTP',
  `URL: ${bearerUrl.value}`,
  'Auth: API key sent as Authorization: Bearer',
].join('\n'))

/**
 * Claude.ai, ChatGPT (and its dots), Grok, Grok Bot and Muse connect from their own servers, so an
 * app URL on this machine or a private network is unreachable for them. Worth
 * saying, since the failure there is a vague "couldn't connect".
 */
const localOrigin = computed(() => {
  try {
    const host = new URL(origin.value).hostname
    return host === 'localhost' || host.endsWith('.localhost') || host === '[::1]'
      || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)
  }
  catch {
    return false
  }
})
</script>

<template>
  <div class="min-w-0 space-y-4">
    <p
      v-if="localOrigin && CONNECTS_REMOTELY.has(agent)"
      class="rounded-md border bg-muted/40 p-3 text-xs text-muted-foreground"
    >
      {{ agent === 'claude' ? 'Claude.ai' : CONNECT_AGENT_LABELS[agent] }} connects from its own
      servers, so it cannot reach <code class="font-mono">{{ origin }}</code>. Use a public
      HTTPS address for this app{{ agent === 'claude' ? ', or Claude Code, which runs on your machine' : '' }}.
    </p>

    <div v-if="agent === 'claude'" class="min-w-0 space-y-4">
      <div v-if="oauth" class="space-y-2">
        <ol class="list-decimal space-y-3 pl-5 text-sm marker:text-muted-foreground">
          <li>In Claude.ai or Claude Desktop, click your profile at the bottom left and choose <strong class="font-semibold">Settings</strong>.</li>
          <li>Open <strong class="font-semibold">Plugins</strong> and click <strong class="font-semibold">Find and add more plugins</strong>.</li>
          <li>Click <strong class="font-semibold">Add → Add custom connector</strong>.</li>
          <li>
            <p class="mb-2">
              Paste this as the <strong class="font-semibold">Server URL</strong>:
            </p>
            <CopyableSnippet :value="bearerUrl" aria-label="Copy connector URL" />
          </li>
          <li>On the next step, name it <strong class="font-semibold">{{ kindCopy.name }}</strong>.</li>
          <li>When Claude connects, a page on this app opens. Sign in if asked and click <strong class="font-semibold">Allow access</strong>.</li>
        </ol>
        <p class="text-xs text-muted-foreground">
          In a Team or Enterprise organization, everyone who adds the connector signs in
          with their own account.
        </p>
      </div>
      <TokenFallback :collapsed="oauth" :open="known">
        <TokenOnceNotice v-if="known" />
        <ol class="list-decimal space-y-3 pl-5 text-sm marker:text-muted-foreground">
          <li>In Claude.ai or Claude Desktop, click your profile at the bottom left and choose <strong class="font-semibold">Settings</strong>.</li>
          <li>Open <strong class="font-semibold">Plugins</strong> and click <strong class="font-semibold">Find and add more plugins</strong>.</li>
          <li>Click <strong class="font-semibold">Add → Add custom connector</strong>.</li>
          <li>
            <p class="mb-2">
              Paste this as the <strong class="font-semibold">Server URL</strong>. The token is
              part of it, so treat the whole URL like a password:
            </p>
            <TokenSnippet :value="url" aria-label="Copy connector URL with token" />
          </li>
          <li>On the next step, name it <strong class="font-semibold">{{ kindCopy.name }}</strong>.</li>
          <li>Turn the connector on from the tools menu in a chat.</li>
        </ol>
        <p class="text-xs text-muted-foreground">
          In a Team or Enterprise organization, an Owner adds the connector and every member
          uses this one token, so they all act as its holder.
        </p>
        <div class="min-w-0 space-y-2 rounded-md border bg-muted/40 p-3">
          <p class="text-sm">
            <strong class="font-semibold">Claude offers Request headers?</strong> Then keep the
            token out of the URL: paste this plain URL in step 4 instead,
          </p>
          <CopyableSnippet :value="bearerUrl" aria-label="Copy connector URL" />
          <p class="text-sm">
            set authentication to <strong class="font-semibold">No sign-in</strong>, and add one
            header named <code class="font-mono">Authorization</code> with this value:
          </p>
          <TokenSnippet :value="headerValue" aria-label="Copy header value" />
        </div>
      </TokenFallback>
    </div>

    <div v-else-if="agent === 'grokCom'" class="min-w-0 space-y-3">
      <ol v-if="oauth" class="list-decimal space-y-3 pl-5 text-sm marker:text-muted-foreground">
        <li>On grok.com, click your profile and choose <strong class="font-semibold">Connect Apps</strong>.</li>
        <li>Scroll to the bottom of the app list and click <strong class="font-semibold">Add a custom connector</strong>.</li>
        <li>
          <p class="mb-2">
            Name it <strong class="font-semibold">{{ serverName }}</strong> and paste this as the
            <strong class="font-semibold">Server URL</strong>. Leave <strong class="font-semibold">Headers</strong> empty.
          </p>
          <CopyableSnippet :value="bearerUrl" aria-label="Copy connector URL" />
        </li>
        <li>Click <strong class="font-semibold">Add MCP</strong>. A page on this app opens. Sign in if asked and click <strong class="font-semibold">Allow access</strong>.</li>
      </ol>
      <TokenFallback :collapsed="oauth" :open="known">
        <TokenOnceNotice v-if="known" />
        <ol class="list-decimal space-y-3 pl-5 text-sm marker:text-muted-foreground">
          <li>On grok.com, click your profile and choose <strong class="font-semibold">Connect Apps</strong>.</li>
          <li>Scroll to the bottom of the app list and click <strong class="font-semibold">Add a custom connector</strong>.</li>
          <li>
            <p class="mb-2">
              Name it <strong class="font-semibold">{{ serverName }}</strong> and paste this as the
              <strong class="font-semibold">Server URL</strong>:
            </p>
            <CopyableSnippet :value="bearerUrl" aria-label="Copy connector URL" />
          </li>
          <li>
            <p class="mb-2">
              Under <strong class="font-semibold">Headers</strong>, enter
              <code class="font-mono">Authorization</code> as the key and this as the value:
            </p>
            <TokenSnippet :value="headerValue" aria-label="Copy header value" />
          </li>
          <li>Click <strong class="font-semibold">Add MCP</strong>.</li>
        </ol>
      </TokenFallback>
    </div>

    <div v-else-if="agent === 'grok'" class="min-w-0 space-y-3">
      <TokenOnceNotice v-if="known" />
      <ol class="list-decimal space-y-3 pl-5 text-sm marker:text-muted-foreground">
        <li>
          <p class="mb-2">
            Grok Bot has no settings page for this — you ask it in a chat. Send this message:
          </p>
          <CopyableSnippet :value="grokMessage" wrap aria-label="Copy message for Grok Bot" />
        </li>
        <li>
          <p class="mb-2">
            When it asks for the key, paste the token into its secure prompt —
            never into the chat itself:
          </p>
          <TokenSnippet :value="tokenValue" aria-label="Copy token" />
        </li>
        <li>Wait for <strong class="font-semibold">Secrets Saved</strong>. Grok Bot then says it is connected and lists the tools it found.</li>
      </ol>
    </div>

    <div v-else-if="agent === 'muse'" class="min-w-0 space-y-3">
      <TokenOnceNotice v-if="known" />
      <ol class="list-decimal space-y-3 pl-5 text-sm marker:text-muted-foreground">
        <li>
          <p class="mb-2">
            Muse has no “add server” button — you ask it in a chat. Send this message:
          </p>
          <CopyableSnippet :value="museMessage" wrap aria-label="Copy message for Meta Muse" />
        </li>
        <li>
          <p class="mb-2">
            When it asks for the key, paste the token into its secure credentials
            prompt — never into the chat itself:
          </p>
          <TokenSnippet :value="tokenValue" aria-label="Copy token" />
          <p class="mt-2 text-xs text-muted-foreground">
            If Muse offers only OAuth, ask it to use an API key sent as a bearer token instead.
          </p>
        </li>
        <li>Muse tests the connector and lists its tools. Review or remove it later under <strong class="font-semibold">Settings → Connectors</strong>.</li>
      </ol>
      <p class="text-xs text-muted-foreground">
        Meta is still rolling out custom connectors. If Muse says it cannot create one, try again later.
      </p>
    </div>

    <!-- ChatGPT and Dots: one set of steps, since Dots use ChatGPT's plugins. -->
    <div v-else-if="agent === 'chatgpt' || agent === 'dots'" class="min-w-0 space-y-3">
      <p v-if="agent === 'dots'" class="text-sm">
        Dots use the plugins you add to ChatGPT, so you add it there once:
      </p>
      <ol v-if="oauth" class="list-decimal space-y-3 pl-5 text-sm marker:text-muted-foreground">
        <li>On chatgpt.com (not the mobile app), click your profile at the bottom left and choose <strong class="font-semibold">Settings</strong>.</li>
        <li>Open <strong class="font-semibold">Plugins</strong> and click <strong class="font-semibold">Browse Directory</strong>.</li>
        <li>
          Click <strong class="font-semibold">Add → Add Custom MCP Server</strong>.
        </li>
        <li>
          <p class="mb-2">
            Name it <strong class="font-semibold">{{ kindCopy.name }}</strong> and paste this as the server URL:
          </p>
          <CopyableSnippet :value="bearerUrl" aria-label="Copy connector URL" />
        </li>
        <li>Set authentication to <strong class="font-semibold">OAuth</strong>.</li>
        <li>Tick <strong class="font-semibold">I understand and want to continue</strong>, then <strong class="font-semibold">Create as a plugin</strong>.</li>
        <li>A page on this app opens. Sign in if asked and click <strong class="font-semibold">Allow access</strong>.</li>
        <li>In a new chat, type <code class="font-mono">@</code> and pick the plugin.</li>
      </ol>
      <TokenFallback :collapsed="oauth" :open="known">
        <TokenOnceNotice v-if="known" />
        <ol class="list-decimal space-y-3 pl-5 text-sm marker:text-muted-foreground">
          <li>On chatgpt.com (not the mobile app), click your profile at the bottom left and choose <strong class="font-semibold">Settings</strong>.</li>
          <li>Open <strong class="font-semibold">Plugins</strong> and click <strong class="font-semibold">Browse Directory</strong>.</li>
          <li>
            Click <strong class="font-semibold">Add → Add Custom MCP Server</strong>.
          </li>
          <li>
            <p class="mb-2">
              Name it <strong class="font-semibold">{{ kindCopy.name }}</strong> and paste this as the server URL:
            </p>
            <TokenSnippet :value="url" aria-label="Copy connector URL" />
          </li>
          <li>
            Set authentication to <strong class="font-semibold">No authentication</strong> —
            the token is already in the URL.
          </li>
          <li>Tick <strong class="font-semibold">I understand and want to continue</strong>, then <strong class="font-semibold">Create as a plugin</strong>.</li>
          <li>In a new chat, type <code class="font-mono">@</code> and pick the plugin.</li>
        </ol>
      </TokenFallback>
      <p class="text-xs text-muted-foreground">
        {{ agent === 'dots' ? 'The plugin works in ordinary ChatGPT chats too. ' : '' }}In a
        Business, Enterprise or Edu workspace an admin may have to allow custom MCP servers first.
      </p>
    </div>

    <div v-else-if="agent === 'claudeCode'" class="min-w-0 space-y-3">
      <ol v-if="oauth" class="list-decimal space-y-3 pl-5 text-sm marker:text-muted-foreground">
        <li>
          <p class="mb-2">
            In your project's folder, run this in a terminal. Add
            <code class="font-mono">--scope user</code> to make it available in every project instead.
          </p>
          <CopyableSnippet :value="cliOAuthCommand" wrap aria-label="Copy command" />
        </li>
        <li>Start Claude Code there and type <code class="font-mono">/mcp</code>.</li>
        <li>Pick <strong class="font-semibold">{{ serverName }}</strong> and choose <strong class="font-semibold">Authenticate</strong>.</li>
        <li>Your browser opens a page on this app. Sign in if asked and click <strong class="font-semibold">Allow access</strong>.</li>
      </ol>
      <TokenFallback :collapsed="oauth" :open="known">
        <TokenOnceNotice v-if="known" />
        <ol class="list-decimal space-y-3 pl-5 text-sm marker:text-muted-foreground">
          <li>
            <p class="mb-2">
              In your project's folder, run this in a terminal. Add
              <code class="font-mono">--scope user</code> to make it available in every project instead.
            </p>
            <TokenSnippet :value="cliCommand" wrap aria-label="Copy token command" />
          </li>
          <li>Check it registered: run <code class="font-mono">claude mcp list</code> and look for <strong class="font-semibold">{{ serverName }}</strong>.</li>
          <li>Start Claude Code there. The tools are ready to use.</li>
        </ol>
      </TokenFallback>
    </div>

    <div v-else-if="agent === 'cursor'" class="min-w-0 space-y-3">
      <ol v-if="oauth" class="list-decimal space-y-3 pl-5 text-sm marker:text-muted-foreground">
        <li>
          <p class="mb-2">
            Add this to <code class="font-mono">~/.cursor/mcp.json</code>, or to
            <code class="font-mono">.cursor/mcp.json</code> in one project. Merge it into
            <code class="font-mono">mcpServers</code> if the file already has servers.
          </p>
          <CopyableSnippet :value="cursorOAuthJson" wrap aria-label="Copy sign-in configuration" />
        </li>
        <li>Open <strong class="font-semibold">Settings → MCP</strong> and click <strong class="font-semibold">Connect</strong> next to it.</li>
        <li>A page on this app opens. Sign in if asked and click <strong class="font-semibold">Allow access</strong>.</li>
      </ol>
      <TokenFallback :collapsed="oauth" :open="known">
        <TokenOnceNotice v-if="known" />
        <ol class="list-decimal space-y-3 pl-5 text-sm marker:text-muted-foreground">
          <li>
            <p class="mb-2">
              Add this to <code class="font-mono">~/.cursor/mcp.json</code>, or to
              <code class="font-mono">.cursor/mcp.json</code> in one project. Merge it into
              <code class="font-mono">mcpServers</code> if the file already has servers.
            </p>
            <TokenSnippet :value="cursorJson" wrap aria-label="Copy configuration" />
          </li>
          <li>Open <strong class="font-semibold">Settings → MCP</strong> and check it is listed and turned on.</li>
        </ol>
      </TokenFallback>
    </div>

    <div v-else-if="agent === 'codex'" class="min-w-0 space-y-3">
      <ol v-if="oauth" class="list-decimal space-y-3 pl-5 text-sm marker:text-muted-foreground">
        <li>
          <p class="mb-2">
            Run this in a terminal:
          </p>
          <CopyableSnippet :value="codexOAuthCommand" wrap aria-label="Copy command" />
        </li>
        <li>
          Your browser opens a page on this app. Sign in if asked and click
          <strong class="font-semibold">Allow access</strong>. If no page opens, run
          <code class="font-mono">codex mcp login {{ serverName }}</code>.
        </li>
        <li>Start Codex and type <code class="font-mono">/mcp</code> to check <strong class="font-semibold">{{ serverName }}</strong> is listed.</li>
      </ol>
      <TokenFallback :collapsed="oauth" :open="known">
        <TokenOnceNotice v-if="known" />
        <ol class="list-decimal space-y-3 pl-5 text-sm marker:text-muted-foreground">
          <li>
            <p class="mb-2">
              Add this to <code class="font-mono">~/.codex/config.toml</code> (create the file if
              it doesn't exist):
            </p>
            <TokenSnippet :value="codexToml" wrap aria-label="Copy configuration" />
          </li>
          <li>Restart Codex, then type <code class="font-mono">/mcp</code> to check <strong class="font-semibold">{{ serverName }}</strong> is listed.</li>
        </ol>
      </TokenFallback>
      <p class="text-xs text-muted-foreground">
        The Codex app, the CLI and the IDE extension share this setting, so adding it once
        covers all three.
      </p>
    </div>

    <div v-else-if="agent === 'grokCli'" class="min-w-0 space-y-3">
      <TokenOnceNotice v-if="known" />
      <ol class="list-decimal space-y-3 pl-5 text-sm marker:text-muted-foreground">
        <li>
          <p class="mb-2">
            Run this in a terminal. Add <code class="font-mono">--scope project</code> to save
            it in this project's <code class="font-mono">.grok/config.toml</code> instead.
          </p>
          <TokenSnippet :value="grokCommand" wrap aria-label="Copy Grok CLI command" />
        </li>
        <li>Check it with <code class="font-mono">grok mcp doctor {{ serverName }}</code>.</li>
      </ol>
    </div>

    <div v-else-if="agent === 'other'" class="min-w-0 space-y-4">
      <div v-if="oauth" class="min-w-0 space-y-2">
        <h3 class="text-sm font-semibold">
          Clients that sign in with OAuth (recommended)
        </h3>
        <p class="text-sm">
          Add this endpoint with OAuth as the authentication. The client discovers the
          sign-in by itself and opens a page on this app to approve it.
        </p>
        <CopyableSnippet :value="bearerUrl" aria-label="Copy endpoint URL" />
      </div>
      <TokenFallback :collapsed="oauth" :open="known">
        <TokenOnceNotice v-if="known" />
        <div class="min-w-0 space-y-2">
          <h3 class="text-sm font-semibold">
            Clients that can set request headers{{ oauth ? '' : ' (recommended)' }}
          </h3>
          <p class="text-sm">
            The token travels in the header, so it stays out of the URL, the client's settings
            and its logs. Point the client at this connection's endpoint.
          </p>
          <Label>Endpoint</Label>
          <CopyableSnippet :value="bearerUrl" aria-label="Copy endpoint URL" />
          <Label>Header</Label>
          <TokenSnippet :value="authHeader" aria-label="Copy authorization header" />
          <Label>Token on its own</Label>
          <TokenSnippet :value="tokenValue" aria-label="Copy token" />
        </div>
        <div class="min-w-0 space-y-2">
          <h3 class="text-sm font-semibold">
            Clients that take only a URL
          </h3>
          <p class="text-sm">
            The token is part of this URL, so treat the whole URL as a password.
          </p>
          <TokenSnippet :value="url" aria-label="Copy connector URL" />
        </div>
      </TokenFallback>
      <div class="min-w-0 space-y-2">
        <h3 class="text-sm font-semibold">
          Testing by hand
        </h3>
        <p class="text-sm">
          Run the MCP Inspector and point it at this connection:
        </p>
        <CopyableSnippet value="pnpm dlx @modelcontextprotocol/inspector" aria-label="Copy inspector command" />
      </div>
    </div>

    <div class="min-w-0 space-y-2">
      <p class="text-sm text-muted-foreground">
        Then try a read-only first prompt:
      </p>
      <CopyableSnippet :value="kindCopy.tryPrompt" wrap aria-label="Copy first prompt" />
    </div>
  </div>
</template>
