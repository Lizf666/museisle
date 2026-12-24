/**
 * Strictly OpenAI-compatible `POST /chat/completions` client for MuseIsle's built-in Orchestrator.
 *
 * Key guarantees:
 * - Only speaks OpenAI `/chat/completions` (and optional `GET /models` for model discovery).
 * - Explicitly honors `customUserAgent` and `customHeaders` (exact HTTP header override).
 * - Physically isolated from the Muse residential proxy pool: uses `proxyMode: 'system' | 'direct' | 'custom'`.
 * - Supports SSE streaming (`stream: true`), non-streaming calls, native OpenAI `tools`/`tool_calls`,
 *   and `json_fallback` mode for relay gateways without native function calling.
 */

import http from 'node:http'
import https from 'node:https'
import { HttpsProxyAgent } from 'https-proxy-agent'
import { SocksProxyAgent } from 'socks-proxy-agent'
import { normalizeProxyUrl } from '@shared/proxyUrl'
import type {
  OrchestratorConfig,
  OrchestratorTestResult,
  OrchestratorToolCallMode
} from '@shared/types'
import { detectSystemProxy } from '../isolation/systemProxy'

export const DEFAULT_ORCHESTRATOR_USER_AGENT = 'MuseIsle-Orchestrator/0.1'

export interface OpenAiToolDefinition {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

export interface OpenAiToolCall {
  id: string
  type: 'function'
  function: {
    name: string
    arguments: string
  }
}

export interface OpenAiChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null
  tool_calls?: OpenAiToolCall[]
  tool_call_id?: string
  name?: string
}

export interface ChatCompletionRequest {
  messages: OpenAiChatMessage[]
  tools?: OpenAiToolDefinition[]
  toolCallMode?: OrchestratorToolCallMode
  model?: string
  temperature?: number
  maxTokens?: number
  timeoutMs?: number
  signal?: AbortSignal
}

export interface ChatCompletionResult {
  content: string
  toolCalls: OpenAiToolCall[]
  finishReason: string | null
  raw?: unknown
}

export interface StreamDeltaEvent {
  contentDelta?: string
  toolCallDelta?: {
    index: number
    id?: string
    name?: string
    argumentsDelta?: string
  }
}

export interface OrchestratorTestConnectionResult extends OrchestratorTestResult {
  effectiveUserAgent: string
}

export interface OpenAiCompatClientOptions {
  config: OrchestratorConfig
  apiKey?: string | null
}

/**
 * Normalize a user-provided OpenAI-compatible base URL into a `/chat/completions` endpoint.
 */
export function normalizeChatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (!trimmed) {
    return 'https://api.openai.com/v1/chat/completions'
  }
  if (/\/chat\/completions$/i.test(trimmed)) {
    return trimmed
  }
  return `${trimmed}/chat/completions`
}

/**
 * Normalize a user-provided OpenAI-compatible base URL into a `/models` endpoint.
 */
export function normalizeModelsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (!trimmed) {
    return 'https://api.openai.com/v1/models'
  }
  const stripped = trimmed.replace(/\/chat\/completions$/i, '')
  if (/\/models$/i.test(stripped)) {
    return stripped
  }
  return `${stripped}/models`
}

export function resolveEffectiveUserAgent(config: OrchestratorConfig): string {
  const explicit = config.customUserAgent?.trim()
  if (explicit) return explicit
  for (const [k, v] of Object.entries(config.customHeaders ?? {})) {
    if (k.toLowerCase() === 'user-agent' && v.trim()) {
      return v.trim()
    }
  }
  return DEFAULT_ORCHESTRATOR_USER_AGENT
}

function shouldBypassProxy(hostname: string, noProxyEnv: string | undefined): boolean {
  if (!noProxyEnv) return false
  const host = hostname.toLowerCase()
  const entries = noProxyEnv
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
  for (const entry of entries) {
    if (entry === '*') return true
    const clean = entry.replace(/:\d+$/, '')
    if (clean === host) return true
    if (clean.startsWith('.') && host.endsWith(clean)) return true
    if (!clean.startsWith('.') && host.endsWith(`.${clean}`)) return true
  }
  return false
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.startsWith('127.')
}

