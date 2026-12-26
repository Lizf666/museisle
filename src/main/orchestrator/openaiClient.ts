/**
 * Strictly OpenAI-compatible `POST /chat/completions` client for MuseIsle's built-in Orchestrator.
 *
 * Responsibility: send HTTP/HTTPS requests honoring custom User-Agent, custom headers, and isolated proxy settings; stream or parse completions
 * Features: OpenAI-compatible LLM client, SSE streaming, connection probe, model discovery
 * Depends on: node:http, node:https, https-proxy-agent, socks-proxy-agent, types, openaiProtocol
 */

import http from 'node:http'
import https from 'node:https'
import { HttpsProxyAgent } from 'https-proxy-agent'
import { SocksProxyAgent } from 'socks-proxy-agent'
import type { OrchestratorConfig, OrchestratorToolCallMode } from '@shared/types'
import {
  DEFAULT_ORCHESTRATOR_USER_AGENT,
  normalizeChatCompletionsUrl,
  normalizeMessagesForJsonFallback,
  normalizeModelsUrl,
  parseJsonCompletionResult,
  parseJsonFallbackToolCalls,
  processSseDataLine,
  resolveEffectiveUserAgent,
  resolveOrchestratorProxyUrl,
  type ChatCompletionRequest,
  type ChatCompletionResult,
  type OpenAiChatMessage,
  type OpenAiCompatClientOptions,
  type OpenAiToolCall,
  type OpenAiToolDefinition,
  type OrchestratorTestConnectionResult,
  type SseAccumulator,
  type StreamDeltaEvent
} from './openaiProtocol'

export {
  DEFAULT_ORCHESTRATOR_USER_AGENT,
  normalizeChatCompletionsUrl,
  normalizeModelsUrl,
  parseJsonFallbackToolCalls,
  resolveEffectiveUserAgent,
  type ChatCompletionRequest,
  type ChatCompletionResult,
  type OpenAiChatMessage,
  type OpenAiCompatClientOptions,
  type OpenAiToolCall,
  type OpenAiToolDefinition,
  type OrchestratorTestConnectionResult,
  type StreamDeltaEvent
}

const DEFAULT_COMPLETION_TIMEOUT_MS = 60_000
const TEST_CONNECTION_TIMEOUT_CAP_MS = 30_000
const FETCH_MODELS_TIMEOUT_CAP_MS = 15_000

interface HttpResponseHandle {
  statusCode: number
  headers: http.IncomingHttpHeaders
  stream: http.IncomingMessage
}

