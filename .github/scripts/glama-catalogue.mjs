#!/usr/bin/env node
// A stdio MCP server that describes Automata's tools and runs none of them —
// for directories that introspect a server by starting it, i.e. Glama.
//
//   node .github/scripts/glama-catalogue.mjs
//
// Glama builds the repository and wraps the command it is given in mcp-proxy,
// which speaks MCP over stdin/stdout. Automata is not that kind of server: it
// is Streamable HTTP, needs the app database, and serves tools only to a
// connector token bound to one connection (which kind decides which tools
// exist). Started bare, it never answers `initialize` and Glama's build fails
// with "Request timed out".
//
// So this answers `initialize` and `tools/list` from lhm.plugin.json — the
// tool list `listings.mjs check` already holds to the code on every release —
// and refuses every `tools/call` with where the real server is. It needs no
// build, no install and no dependency: newline-delimited JSON-RPC over stdio
// is the whole transport. Everything on stdout is protocol; logs go to stderr.
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const manifest = JSON.parse(readFileSync(new URL('../../lhm.plugin.json', import.meta.url), 'utf8'))
const endpoint = manifest.cloudEndpoint
const tools = manifest.tools
const byName = new Map(tools.map(tool => [tool.name, tool]))

// Newest first; an older client gets its own version back if we know it.
const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']

const INSTRUCTIONS = `This is a catalogue of Automata's tools, not a working connection: every tool call here is refused. `
  + `Automata is a remote MCP server (Streamable HTTP). Connect to ${endpoint} (hosted) or to /mcp on your own `
  + `deployment, with a connector token minted in the web app for one connection. A token sees only the tools of `
  + `its connection's kind — the tag in brackets at the start of each description.`

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function refusal(name) {
  const kind = /^\[([^\]]+)\]/.exec(byName.get(name).description)?.[1]
  return {
    content: [{
      type: 'text',
      text: `This listing only describes Automata's tools; it cannot run them. To call ${name}, connect to `
        + `${endpoint} (hosted) or to /mcp on your own deployment, with a connector token for a `
        + `${kind ? `${kind} ` : ''}connection. See https://github.com/ju-li/automata-mcp.`,
    }],
    isError: true,
  }
}

// Returns the response to one message, or undefined for a notification.
function handle(message) {
  if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return { jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32600, message: 'Invalid request' } }
  }
  const { id, method, params } = message
  if (id === undefined || id === null) return undefined

  const result = (value) => ({ jsonrpc: '2.0', id, result: value })
  const error = (code, text) => ({ jsonrpc: '2.0', id, error: { code, message: text } })

  switch (method) {
    case 'initialize':
      return result({
        protocolVersion: PROTOCOL_VERSIONS.includes(params?.protocolVersion) ? params.protocolVersion : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: manifest.identifier, title: manifest.name, version: manifest.version },
        instructions: INSTRUCTIONS,
      })
    case 'ping':
      return result({})
    case 'tools/list':
      return result({ tools })
    case 'tools/call':
      if (!byName.has(params?.name)) return error(-32602, `Unknown tool: ${params?.name}`)
      return result(refusal(params.name))
    default:
      return error(-32601, `Method not found: ${method}`)
  }
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
lines.on('line', (line) => {
  if (!line.trim()) return
  let message
  try {
    message = JSON.parse(line)
  }
  catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
    return
  }
  if (Array.isArray(message)) {
    const responses = message.map(handle).filter(Boolean)
    if (responses.length) send(responses)
  }
  else {
    const response = handle(message)
    if (response) send(response)
  }
})
lines.on('close', () => process.exit(0))

console.error(`[catalogue] Automata ${manifest.version}: ${tools.length} tools listed, none callable here.`)
