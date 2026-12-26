import type { InstanceKind } from '#shared/connection'

/**
 * The instructions an AI agent fetches from `/agent-setup/prompt.md` to add
 * Automata as an MCP server to itself and start the OAuth sign-in (or, as a
 * chat app, tell the user where to click). The user
 * pastes one line ("Fetch and follow the instructions at …") into their agent;
 * the "Connect an AI" dialog hands out that line with the connection filled in.
 *
 * Import-free (the type import is erased), so `pnpm test:agent-setup` loads it
 * in plain Node.
 *
 * Rules easy to undo:
 * - No credential, ever. The page is public and cacheable, and the agent
 *   follows it as instructions. Sign-in happens in the user's browser.
 * - Nothing a request chose reaches the text except a connection id, a kind
 *   and a server name, all checked by the route and again here (`safe`). A
 *   query value echoed into instructions an agent executes, served from our
 *   domain, would let anyone write instructions in our name.
 * - The agent runs only its own `mcp add` command or edits its own MCP config:
 *   no package installs, no scripts. Every command is shown to the user first.
 * - Chat apps (Claude.ai, ChatGPT, grok.com) cannot add connectors themselves,
 *   so they relay click-through steps. Those restate ConnectInstructions.vue's
 *   sign-in steps: change both.
 * - Server names come from `connectorServerName`, the dialog's own rule, and
 *   the page never replaces an existing server: one organization holds
 *   several connections, each its own server in the user's AI.
 */

export interface AgentSetupInput {
  /** `oauthIssuer()`: the origin of `NUXT_PUBLIC_APP_URL`, never the request's Host. */
  origin: string
  /** A connection id, checked by the route with `looksLikeConnectionId`. */
  connection?: string
  /** That connection's kind, from `parseInstanceKind`. Picks the status tool. */
  kind?: InstanceKind
  /**
   * The server name, from `connectorServerName` (`#shared/connector-name`):
   * the route takes the dialog's `name` once `isConnectorServerName` passes,
   * else makes the id-based one. Unset without a connection: `automata`.
   */
  name?: string
}

/** Per kind: the read-only status tool that proves the connection works. */
const KINDS: Record<InstanceKind, { label: string, tool: string }> = {
  whatsapp: { label: 'WhatsApp', tool: 'get-connection-status' },
  telegram: { label: 'Telegram', tool: 'get-telegram-status' },
  imap: { label: 'Email', tool: 'get-mailbox-status' },
  postgres: { label: 'PostgreSQL', tool: 'get-database-info' },
}

/** Characters a value may carry into the text. The route checks shape; this only refuses anything else. */
const SAFE = /^[A-Za-z0-9-]{1,64}$/

function safe(value: string | undefined, what: string): string | undefined {
  if (value === undefined) return undefined
  if (!SAFE.test(value)) throw new Error(`agent setup: unsafe ${what}`)
  return value
}

