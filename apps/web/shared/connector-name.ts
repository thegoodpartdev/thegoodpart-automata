import type { InstanceKind } from './connection'

/**
 * What a connection is called inside the user's AI: the MCP server name in
 * Claude Code, Codex, Cursor and Grok CLI, and the connector name in chat
 * apps. One rule for the "Connect an AI" steps (ConnectInstructions.vue) and
 * the agent setup page (server/utils/agent-setup-prompt.ts), so following
 * both leaves one server, not two.
 *
 * From the connection's own name, because one organization holds several
 * connections, often of one kind: named by kind, a second WhatsApp connection
 * collided with the first (`claude mcp add` refuses, `codex mcp add` and a
 * Cursor `mcp.json` key replace), and two servers nobody can tell apart are no
 * better for the model, which sees tools as `mcp__<server>__…`.
 *
 * Import-free (the type import is erased), so plain Node tests it.
 */

/** A server name this rule makes: `automata-` and lowercase words. */
const SERVER_NAME = /^automata(?:-[a-z0-9]+)+$/

/**
 * At most 29 characters. Clients name each tool `mcp__<server>__<tool>`, and
 * Claude's API refuses tool names over 64 characters: 64 − 7 − 28 for the
 * longest tool (`get-whatsapp-profile-picture`). A new tool with a longer
 * name lowers this.
 */
export const MAX_SERVER_NAME = 29

/**
 * The word for each kind in the name: what the model reads off `mcp__<server>__…`,
 * since tool names like `read-messages` don't say which app. Abbreviated, so
 * the connection's name keeps most of `MAX_SERVER_NAME`. A `Record`, so a new
 * kind fails to compile here until it has one.
 */
const KIND_WORD: Record<InstanceKind, string> = {
  whatsapp: 'wa',
  telegram: 'tg',
  imap: 'mail',
  postgres: 'pg',
}

/** Words the kind word already says, dropped from the connection's name so it isn't said twice. */
const KIND_ECHOES: Record<InstanceKind, readonly string[]> = {
  whatsapp: ['whatsapp', 'wa'],
  telegram: ['telegram', 'tg'],
  imap: ['mail', 'email', 'imap'],
  postgres: ['postgres', 'postgresql', 'pg', 'psql'],
}

/**
 * The connection's name as a slug: accents dropped, anything but a-z and 0-9
 * a hyphen, and the words "automata" and the kind's own (`KIND_ECHOES`)
 * dropped — the prefix says them already. Empty when nothing is left, which
 * names in other scripts (中文, emoji) often are.
 */
export function connectorSlug(label: string | undefined, kind?: InstanceKind): string {
  if (!label) return ''
  const echoes = new Set(['automata', ...(kind ? KIND_ECHOES[kind] : [])])
  return label
    .normalize('NFKD')
    .replace(/[\u0300-\u036F]/g, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(word => word && !echoes.has(word))
    .join('-')
}

/** `prefix` + `slug`, the slug cut at a word boundary to fit `MAX_SERVER_NAME`. */
function fit(prefix: string, slug: string): string {
  const room = MAX_SERVER_NAME - prefix.length
  if (slug.length <= room) return prefix + slug
  const cut = slug.slice(0, room + 1)
  const boundary = cut.lastIndexOf('-')
  return prefix + (boundary > 0 ? cut.slice(0, boundary) : cut.slice(0, room))
}

/**
 * `automata-<kind>-<slug of the connection's name>` ("Sales Chats" on
 * WhatsApp → `automata-wa-sales-chats`), or, when the name gives no slug
 * (or is unknown), `automata-<kind>-<first six of the id>`: unique, and
 * no user text in it. Never over `MAX_SERVER_NAME`.
 */
export function connectorServerName(input: { label?: string, kind?: InstanceKind, id: string }): string {
  const prefix = `automata-${input.kind ? `${KIND_WORD[input.kind]}-` : ''}`
  const slug = connectorSlug(input.label, input.kind)
  if (slug) return fit(prefix, slug)
  return prefix + input.id.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 6)
}

/** Whether `value` is a name `connectorServerName` could have made. The setup page's check on its `name` parameter. */
export function isConnectorServerName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_SERVER_NAME && SERVER_NAME.test(value)
}

/** The display name in chat apps' connector lists, where any text is fine: "Automata – Sales WhatsApp". */
export function connectorDisplayName(label: string | undefined): string | undefined {
  const name = label?.trim()
  return name ? `Automata – ${name}` : undefined
}
