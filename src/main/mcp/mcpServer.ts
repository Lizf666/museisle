/**
 * Local loopback MCP Server for MuseIsle (127.0.0.1 + Bearer Token + Approval Gate).
 *
 * Responsibility: bind loopback Streamable HTTP transport, enforce Bearer auth, manage token lifecycle and client snippets, and delegate tool calls
 * Features: local MCP server, Bearer token auth/rotation, Claude Code & Codex config snippets, approval gate bridge
 * Depends on: node:crypto, node:http, @modelcontextprotocol/sdk, ipc, types, memoryStore, dispatcherPort, orchestratorEngine, appStore, secretStore, approvalGate, mcpToolHandlers
 */

import { randomBytes, timingSafeEqual } from 'node:crypto'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool
} from '@modelcontextprotocol/sdk/types.js'
import type { McpClientSnippets, McpServerStatus } from '@shared/ipc'
import type { McpApprovalDecision, McpApprovalRequest } from '@shared/types'
import type { MemoryStore } from '../memory/memoryStore'
import type { MuseDispatcherPort } from '../orchestrator/dispatcherPort'
import type { OrchestratorEngine } from '../orchestrator/orchestratorEngine'
import type { AppStore } from '../store/appStore'
import type { SecretStore } from '../store/secretStore'
import { ApprovalGate } from './approvalGate'
import {
  buildExposedMcpTools,
  executeMcpToolCall,
  type OrchestratedMcpJob
} from './mcpToolHandlers'

export interface MuseIsleMcpServerDependencies {
  appStore: AppStore
  secretStore: SecretStore
  memoryStore: MemoryStore
  orchestratorEngine: OrchestratorEngine
  dispatcher: MuseDispatcherPort
  approvalGate?: ApprovalGate
  onStatusChanged?: (status: McpServerStatus) => void
  onApprovalRequested?: (request: McpApprovalRequest) => void
}

const MAX_BODY_BYTES = 1024 * 1024 // 1 MiB
const TOKEN_PREVIEW_MIN_LENGTH = 10

function constantTimeTokenMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function makeTokenPreview(token: string | null): string | undefined {
  if (!token) return undefined
  if (token.length <= TOKEN_PREVIEW_MIN_LENGTH) return '••••••••'
  return `${token.slice(0, 6)}…${token.slice(-4)}`
}

function generateBearerToken(): string {
  return `mi_${randomBytes(32).toString('hex')}`
}

function sendJsonResponse(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>
): void {
  res.writeHead(statusCode, { 'Content-Type': 'application/json', ...extraHeaders })
  res.end(JSON.stringify(body))
}

export class MuseIsleMcpServer {
  private readonly appStore: AppStore
  private readonly secretStore: SecretStore
  private readonly memoryStore: MemoryStore
  private readonly orchestratorEngine: OrchestratorEngine
  private readonly dispatcher: MuseDispatcherPort
  private readonly approvalGate: ApprovalGate
  private readonly onStatusChanged?: (status: McpServerStatus) => void

  private httpServer: http.Server | null = null
  private listeningPort: number | null = null
  private cachedToken: string | null = null
  private lastError?: string
  private readonly delegatedJobs = new Map<string, OrchestratedMcpJob>()

  constructor(deps: MuseIsleMcpServerDependencies) {
    this.appStore = deps.appStore
    this.secretStore = deps.secretStore
    this.memoryStore = deps.memoryStore
    this.orchestratorEngine = deps.orchestratorEngine
    this.dispatcher = deps.dispatcher
    this.onStatusChanged = deps.onStatusChanged
    this.approvalGate =
      deps.approvalGate ??
      new ApprovalGate({
        onApprovalRequested: (req) => {
          deps.onApprovalRequested?.(req)
          this.emitStatus()
        }
      })
  }