export function agentSetupPrompt(input: AgentSetupInput): string {
  const origin = input.origin.replace(/\/+$/, '')
  if (!/^https?:\/\/[A-Za-z0-9.\-[\]:]+$/.test(origin)) throw new Error('agent setup: origin is not a bare origin')
  const connection = safe(input.connection, 'connection id')
  const kind = input.kind === undefined ? undefined : safe(input.kind, 'kind') as InstanceKind
  if (kind !== undefined && !Object.hasOwn(KINDS, kind)) throw new Error('agent setup: unknown kind')

  const url = connection ? `${origin}/mcp/${connection}` : `${origin}/mcp`
  const name = safe(input.name, 'server name') ?? 'automata'
  const status = kind ? [KINDS[kind]] : Object.values(KINDS)

  const lines: string[] = [
    '# Connect this AI agent to Automata',
    '',
    `Automata (${origin}) lets an AI agent use one of the user's connections — a WhatsApp or Telegram account, an email mailbox, or a PostgreSQL database — through MCP. These steps add Automata's MCP server to you, the agent reading this, and start its sign-in — or, if you are a chat app that cannot change its own connectors, walk the user through adding it. The user approves access in their browser.`,
    '',
    '## Rules',
    '',
    '- Show the user each command or config change before you make it.',
    '- Run only the step for your own agent below. Install nothing else: no npx, npm, pip, plugins or scripts.',
    '- Never ask the user for a password, token or API key, and never write one into a command or a file. Signing in happens in the browser and needs none.',
    '',
    '## 1. Check the user has a connection',
    '',
  ]

  if (connection) {
    lines.push(
      `This page was opened from one connection's "Connect an AI" dialog, so the user has one: skip to step 2.`,
    )
  }
  else {
    lines.push(
      `Ask the user whether they already have a connection in Automata. If not, tell them to sign up at ${origin}/signup, create a connection there, and then ask you again. Stop here: you cannot create one for them (WhatsApp and Telegram are linked by scanning a QR code with their phone).`,
      '',
      `Then look at your MCP servers (\`claude mcp list\`, \`codex mcp list\`, or \`~/.cursor/mcp.json\`). If one already points at \`${origin}/mcp\` or anything under it, the user has connected Automata before, and this general link can only add their first connection. Stop, and tell them to open the connection they want on ${origin}, press **Connect an AI**, and paste the setup line from there: it is made for that one connection. Chat apps cannot see their connectors; carry on.`,
    )
  }

  lines.push(
    '',
    '## 2. Add the server',
    '',
    `- Server URL: \`${url}\``,
    `- Server name: \`${name}\``,
    '- Transport: streamable HTTP, sign-in with OAuth, no headers',
    '',
    `First look at the servers you already have (\`claude mcp list\`, \`codex mcp list\`, or \`~/.cursor/mcp.json\`). The user may have several Automata connections, each its own server with its own URL. Then:`,
    '',
    `- A server with exactly this URL is this connection, already added: go to step 3.`,
    `- A server named \`${name}\` with any other URL is something else, possibly another of the user's connections: use \`${name}-2\` (or the next free number) wherever \`${name}\` appears below.`,
    '- Never replace, rename or remove a server that is already there.',
    '',
    '### Claude Code',
    '',
    '```sh',
    `claude mcp add --transport http --scope user ${name} ${url}`,
    '```',
    '',
    `Then tell the user to type \`/mcp\`, pick \`${name}\` and choose **Authenticate**.`,
    '',
    '### Codex',
    '',
    '```sh',
    `codex mcp add ${name} --url ${url}`,
    '```',
    '',
    `This opens the sign-in in the browser. If it doesn't, run \`codex mcp login ${name}\`. The Codex app, CLI and IDE extension share this setting.`,
    '',
    '### Cursor (Grok Build)',
    '',
    `Add this entry under \`mcpServers\` in \`~/.cursor/mcp.json\`. Keep every entry already there; never overwrite one:`,
    '',
    '```json',
    JSON.stringify({ [name]: { url } }, null, 2),
    '```',
    '',
    `Then tell the user to open **Settings → MCP** and click **Connect** next to \`${name}\`.`,
    '',
    '### Any other agent that can edit its own MCP configuration',
    '',
    `Add a remote MCP server named \`${name}\` at \`${url}\` with OAuth sign-in and no headers, then tell the user how your client starts the sign-in.`,
    '',
    '### Chat apps (Claude.ai, Claude Desktop, ChatGPT, Grok)',
    '',
    'You cannot add a connector from inside a chat. Give the user the steps for the app they are using, with the URL as written here:',
    '',
    `- **Claude.ai or Claude Desktop:** click your profile at the bottom left → **Settings** → **Plugins** → **Find and add more plugins** → **Add → Add custom connector**. Paste \`${url}\` as the Server URL and name it **${name}** on the next step.`,
    `- **ChatGPT** (chatgpt.com, not the mobile app): click your profile at the bottom left → **Settings** → **Plugins** → **Browse Directory** → **Add → Add Custom MCP Server**. Name it **${name}**, paste \`${url}\` as the server URL, set authentication to **OAuth**, tick **I understand and want to continue**, then **Create as a plugin**. In a new chat, type \`@\` and pick the plugin.`,
    `- **Grok** (grok.com): click your profile → **Connect Apps** → **Add a custom connector** at the bottom of the list. Name it **${name}**, paste \`${url}\` as the Server URL, leave **Headers** empty, and click **Add MCP**.`,
    '',
    connection
      ? `If their app is not listed, or a step does not match what they see, send them to ${origin}/instances/${connection}: **Connect an AI** there shows each app's steps.`
      : `If their app is not listed, or a step does not match what they see, send them to ${origin}: on their connection's page, **Connect an AI** shows each app's steps.`,
    '',
    '## 3. The user approves access',
    '',
    connection
      ? `A page on ${origin} opens in their browser. They sign in to Automata if asked, choose what you may do, and press **Allow access**.`
      : `A page on ${origin} opens in their browser. They sign in to Automata if asked, choose which connection you may use and what you may do there, and press **Allow access**.`,
    '',
    'If the page says access was requested instead, the connection\'s manager has to approve it first; after that, the user signs in again the same way.',
    '',
    '## 4. Check it works',
    '',
    'Once signed in, call the read-only status tool for the connection:',
    '',
    ...status.map(s => `- ${s.label}: \`${s.tool}\``),
    '',
    'If the new tools are not available to you yet, tell the user to start a new session (in Claude Code, `/mcp` shows whether it is connected) and ask you to check the Automata connection.',
    '',
    '## 5. Finish',
    '',
    `Tell the user in two or three lines: the server you added (\`${name}\`, ${url}), whether the status check passed, and what is left for them to do, if anything. Access can be removed at any time from the connection's page in Automata, under **Connect your AI**.`,
    '',
  )

  return lines.join('\n')
}
