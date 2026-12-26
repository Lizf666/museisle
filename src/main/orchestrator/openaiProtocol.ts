/**
 * OpenAI-compatible protocol types, proxy resolution, JSON-fallback tool calls, and SSE parsing.
 *
 * Responsibility: normalize endpoints/headers, resolve orchestrator proxies, parse JSON/SSE completions, and translate JSON-fallback tool calls
 * Features: OpenAI-compatible LLM client, JSON-fallback tool calling, SSE streaming
 * Depends on: proxyUrl, types, systemProxy
 */

import { normalizeProxyUrl } from '@shared/proxyUrl'
import type {
  OrchestratorConfig,
  OrchestratorTestResult,
  OrchestratorToolCallMode
} from '@shared/types'
import { detectSystemProxy } from '../isolation/proxy/systemProxy'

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

export interface SseAccumulator {
  content: string
  finishReason: string | null
  toolCallMap: Map<number, { id: string; name: string; arguments: string }>
}

export function normalizeChatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (!trimmed) return 'https://api.openai.com/v1/chat/completions'
  if (/\/chat\/completions$/i.test(trimmed)) return trimmed
  return `${trimmed}/chat/completions`
}

export function normalizeModelsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (!trimmed) return 'https://api.openai.com/v1/models'
  const stripped = trimmed.replace(/\/chat\/completions$/i, '')
  if (/\/models$/i.test(stripped)) return stripped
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

function readEnvProxyForProtocol(protocol: string): string | undefined {
  const env = process.env
  const all = env.ALL_PROXY || env.all_proxy
  if (protocol === 'https:') {
    return env.HTTPS_PROXY || env.https_proxy || all
  }
  return env.HTTP_PROXY || env.http_proxy || all
}

export async function resolveOrchestratorProxyUrl(
  targetUrl: URL,
  proxyMode: OrchestratorConfig['proxyMode'],
  customProxyUrl?: string
): Promise<string | undefined> {
  if (proxyMode === 'direct') return undefined
  if (proxyMode === 'custom') {
    const trimmed = customProxyUrl?.trim()
    return trimmed ? (normalizeProxyUrl(trimmed) ?? trimmed) : undefined
  }

  // `system` mode: honor NO_PROXY and loopback addresses first
  const noProxy = process.env.NO_PROXY ?? process.env.no_proxy
  if (isLoopbackHost(targetUrl.hostname) || shouldBypassProxy(targetUrl.hostname, noProxy)) {
    return undefined
  }
  const envProxy = readEnvProxyForProtocol(targetUrl.protocol)?.trim()
  if (envProxy) {
    return normalizeProxyUrl(envProxy) ?? envProxy
  }

  // Fall back to OS / Electron system proxy resolution (e.g. Windows WinINet / Clash / v2rayN)
  try {
    const detected = await detectSystemProxy({ targetUrl: targetUrl.toString() })
    if (detected.detected && detected.proxyUrl) return detected.proxyUrl
  } catch {
    // Ignore detection errors and proceed directly
  }
  return undefined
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

function extractRawFallbackCalls(parsed: unknown): Array<{ name?: unknown; arguments?: unknown }> {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
  const obj = parsed as Record<string, unknown>
  if (Array.isArray(obj.tool_calls)) {
    return obj.tool_calls.filter(
      (entry): entry is { name?: unknown; arguments?: unknown } =>
        Boolean(entry) && typeof entry === 'object'
    )
  }
  if (obj.tool_call && typeof obj.tool_call === 'object') {
    return [obj.tool_call as { name?: unknown; arguments?: unknown }]
  }
  if (typeof obj.name === 'string' && 'arguments' in obj) {
    return [obj as { name?: unknown; arguments?: unknown }]
  }
  return []
}

function toValidFallbackCalls(
  rawCalls: ReadonlyArray<{ name?: unknown; arguments?: unknown }>
): OpenAiToolCall[] {
  const validCalls: OpenAiToolCall[] = []
  for (let i = 0; i < rawCalls.length; i++) {
    const item = rawCalls[i]!
    if (typeof item.name !== 'string' || !item.name.trim()) continue
    const argsStr =
      typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {})
    validCalls.push({
      id: `json_call_${Date.now()}_${i}`,
      type: 'function',
      function: { name: item.name.trim(), arguments: argsStr }
    })
  }
  return validCalls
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
      const validCalls = toValidFallbackCalls(extractRawFallbackCalls(parsed))
      if (validCalls.length > 0) {
        return { toolCalls: validCalls, cleanedContent: '' }
      }
    } catch {
      /* ignore invalid json blocks */
    }
  }

  return { toolCalls: [], cleanedContent: content }
}