  async ensureBearerToken(): Promise<string> {
    if (this.cachedToken) return this.cachedToken
    const ref = this.appStore.getMcpSettings().bearerTokenRef
    const existing = await this.secretStore.getSecret(ref)
    if (existing && existing.trim()) {
      this.cachedToken = existing.trim()
      return this.cachedToken
    }
    const fresh = generateBearerToken()
    await this.secretStore.setSecret(ref, fresh)
    this.cachedToken = fresh
    return fresh
  }

  async rotateToken(): Promise<{ token: string; tokenPreview: string }> {
    const ref = this.appStore.getMcpSettings().bearerTokenRef
    const fresh = generateBearerToken()
    await this.secretStore.setSecret(ref, fresh)
    this.cachedToken = fresh
    this.emitStatus()
    return { token: fresh, tokenPreview: makeTokenPreview(fresh) ?? '••••••••' }
  }

  async start(portOverride?: number): Promise<McpServerStatus> {
    if (this.httpServer) return this.getStatus()
    await this.ensureBearerToken()
    const settings = this.appStore.getMcpSettings()
    const targetPort = portOverride !== undefined ? portOverride : settings.port

    const server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res)
    })

    await new Promise<void>((resolve, reject) => {
      server.once('error', (err) => {
        this.lastError = err.message
        reject(err)
      })
      server.listen(targetPort, '127.0.0.1', () => {
        const addr = server.address()
        this.listeningPort = addr && typeof addr === 'object' ? addr.port : targetPort
        this.httpServer = server
        this.lastError = undefined
        resolve()
      })
    })

    const status = this.getStatus()
    this.emitStatus()
    return status
  }

  async stop(): Promise<McpServerStatus> {
    this.approvalGate.dispose()
    for (const job of this.delegatedJobs.values()) {
      job.controller.abort()
    }

    const server = this.httpServer
    this.httpServer = null
    this.listeningPort = null

    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    }

    const status = this.getStatus()
    this.emitStatus()
    return status
  }

  getStatus(): McpServerStatus {
    const settings = this.appStore.getMcpSettings()
    const port = this.listeningPort ?? settings.port
    const running = Boolean(this.httpServer)
    const hasToken =
      Boolean(this.cachedToken) || this.secretStore.hasSecret(settings.bearerTokenRef)
    return {
      running,
      host: '127.0.0.1',
      port,
      endpointUrl: `http://127.0.0.1:${port}/mcp`,
      routingPolicy: settings.routingPolicy,
      approvalMode: settings.approvalMode,
      hasToken,
      tokenPreview: makeTokenPreview(this.cachedToken),
      pendingApprovals: this.approvalGate.getPendingCount(),
      lastError: this.lastError
    }
  }

  private emitStatus(): void {
    this.onStatusChanged?.(this.getStatus())
  }

  listApprovals(): McpApprovalRequest[] {
    return this.approvalGate.listApprovals()
  }

  resolveApproval(
    approvalId: string,
    decision: Extract<McpApprovalDecision, 'approved' | 'denied'>
  ): McpApprovalRequest | null {
    const resolved = this.approvalGate.resolveApproval(approvalId, decision)
    this.emitStatus()
    return resolved
  }

  async generateClientSnippets(): Promise<McpClientSnippets> {
    const token = await this.ensureBearerToken()
    const httpEndpoint = this.getStatus().endpointUrl

    const claudeCode = [
      '# Option 1: Claude Code CLI (Streamable HTTP)',
      `claude mcp add --transport http museisle ${httpEndpoint} --header "Authorization: Bearer ${token}"`,
      '',
      '# Option 2: .mcp.json',
      JSON.stringify(
        {
          mcpServers: {
            museisle: {
              type: 'http',
              url: httpEndpoint,
              headers: { Authorization: `Bearer ${token}` }
            }
          }
        },
        null,
        2
      )
    ].join('\n')

    const codex = [
      '# ~/.codex/config.toml (Streamable HTTP)',
      '[mcp_servers.museisle]',
      `url = "${httpEndpoint}"`,
      'bearer_token_env_var = "MUSEISLE_MCP_TOKEN"',
      '',
      '# Or inline header (if your Codex version supports http_headers):',
      '# [mcp_servers.museisle.http_headers]',
      `# Authorization = "Bearer ${token}"`,
      '',
      `# Set in shell: $env:MUSEISLE_MCP_TOKEN = "${token}"`
    ].join('\n')

    return { claudeCode, codex, httpEndpoint, token }
  }

  private async readJsonBody(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = []
    let total = 0
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.length
      if (total > MAX_BODY_BYTES) throw new Error('Request payload too large')
      chunks.push(buf)
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim()
    return raw ? (JSON.parse(raw) as unknown) : undefined
  }

  private async gateHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const urlPath = (req.url ?? '/').split('?')[0] ?? '/'
    if (urlPath === '/health' && req.method === 'GET') {
      sendJsonResponse(res, 200, { ok: true, service: 'museisle-mcp' })
      return false
    }
    if (urlPath !== '/mcp') {
      sendJsonResponse(res, 404, { error: 'Not found' })
      return false
    }

    // Strict Bearer Token Authentication (fail-closed)
    const expectedToken = await this.ensureBearerToken()
    const match = /^Bearer\s+(.+)$/i.exec((req.headers.authorization ?? '').trim())
    const providedToken = match?.[1]?.trim() ?? ''
    if (!providedToken || !constantTimeTokenMatch(providedToken, expectedToken)) {
      sendJsonResponse(
        res,
        401,
        { error: 'Unauthorized' },
        { 'WWW-Authenticate': 'Bearer realm="MuseIsle MCP"' }
      )
      return false
    }

    if (req.method === 'DELETE' || req.method === 'GET') {
      // Stateless Streamable HTTP server only serves POST JSON-RPC calls
      sendJsonResponse(res, 405, { error: 'Method not allowed; use POST /mcp' }, { Allow: 'POST' })
      return false
    }
    if (req.method !== 'POST') {
      sendJsonResponse(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' })
      return false
    }
    return true
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!(await this.gateHttpRequest(req, res))) return

    let parsedBody: unknown
    try {
      parsedBody = await this.readJsonBody(req)
    } catch (err) {
      sendJsonResponse(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32700,
          message: err instanceof Error ? err.message : 'Invalid JSON payload'
        }
      })
      return
    }

    const clientName =
      typeof req.headers['x-mcp-client'] === 'string' ? req.headers['x-mcp-client'] : undefined
    const mcpServer = this.createProtocolServer(clientName)
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true
    })

    try {
      await mcpServer.connect(transport)
      await transport.handleRequest(req, res, parsedBody)
    } catch (err) {
      if (!res.headersSent) {
        sendJsonResponse(res, 500, {
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : 'Internal MCP error'
          }
        })
      }
    } finally {
      await transport.close().catch(() => undefined)
      await mcpServer.close().catch(() => undefined)
    }
  }

  getExposedToolDefinitions(): Tool[] {
    return buildExposedMcpTools(this.appStore.getMcpSettings().routingPolicy)
  }

  private createProtocolServer(clientName?: string): Server {
    const server = new Server(
      { name: 'museisle-mcp', version: '0.1.0' },
      { capabilities: { tools: {} } }
    )

    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: this.getExposedToolDefinitions()
    }))

    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const args = (request.params.arguments ?? {}) as Record<string, unknown>
      return await executeMcpToolCall(
        {
          appStore: this.appStore,
          memoryStore: this.memoryStore,
          orchestratorEngine: this.orchestratorEngine,
          dispatcher: this.dispatcher,
          approvalGate: this.approvalGate,
          delegatedJobs: this.delegatedJobs
        },
        request.params.name,
        args,
        clientName
      )
    })

    return server
  }
}