async function resolveProxyUrl(
  targetUrl: URL,
  proxyMode: OrchestratorConfig['proxyMode'],
  customProxyUrl?: string
): Promise<string | undefined> {
  if (proxyMode === 'direct') return undefined

  if (proxyMode === 'custom') {
    const trimmed = customProxyUrl?.trim()
    if (!trimmed) return undefined
    return normalizeProxyUrl(trimmed) ?? trimmed
  }

  // `system` mode: honor NO_PROXY and loopback addresses first
  if (
    isLoopbackHost(targetUrl.hostname) ||
    shouldBypassProxy(targetUrl.hostname, process.env.NO_PROXY ?? process.env.no_proxy)
  ) {
    return undefined
  }
  const envProxy =
    targetUrl.protocol === 'https:'
      ? process.env.HTTPS_PROXY ||
        process.env.https_proxy ||
        process.env.ALL_PROXY ||
        process.env.all_proxy
      : process.env.HTTP_PROXY ||
        process.env.http_proxy ||
        process.env.ALL_PROXY ||
        process.env.all_proxy
  if (envProxy?.trim()) {
    return normalizeProxyUrl(envProxy.trim()) ?? envProxy.trim()
  }

  // Fall back to OS / Electron system proxy resolution (e.g. Windows WinINet / Clash / v2rayN)
  try {
    const detected = await detectSystemProxy({ targetUrl: targetUrl.toString() })
    if (detected.detected && detected.proxyUrl) {
      return detected.proxyUrl
    }
  } catch {
    // Ignore detection errors and proceed directly
  }
  return undefined
}

function createAgentForProxy(proxyUrl: string): http.Agent {
  const lower = proxyUrl.toLowerCase()
  if (lower.startsWith('socks')) {
    return new SocksProxyAgent(proxyUrl)
  }
  return new HttpsProxyAgent(proxyUrl)
}

function buildJsonFallbackInstruction(tools: readonly OpenAiToolDefinition[]): string {
  const toolSpecs = tools.map((t) => ({
    name: t.function.name,
    description: t.function.description,
    parameters: t.function.parameters
  }))
  return [
    '## Tool Calling Protocol (JSON Fallback Mode)',
    'Native function calling is disabled for this gateway. When you need to invoke one or more tools,',
    'respond ONLY with a fenced JSON block in this exact schema (no extra prose before or after):',
    '```json',
    '{"tool_calls":[{"name":"tool_name","arguments":{"key":"value"}}]}',
    '```',
    'When you are ready to give the final answer to the user, respond in normal Markdown text without a tool_calls JSON block.',
    'Available tools:',
    JSON.stringify(toolSpecs, null, 2)
  ].join('\n')
}

export function parseJsonFallbackToolCalls(content: string): {
  toolCalls: OpenAiToolCall[]
  cleanedContent: string
} {
  const trimmed = content.trim()
  if (!trimmed) return { toolCalls: [], cleanedContent: '' }

  const candidates: string[] = []
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi
  let match: RegExpExecArray | null
  while ((match = fenceRe.exec(trimmed)) !== null) {
    if (match[1]) candidates.push(match[1].trim())
  }
  if (candidates.length === 0 && (trimmed.startsWith('{') || trimmed.startsWith('['))) {
    candidates.push(trimmed)
  }

  for (const raw of candidates) {
    try {
      const parsed = JSON.parse(raw) as unknown
      const rawCalls: Array<{ name?: unknown; arguments?: unknown }> = []
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>
        if (Array.isArray(obj.tool_calls)) {
          for (const entry of obj.tool_calls) {
            if (entry && typeof entry === 'object') {
              rawCalls.push(entry as { name?: unknown; arguments?: unknown })
            }
          }
        } else if (obj.tool_call && typeof obj.tool_call === 'object') {
          rawCalls.push(obj.tool_call as { name?: unknown; arguments?: unknown })
        } else if (typeof obj.name === 'string' && 'arguments' in obj) {
          rawCalls.push(obj as { name?: unknown; arguments?: unknown })
        }
      }

      const validCalls: OpenAiToolCall[] = []
      for (let i = 0; i < rawCalls.length; i++) {
        const item = rawCalls[i]!
        if (typeof item.name !== 'string' || !item.name.trim()) continue
        const argsStr =
          typeof item.arguments === 'string'
            ? item.arguments
            : JSON.stringify(item.arguments ?? {})
        validCalls.push({
          id: `json_call_${Date.now()}_${i}`,
          type: 'function',
          function: {
            name: item.name.trim(),
            arguments: argsStr
          }
        })
      }

      if (validCalls.length > 0) {
        return { toolCalls: validCalls, cleanedContent: '' }
      }
    } catch {
      /* ignore invalid json blocks */
    }
  }

  return { toolCalls: [], cleanedContent: content }
}