export function normalizeMessagesForJsonFallback(
  messages: readonly OpenAiChatMessage[],
  tools: readonly OpenAiToolDefinition[]
): OpenAiChatMessage[] {
  const instruction = buildJsonFallbackInstruction(tools)
  const out: OpenAiChatMessage[] = []
  let injected = false

  for (const msg of messages) {
    if (msg.role === 'system' && !injected) {
      out.push({ role: 'system', content: `${msg.content ?? ''}\n\n${instruction}`.trim() })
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

function parseRawToolCallArray(
  rawToolCalls: unknown,
  requireNonEmptyName: boolean
): OpenAiToolCall[] {
  if (!Array.isArray(rawToolCalls)) return []
  const calls: OpenAiToolCall[] = []
  for (let i = 0; i < rawToolCalls.length; i++) {
    const tc = rawToolCalls[i] as Record<string, unknown>
    const fn = (tc.function ?? {}) as Record<string, unknown>
    if (typeof fn.name !== 'string') continue
    if (requireNonEmptyName && !fn.name.trim()) continue
    calls.push({
      id: typeof tc.id === 'string' && tc.id ? tc.id : `call_${Date.now()}_${i}`,
      type: 'function',
      function: {
        name: requireNonEmptyName ? fn.name.trim() : fn.name,
        arguments:
          typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {})
      }
    })
  }
  return calls
}

export function parseJsonCompletionResult(params: {
  parsed: Record<string, unknown>
  effectiveToolMode: OrchestratorToolCallMode
  hasTools: boolean
  requireNonEmptyToolName: boolean
}): ChatCompletionResult {
  const { parsed, effectiveToolMode, hasTools, requireNonEmptyToolName } = params
  const choices = Array.isArray(parsed.choices) ? parsed.choices : []
  const first = (choices[0] ?? {}) as Record<string, unknown>
  const msg = (first.message ?? {}) as Record<string, unknown>
  let content = typeof msg.content === 'string' ? msg.content : ''
  const finishReason = typeof first.finish_reason === 'string' ? first.finish_reason : null
  let toolCalls = parseRawToolCallArray(msg.tool_calls, requireNonEmptyToolName)

  if (toolCalls.length === 0 && effectiveToolMode === 'json_fallback' && hasTools) {
    const fallback = parseJsonFallbackToolCalls(content)
    if (fallback.toolCalls.length > 0) {
      toolCalls = fallback.toolCalls
      content = fallback.cleanedContent
    }
  }

  return { content, toolCalls, finishReason, raw: parsed }
}

function applyToolCallDeltaItems(
  rawItems: unknown[],
  acc: SseAccumulator,
  onDelta?: (event: StreamDeltaEvent) => void
): void {
  for (const item of rawItems) {
    if (!item || typeof item !== 'object') continue
    const tc = item as Record<string, unknown>
    const index = typeof tc.index === 'number' ? tc.index : 0
    const existing = acc.toolCallMap.get(index) ?? {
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
    acc.toolCallMap.set(index, existing)
    onDelta?.({
      toolCallDelta: { index, id: existing.id, name: nameDelta, argumentsDelta: argsDelta }
    })
  }
}

export function processSseDataLine(params: {
  rawLine: string
  acc: SseAccumulator
  effectiveToolMode: OrchestratorToolCallMode
  onDelta?: (event: StreamDeltaEvent) => void
}): void {
  const { rawLine, acc, effectiveToolMode, onDelta } = params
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
    acc.finishReason = first.finish_reason
  }
  const delta = (first.delta ?? {}) as Record<string, unknown>
  if (typeof delta.content === 'string' && delta.content.length > 0) {
    acc.content += delta.content
    if (effectiveToolMode !== 'json_fallback') {
      onDelta?.({ contentDelta: delta.content })
    }
  }
  if (Array.isArray(delta.tool_calls)) {
    applyToolCallDeltaItems(delta.tool_calls, acc, onDelta)
  }
}