function createAgentForProxy(proxyUrl: string): http.Agent {
  const lower = proxyUrl.toLowerCase()
  if (lower.startsWith('socks')) {
    return new SocksProxyAgent(proxyUrl)
  }
  return new HttpsProxyAgent(proxyUrl)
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

    const proxyUrl = await resolveOrchestratorProxyUrl(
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
          resolve({ statusCode: res.statusCode ?? 0, headers: res.headers, stream: res })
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

  private buildCompletionPayload(
    request: ChatCompletionRequest,
    stream: boolean
  ): {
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
    const timeoutMs =
      request.timeoutMs ?? this.config.requestTimeoutMs ?? DEFAULT_COMPLETION_TIMEOUT_MS
    const res = await this.sendRawRequest({
      url: this.getEndpointUrl(),
      method: 'POST',
      body: JSON.stringify(body),
      timeoutMs,
      signal: request.signal
    })

    const text = await this.readFullBody(res.stream)
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new Error(
        `OpenAI /chat/completions failed (HTTP ${res.statusCode}): ${text.slice(0, 400)}`
      )
    }

    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(text) as Record<string, unknown>
    } catch {
      throw new Error(`Invalid JSON from /chat/completions: ${text.slice(0, 200)}`)
    }

    return parseJsonCompletionResult({
      parsed,
      effectiveToolMode,
      hasTools: Boolean(request.tools && request.tools.length > 0),
      requireNonEmptyToolName: true
    })
  }

  async streamChatCompletion(
    request: ChatCompletionRequest,
    onDelta?: (event: StreamDeltaEvent) => void
  ): Promise<ChatCompletionResult> {
    const { body, effectiveToolMode } = this.buildCompletionPayload(request, true)
    const timeoutMs =
      request.timeoutMs ?? this.config.requestTimeoutMs ?? DEFAULT_COMPLETION_TIMEOUT_MS
    const hasTools = Boolean(request.tools && request.tools.length > 0)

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
      const result = parseJsonCompletionResult({
        parsed,
        effectiveToolMode,
        hasTools,
        requireNonEmptyToolName: false
      })
      if (result.content) onDelta?.({ contentDelta: result.content })
      return result
    }

    return await this.consumeSseStream(
      res.stream,
      effectiveToolMode,
      hasTools,
      request.signal,
      onDelta
    )
  }

  private async consumeSseStream(
    stream: http.IncomingMessage,
    effectiveToolMode: OrchestratorToolCallMode,
    hasTools: boolean,
    signal?: AbortSignal,
    onDelta?: (event: StreamDeltaEvent) => void
  ): Promise<ChatCompletionResult> {
    const acc: SseAccumulator = { content: '', finishReason: null, toolCallMap: new Map() }
    let buffer = ''

    for await (const rawChunk of stream) {
      if (signal?.aborted) {
        stream.destroy()
        throw new Error('Request aborted')
      }
      buffer += Buffer.isBuffer(rawChunk) ? rawChunk.toString('utf8') : String(rawChunk)
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        processSseDataLine({ rawLine: line, acc, effectiveToolMode, onDelta })
      }
    }
    if (buffer.trim()) {
      processSseDataLine({ rawLine: buffer, acc, effectiveToolMode, onDelta })
    }

    let content = acc.content
    let toolCalls: OpenAiToolCall[] = Array.from(acc.toolCallMap.entries())
      .sort(([a], [b]) => a - b)
      .filter(([, tc]) => tc.name.trim().length > 0)
      .map(([, tc]) => ({
        id: tc.id,
        type: 'function',
        function: { name: tc.name.trim(), arguments: tc.arguments || '{}' }
      }))

    if (toolCalls.length === 0 && effectiveToolMode === 'json_fallback' && hasTools) {
      const fallback = parseJsonFallbackToolCalls(content)
      if (fallback.toolCalls.length > 0) {
        toolCalls = fallback.toolCalls
        content = fallback.cleanedContent
      } else if (content) {
        onDelta?.({ contentDelta: content })
      }
    }

    return { content, toolCalls, finishReason: acc.finishReason }
  }

  async testConnection(signal?: AbortSignal): Promise<OrchestratorTestConnectionResult> {
    const endpoint = this.getEndpointUrl()
    const effectiveUserAgent = this.getEffectiveUserAgent()
    const startedAt = Date.now()
    const timeoutMs = Math.min(
      this.config.requestTimeoutMs ?? TEST_CONNECTION_TIMEOUT_CAP_MS,
      TEST_CONNECTION_TIMEOUT_CAP_MS
    )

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
        if (typeof msg.content === 'string') modelReply = msg.content.trim().slice(0, 200)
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

  async fetchModels(signal?: AbortSignal): Promise<string[]> {
    const res = await this.sendRawRequest({
      url: this.getModelsUrl(),
      method: 'GET',
      timeoutMs: Math.min(
        this.config.requestTimeoutMs ?? FETCH_MODELS_TIMEOUT_CAP_MS,
        FETCH_MODELS_TIMEOUT_CAP_MS
      ),
      signal
    })
    const bodyText = await this.readFullBody(res.stream)
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new Error(`GET /models failed (HTTP ${res.statusCode}): ${bodyText.slice(0, 200)}`)
    }
    const parsed = JSON.parse(bodyText) as Record<string, unknown>
    const list = Array.isArray(parsed.data) ? parsed.data : []
    const ids = list
      .map((item) =>
        item && typeof item === 'object' ? (item as Record<string, unknown>).id : null
      )
      .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    return Array.from(new Set(ids)).sort()
  }
}