function normalizeMessagesForJsonFallback(
  messages: readonly OpenAiChatMessage[],
  tools: readonly OpenAiToolDefinition[]
): OpenAiChatMessage[] {
  const instruction = buildJsonFallbackInstruction(tools)
  const out: OpenAiChatMessage[] = []
  let injected = false

  for (const msg of messages) {
    if (msg.role === 'system' && !injected) {
      out.push({
        role: 'system',
        content: `${msg.content ?? ''}\n\n${instruction}`.trim()
      })
      injected = true
    } else if (msg.role === 'tool') {
      out.push({
        role: 'user',
        content: `[Tool Result: ${msg.name ?? msg.tool_call_id ?? 'tool'}]\n${msg.content ?? ''}`
      })
    } else if (msg.role === 'assistant' && msg.tool_calls && msg.tool_calls.length > 0) {
      const serialized = JSON.stringify({
        tool_calls: msg.tool_calls.map((tc) => ({
          name: tc.function.name,
          arguments: tc.function.arguments
        }))
      })
      out.push({
        role: 'assistant',
        content: msg.content ? `${msg.content}\n${serialized}` : serialized
      })
    } else {
      out.push({ role: msg.role, content: msg.content ?? '' })
    }
  }

  if (!injected) {
    out.unshift({ role: 'system', content: instruction })
  }

  return out
}

interface HttpResponseHandle {
  statusCode: number
  headers: http.IncomingHttpHeaders
  stream: http.IncomingMessage
}

export class OpenAiCompatClient {
  private readonly config: OrchestratorConfig
  private readonly apiKey: string | null

  constructor(options: OpenAiCompatClientOptions) {
    this.config = options.config
    this.apiKey = options.apiKey?.trim() || null
  }

  getEndpointUrl(): string {
    return normalizeChatCompletionsUrl(this.config.baseUrl)
  }

  getModelsUrl(): string {
    return normalizeModelsUrl(this.config.baseUrl)
  }

  getEffectiveUserAgent(): string {
    return resolveEffectiveUserAgent(this.config)
  }

  private buildHeaders(includeJsonContentType: boolean): Record<string, string> {
    const headers: Record<string, string> = {}
    const seenLower = new Set<string>()

    // Apply custom headers first (preserving casing), skipping any duplicate User-Agent
    for (const [rawKey, rawValue] of Object.entries(this.config.customHeaders ?? {})) {
      const key = rawKey.trim()
      if (!key) continue
      const lower = key.toLowerCase()
      if (lower === 'user-agent' || lower === 'content-length' || lower === 'host') continue
      if (seenLower.has(lower)) continue
      seenLower.add(lower)
      headers[key] = rawValue
    }

    if (includeJsonContentType && !seenLower.has('content-type')) {
      headers['Content-Type'] = 'application/json'
    }
    if (!seenLower.has('accept')) {
      headers['Accept'] = 'application/json, text/event-stream'
    }
    if (this.apiKey && !seenLower.has('authorization')) {
      headers['Authorization'] = `Bearer ${this.apiKey}`
    }

    // Explicit User-Agent override always wins
    headers['User-Agent'] = this.getEffectiveUserAgent()
    return headers
  }

