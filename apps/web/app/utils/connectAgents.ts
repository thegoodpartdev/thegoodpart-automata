import claudeIcon from '~/assets/agent-icons/claude.svg?raw'
import claudeCodeIcon from '~/assets/agent-icons/claude-code.svg?raw'
import codexIcon from '~/assets/agent-icons/codex.svg?raw'
import cursorIcon from '~/assets/agent-icons/cursor.svg?raw'
import grokIcon from '~/assets/agent-icons/grok.svg?raw'
import grokBotIcon from '~/assets/agent-icons/grok-bot.svg?raw'
import museIcon from '~/assets/agent-icons/muse.svg?raw'
import openaiIcon from '~/assets/agent-icons/openai.svg?raw'

/**
 * The AI assistants we write connection steps for. Order = the order the
 * "Which AI do you use?" picker lists them (by how often each is used). Steps
 * follow the getautomata.app/blog guides; ConnectInstructions renders one.
 */
export const CONNECT_AGENTS = ['claude', 'chatgpt', 'grokCom', 'grok', 'muse', 'dots', 'claudeCode', 'cursor', 'codex', 'grokCli', 'other'] as const
export type ConnectAgent = typeof CONNECT_AGENTS[number]

/**
 * How the picker groups them. `other` is in no group: the picker offers it as
 * a link under the groups.
 */
export const CONNECT_AGENT_GROUPS: readonly { title: string, agents: readonly ConnectAgent[] }[] = [
  { title: 'Chat apps', agents: ['claude', 'chatgpt', 'grokCom'] },
  { title: 'AI agents', agents: ['grok', 'muse', 'dots'] },
  { title: 'Coding tools', agents: ['claudeCode', 'cursor', 'codex', 'grokCli'] },
]

export const CONNECT_AGENT_LABELS: Record<ConnectAgent, string> = {
  claude: 'Claude',
  chatgpt: 'ChatGPT',
  grokCom: 'Grok',
  grok: 'Grok Bot',
  muse: 'Meta Muse',
  dots: 'OpenAI Dots',
  claudeCode: 'Claude Code',
  cursor: 'Cursor / Grok Build',
  codex: 'Codex',
  grokCli: 'Grok CLI',
  other: 'Something else',
}

/**
 * Each assistant's marks (assets/agent-icons); `other` has none and gets a
 * plug icon. Grok (grok.com's Connect Apps) and Grok Bot are separate
 * routes into Grok. Cursor was renamed Grok Build, so they are one choice; Grok CLI
 * (`grok mcp add`) is a different tool.
 */
export const CONNECT_AGENT_ICONS: Record<ConnectAgent, readonly string[]> = {
  claude: [claudeIcon],
  chatgpt: [openaiIcon],
  grokCom: [grokIcon],
  grok: [grokBotIcon],
  muse: [museIcon],
  dots: [openaiIcon],
  claudeCode: [claudeCodeIcon],
  cursor: [cursorIcon, grokIcon],
  codex: [codexIcon],
  grokCli: [grokIcon],
  other: [],
}
