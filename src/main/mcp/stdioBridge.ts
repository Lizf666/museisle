/**
 * Standalone stdio-to-Streamable-HTTP bridge for MuseIsle's local MCP Server.
 *
 * Enables MCP clients that prefer stdio transport (such as older Claude Code or Codex configs)
 * to talk directly to MuseIsle's loopback `http://127.0.0.1:<port>/mcp` endpoint using Bearer auth.
 *
 * Environment variables:
 * - `MUSEISLE_MCP_URL`   (default `http://127.0.0.1:39391/mcp`)
 * - `MUSEISLE_MCP_TOKEN` (required Bearer token)
 */

import readline from 'node:readline'

export interface StdioBridgeConfig {
  endpointUrl: string
  token: string
  stdin?: NodeJS.ReadableStream
  stdout?: NodeJS.WritableStream
  stderr?: NodeJS.WritableStream
  fetchImpl?: typeof fetch
}

function buildHttpErrorJsonRpcLine(rawLine: string, status: number, text: string): string[] {
  let id: unknown = null
  try {
    const parsed = JSON.parse(rawLine) as { id?: unknown }
    if ('id' in parsed) id = parsed.id
  } catch {
    /* ignore */
  }
  if (id === null || id === undefined) return []
  return [
    JSON.stringify({
      jsonrpc: '2.0',
      id,
      error: {
        code: -32000,
        message: `MuseIsle MCP HTTP ${status}: ${text.slice(0, 300)}`
      }
    })
  ]
}

function parseSseResponseLines(text: string): string[] {
  const messages: string[] = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) continue
    const payload = trimmed.slice(5).trim()
    if (payload && payload !== '[DONE]') {
      messages.push(payload)
    }
  }
  return messages
}

/**
 * Forward one JSON-RPC line to MuseIsle's loopback MCP HTTP endpoint and return any JSON-RPC response lines.
 */
export async function forwardJsonRpcMessage(
  rawLine: string,
  config: Pick<StdioBridgeConfig, 'endpointUrl' | 'token' | 'fetchImpl'>
): Promise<string[]> {
  const fetchFn = config.fetchImpl ?? fetch
  const res = await fetchFn(config.endpointUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${config.token}`
    },
    body: rawLine
  })

  if (res.status === 202 || res.status === 204) {
    return []
  }

  const contentType = (res.headers.get('content-type') ?? '').toLowerCase()
  const text = await res.text()

  if (!res.ok) {
    return buildHttpErrorJsonRpcLine(rawLine, res.status, text)
  }

  if (contentType.includes('text/event-stream')) {
    return parseSseResponseLines(text)
  }

  const trimmed = text.trim()
  return trimmed ? [trimmed] : []
}

/**
 * Start a line-delimited JSON-RPC stdio bridge forwarding stdin -> HTTP MCP -> stdout.
 */
export function startStdioBridge(config: StdioBridgeConfig): { close: () => void } {
  const input = config.stdin ?? process.stdin
  const output = config.stdout ?? process.stdout
  const errOut = config.stderr ?? process.stderr

  const rl = readline.createInterface({
    input,
    crlfDelay: Infinity
  })

  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    void forwardJsonRpcMessage(trimmed, config)
      .then((responses) => {
        for (const msg of responses) {
          output.write(`${msg}\n`)
        }
      })
      .catch((err) => {
        errOut.write(
          `[museisle-mcp-stdio-bridge] ${err instanceof Error ? err.message : String(err)}\n`
        )
      })
  })

  return {
    close: () => {
      rl.close()
    }
  }
}

/**
 * Generate a self-contained one-liner Node snippet or command for stdio MCP clients.
 */
export function buildStdioBridgeScriptSnippet(endpointUrl: string, token: string): string {
  const safeUrl = JSON.stringify(endpointUrl)
  const safeToken = JSON.stringify(token)
  return [
    'const readline = require("node:readline");',
    `const url = process.env.MUSEISLE_MCP_URL || ${safeUrl};`,
    `const token = process.env.MUSEISLE_MCP_TOKEN || ${safeToken};`,
    'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
    'rl.on("line", async (line) => {',
    '  const t = line.trim(); if (!t) return;',
    '  try {',
    '    const r = await fetch(url, {',
    '      method: "POST",',
    '      headers: { "Content-Type": "application/json", "Accept": "application/json, text/event-stream", "Authorization": "Bearer " + token },',
    '      body: t',
    '    });',
    '    if (r.status === 202 || r.status === 204) return;',
    '    const body = await r.text();',
    '    const ct = (r.headers.get("content-type") || "").toLowerCase();',
    '    if (ct.includes("text/event-stream")) {',
    '      for (const l of body.split(/\\r?\\n/)) { if (l.startsWith("data:")) { const d = l.slice(5).trim(); if (d && d !== "[DONE]") process.stdout.write(d + "\\n"); } }',
    '    } else if (body.trim()) { process.stdout.write(body.trim() + "\\n"); }',
    '  } catch (e) { process.stderr.write(String(e) + "\\n"); }',
    '});'
  ].join('\n')
}