  private async sendRawRequest(params: {
    url: string
    method: 'GET' | 'POST'
    body?: string
    timeoutMs: number
    signal?: AbortSignal
  }): Promise<HttpResponseHandle> {
    const targetUrl = new URL(params.url)
    const isHttps = targetUrl.protocol === 'https:'
    const transport = isHttps ? https : http

    const proxyUrl = await resolveProxyUrl(
      targetUrl,
      this.config.proxyMode,
      this.config.customProxyUrl
    )
    const agent = proxyUrl ? createAgentForProxy(proxyUrl) : undefined
    const headers = this.buildHeaders(params.method === 'POST')
    if (params.body !== undefined) {
      headers['Content-Length'] = Buffer.byteLength(params.body, 'utf8').toString()
    }

    return new Promise<HttpResponseHandle>((resolve, reject) => {
      if (params.signal?.aborted) {
        reject(new Error('Request aborted'))
        return
      }

      const req = transport.request(
        {
          protocol: targetUrl.protocol,
          hostname: targetUrl.hostname,
          port: targetUrl.port ? Number(targetUrl.port) : isHttps ? 443 : 80,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: params.method,
          headers,
          agent,
          timeout: params.timeoutMs
        },
        (res) => {
          cleanupAbort()
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            stream: res
          })
        }
      )

      const onAbort = (): void => {
        req.destroy(new Error('Request aborted'))
      }
      const cleanupAbort = (): void => {
        params.signal?.removeEventListener('abort', onAbort)
      }
      params.signal?.addEventListener('abort', onAbort, { once: true })

      req.on('timeout', () => {
        req.destroy(new Error(`Request timed out after ${params.timeoutMs}ms`))
      })
      req.on('error', (err) => {
        cleanupAbort()
        reject(err)
      })

      if (params.body !== undefined) {
        req.write(params.body)
      }
      req.end()
    })
  }

  private async readFullBody(stream: http.IncomingMessage): Promise<string> {
    const chunks: Buffer[] = []
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }
    return Buffer.concat(chunks).toString('utf8')
  }

  private buildCompletionPayload(request: ChatCompletionRequest, stream: boolean): {
    body: Record<string, unknown>
    effectiveToolMode: OrchestratorToolCallMode
  } {
    const effectiveToolMode = request.toolCallMode ?? this.config.toolCallMode ?? 'native_tools'
    const hasTools = Boolean(request.tools && request.tools.length > 0)

    const messages =
      hasTools && effectiveToolMode === 'json_fallback'
        ? normalizeMessagesForJsonFallback(request.messages, request.tools!)
        : request.messages

    const body: Record<string, unknown> = {
      model: request.model ?? this.config.model,
      messages,
      temperature: request.temperature ?? this.config.temperature,
      max_tokens: request.maxTokens ?? this.config.maxTokens,
      stream
    }

    if (hasTools && effectiveToolMode === 'native_tools') {
      body.tools = request.tools
      body.tool_choice = 'auto'
    }

    return { body, effectiveToolMode }
  }

  async chatCompletion(request: ChatCompletionRequest): Promise<ChatCompletionResult> {
    const { body, effectiveToolMode } = this.buildCompletionPayload(request, false)
    const timeoutMs = request.timeoutMs ?? this.config.requestTimeoutMs ?? 60000

    const res = await this.sendRawRequest({
      url: this.getEndpointUrl(),
      method: 'POST',
      body: JSON.stringify(body),
      timeoutMs,
      signal: request.signal
    })

    const text = await this.readFullBody(res.stream)
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new Error(`OpenAI /chat/completions failed (HTTP ${res.statusCode}): ${text.slice(0, 400)}`)
    }

    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(text) as Record<string, unknown>
    } catch {
      throw new Error(`Invalid JSON from /chat/completions: ${text.slice(0, 200)}`)
    }

    const choices = Array.isArray(parsed.choices) ? parsed.choices : []
    const first = (choices[0] ?? {}) as Record<string, unknown>
    const msg = (first.message ?? {}) as Record<string, unknown>
    let content = typeof msg.content === 'string' ? msg.content : ''
    const finishReason = typeof first.finish_reason === 'string' ? first.finish_reason : null
    let toolCalls: OpenAiToolCall[] = []

    if (Array.isArray(msg.tool_calls)) {
      for (let i = 0; i < msg.tool_calls.length; i++) {
        const tc = msg.tool_calls[i] as Record<string, unknown>
        const fn = (tc.function ?? {}) as Record<string, unknown>
        if (typeof fn.name === 'string' && fn.name.trim()) {
          toolCalls.push({
            id: typeof tc.id === 'string' && tc.id ? tc.id : `call_${Date.now()}_${i}`,
            type: 'function',
            function: {
              name: fn.name.trim(),
              arguments:
                typeof fn.arguments === 'string'
                  ? fn.arguments
                  : JSON.stringify(fn.arguments ?? {})
            }
          })
        }
      }
    }

    if (
      toolCalls.length === 0 &&
      effectiveToolMode === 'json_fallback' &&
      request.tools &&
      request.tools.length > 0
    ) {
      const fallback = parseJsonFallbackToolCalls(content)
      if (fallback.toolCalls.length > 0) {
        toolCalls = fallback.toolCalls
        content = fallback.cleanedContent
      }
    }

    return { content, toolCalls, finishReason, raw: parsed }
  }

  async streamChatCompletion(
    request: ChatCompletionRequest,
    onDelta?: (event: StreamDeltaEvent) => void
  ): Promise<ChatCompletionResult> {
    const { body, effectiveToolMode } = this.buildCompletionPayload(request, true)
    const timeoutMs = request.timeoutMs ?? this.config.requestTimeoutMs ?? 60000

    const res = await this.sendRawRequest({
      url: this.getEndpointUrl(),
      method: 'POST',
      body: JSON.stringify(body),
      timeoutMs,
      signal: request.signal
    })

    if (res.statusCode < 200 || res.statusCode >= 300) {
      const errText = await this.readFullBody(res.stream)
      throw new Error(
        `OpenAI /chat/completions stream failed (HTTP ${res.statusCode}): ${errText.slice(0, 400)}`
      )
    }

    const contentType = String(res.headers['content-type'] ?? '').toLowerCase()
    // Gracefully handle gateways that ignore `stream: true` and return plain JSON
    if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
      const text = await this.readFullBody(res.stream)
      const parsed = JSON.parse(text) as Record<string, unknown>
      const choices = Array.isArray(parsed.choices) ? parsed.choices : []
      const first = (choices[0] ?? {}) as Record<string, unknown>
      const msg = (first.message ?? {}) as Record<string, unknown>
      let content = typeof msg.content === 'string' ? msg.content : ''
      const finishReason = typeof first.finish_reason === 'string' ? first.finish_reason : null
      let toolCalls: OpenAiToolCall[] = []
      if (Array.isArray(msg.tool_calls)) {
        for (let i = 0; i < msg.tool_calls.length; i++) {
          const tc = msg.tool_calls[i] as Record<string, unknown>
          const fn = (tc.function ?? {}) as Record<string, unknown>
          if (typeof fn.name === 'string') {
            toolCalls.push({
              id: typeof tc.id === 'string' && tc.id ? tc.id : `call_${Date.now()}_${i}`,
              type: 'function',
              function: {
                name: fn.name,
                arguments:
                  typeof fn.arguments === 'string'
                    ? fn.arguments
                    : JSON.stringify(fn.arguments ?? {})
              }
            })
          }
        }
      }
      if (
        toolCalls.length === 0 &&
        effectiveToolMode === 'json_fallback' &&
        request.tools &&
        request.tools.length > 0
      ) {
        const fallback = parseJsonFallbackToolCalls(content)
        if (fallback.toolCalls.length > 0) {
          toolCalls = fallback.toolCalls
          content = fallback.cleanedContent
        }
      }
      if (content) {
        onDelta?.({ contentDelta: content })
      }
      return { content, toolCalls, finishReason, raw: parsed }
    }

    let content = ''
    let finishReason: string | null = null
    const toolCallMap = new Map<number, { id: string; name: string; arguments: string }>()
    let buffer = ''

    const processLine = (rawLine: string): void => {
      const line = rawLine.trim()
      if (!line || !line.startsWith('data:')) return
      const payload = line.slice(5).trim()
      if (!payload || payload === '[DONE]') return
      let chunk: Record<string, unknown>
      try {
        chunk = JSON.parse(payload) as Record<string, unknown>
      } catch {
        return
      }
      const choices = Array.isArray(chunk.choices) ? chunk.choices : []
      const first = (choices[0] ?? {}) as Record<string, unknown>
      if (typeof first.finish_reason === 'string') {
        finishReason = first.finish_reason
      }
      const delta = (first.delta ?? {}) as Record<string, unknown>
      if (typeof delta.content === 'string' && delta.content.length > 0) {
        content += delta.content
        if (effectiveToolMode !== 'json_fallback') {
          onDelta?.({ contentDelta: delta.content })
        }
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const item of delta.tool_calls) {
          if (!item || typeof item !== 'object') continue
          const tc = item as Record<string, unknown>
          const index = typeof tc.index === 'number' ? tc.index : 0
          const existing = toolCallMap.get(index) ?? {
            id: `call_${Date.now()}_${index}`,
            name: '',
            arguments: ''
          }
          if (typeof tc.id === 'string' && tc.id) existing.id = tc.id
          const fn = (tc.function ?? {}) as Record<string, unknown>
          const nameDelta = typeof fn.name === 'string' ? fn.name : undefined
          const argsDelta = typeof fn.arguments === 'string' ? fn.arguments : undefined
          if (nameDelta) existing.name += nameDelta
          if (argsDelta) existing.arguments += argsDelta
          toolCallMap.set(index, existing)
          onDelta?.({
            toolCallDelta: {
              index,
              id: existing.id,
              name: nameDelta,
              argumentsDelta: argsDelta
            }
          })
        }
      }
    }

    for await (const rawChunk of res.stream) {
      if (request.signal?.aborted) {
        res.stream.destroy()
        throw new Error('Request aborted')
      }
      buffer += Buffer.isBuffer(rawChunk) ? rawChunk.toString('utf8') : String(rawChunk)
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        processLine(line)
      }
    }
    if (buffer.trim()) {
      processLine(buffer)
    }

    let toolCalls: OpenAiToolCall[] = Array.from(toolCallMap.entries())
      .sort(([a], [b]) => a - b)
      .filter(([, tc]) => tc.name.trim().length > 0)
      .map(([, tc]) => ({
        id: tc.id,
        type: 'function',
        function: {
          name: tc.name.trim(),
          arguments: tc.arguments || '{}'
        }
      }))

    if (
      toolCalls.length === 0 &&
      effectiveToolMode === 'json_fallback' &&
      request.tools &&
      request.tools.length > 0
    ) {
      const fallback = parseJsonFallbackToolCalls(content)
      if (fallback.toolCalls.length > 0) {
        toolCalls = fallback.toolCalls
        content = fallback.cleanedContent
      } else if (content) {
        onDelta?.({ contentDelta: content })
      }
    }

    return { content, toolCalls, finishReason }
  }

  /**
   * Probe the configured `/chat/completions` endpoint and echo back the effective `User-Agent`,
   * HTTP status code, latency, and brief model reply.
   */
  async testConnection(signal?: AbortSignal): Promise<OrchestratorTestConnectionResult> {
    const endpoint = this.getEndpointUrl()
    const effectiveUserAgent = this.getEffectiveUserAgent()
    const startedAt = Date.now()
    const timeoutMs = Math.min(this.config.requestTimeoutMs ?? 30000, 30000)

    try {
      const res = await this.sendRawRequest({
        url: endpoint,
        method: 'POST',
        body: JSON.stringify({
          model: this.config.model,
          messages: [{ role: 'user', content: 'Reply with OK.' }],
          max_tokens: 16,
          temperature: 0,
          stream: false
        }),
        timeoutMs,
        signal
      })

      const bodyText = await this.readFullBody(res.stream)
      const latencyMs = Date.now() - startedAt

      if (res.statusCode < 200 || res.statusCode >= 300) {
        return {
          ok: false,
          endpoint,
          sentUserAgent: effectiveUserAgent,
          effectiveUserAgent,
          statusCode: res.statusCode,
          latencyMs,
          error: `HTTP ${res.statusCode}: ${bodyText.slice(0, 300)}`
        }
      }

      let modelReply = ''
      try {
        const parsed = JSON.parse(bodyText) as Record<string, unknown>
        const choices = Array.isArray(parsed.choices) ? parsed.choices : []
        const first = (choices[0] ?? {}) as Record<string, unknown>
        const msg = (first.message ?? {}) as Record<string, unknown>
        if (typeof msg.content === 'string') {
          modelReply = msg.content.trim().slice(0, 200)
        }
      } catch {
        modelReply = bodyText.trim().slice(0, 200)
      }

      return {
        ok: true,
        endpoint,
        sentUserAgent: effectiveUserAgent,
        effectiveUserAgent,
        statusCode: res.statusCode,
        latencyMs,
        modelReply
      }
    } catch (err) {
      return {
        ok: false,
        endpoint,
        sentUserAgent: effectiveUserAgent,
        effectiveUserAgent,
        latencyMs: Date.now() - startedAt,
        error: err instanceof Error ? err.message : String(err)
      }
    }
  }

  /**
   * Optional helper (`GET /models`) to populate model picker dropdowns in Settings UI.
   */
  async fetchModels(signal?: AbortSignal): Promise<string[]> {
    const res = await this.sendRawRequest({
      url: this.getModelsUrl(),
      method: 'GET',
      timeoutMs: Math.min(this.config.requestTimeoutMs ?? 15000, 15000),
      signal
    })
    const bodyText = await this.readFullBody(res.stream)
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new Error(`GET /models failed (HTTP ${res.statusCode}): ${bodyText.slice(0, 200)}`)
    }
    const parsed = JSON.parse(bodyText) as Record<string, unknown>
    const list = Array.isArray(parsed.data) ? parsed.data : []
    const ids = list
      .map((item) => (item && typeof item === 'object' ? (item as Record<string, unknown>).id : null))
      .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    return Array.from(new Set(ids)).sort()
  }
}
