/**
 * Local loopback MCP Server for MuseIsle (127.0.0.1 + Bearer Token + Approval Gate).
 *
 * Bridges external coding agents (Claude Code, Codex, etc.) into MuseIsle with:
 * - Strict loopback-only binding (`127.0.0.1:<port>`)
 * - 256-bit Bearer Token encrypted via `SecretStore` (constant-time verification + rotation)
 * - Dynamic routing policy (`both` default | `orchestrator_only` | `direct_only`)
 * - Hard `VisibilityGuard` airgap: `standalone` accounts never appear in `list_muses` and
 *   direct calls with a `standalone` ID return uniform `Account not found`
 * - Desktop approval gate (`prompt_every_write` | `allow_authorized` | `read_only`) + rate limits
 */

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool
} from '@modelcontextprotocol/sdk/types.js'
import type { McpClientSnippets, McpServerStatus } from '@shared/ipc'
import type {
  McpApprovalDecision,
  McpApprovalRequest,
  McpRoutingPolicy,
  MuseAccount,
  TaskRecord
} from '@shared/types'
import type { MemoryStore } from '../memory/memoryStore'
import type { MuseDispatcherPort } from '../orchestrator/dispatcherPort'
import type { OrchestratorEngine } from '../orchestrator/orchestratorEngine'
import {
  AccountNotFoundError,
  assertTeamAccount,
  filterTeamAccounts,
  UNIFORM_NOT_FOUND_MESSAGE
} from '../security/visibilityGuard'
import type { AppStore } from '../store/appStore'
import type { SecretStore } from '../store/secretStore'
import { ApprovalGate, McpGateError } from './approvalGate'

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

interface OrchestratedMcpJob {
  task: TaskRecord
  controller: AbortController
  promise: Promise<TaskRecord>
}

const MAX_BODY_BYTES = 1024 * 1024 // 1 MiB

function constantTimeTokenMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function makeTokenPreview(token: string | null): string | undefined {
  if (!token) return undefined
  if (token.length <= 10) return '••••••••'
  return `${token.slice(0, 6)}…${token.slice(-4)}`
}

function generateBearerToken(): string {
  return `mi_${randomBytes(32).toString('hex')}`
}

function isDelegateEnabled(policy: McpRoutingPolicy): boolean {
  return policy === 'both' || policy === 'orchestrator_only'
}

function isDirectEnabled(policy: McpRoutingPolicy): boolean {
  return policy === 'both' || policy === 'direct_only'
}

function textToolResult(payload: unknown, isError = false): CallToolResult {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2)
  return {
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {})
  }
}

function clampWaitSec(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 0
  return Math.min(60, raw)
}

async function waitUpTo<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  if (timeoutMs <= 0) return undefined
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs)
        if (typeof timer.unref === 'function') timer.unref()
      })
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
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

  // ---------------------------------------------------------------------------
  // Token Lifecycle (encrypted in SecretStore)
  // ---------------------------------------------------------------------------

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
    return {
      token: fresh,
      tokenPreview: makeTokenPreview(fresh) ?? '••••••••'
    }
  }

  // ---------------------------------------------------------------------------
  // Server Lifecycle (127.0.0.1 loopback only)
  // ---------------------------------------------------------------------------

  async start(portOverride?: number): Promise<McpServerStatus> {
    if (this.httpServer) {
      return this.getStatus()
    }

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
        this.listeningPort =
          addr && typeof addr === 'object' ? addr.port : targetPort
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

  // ---------------------------------------------------------------------------
  // Approval Queue Bridge
  // ---------------------------------------------------------------------------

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

  // ---------------------------------------------------------------------------
  // Client Config Snippets (Claude Code & Codex)
  // ---------------------------------------------------------------------------

  async generateClientSnippets(): Promise<McpClientSnippets> {
    const token = await this.ensureBearerToken()
    const status = this.getStatus()
    const httpEndpoint = status.endpointUrl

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
              headers: {
                Authorization: `Bearer ${token}`
              }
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

    return {
      claudeCode,
      codex,
      httpEndpoint,
      token
    }
  }

  // ---------------------------------------------------------------------------
  // HTTP Handler (Loopback + Bearer Auth + Stateless Streamable HTTP MCP)
  // ---------------------------------------------------------------------------

  private async readJsonBody(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = []
    let total = 0
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.length
      if (total > MAX_BODY_BYTES) {
        throw new Error('Request payload too large')
      }
      chunks.push(buf)
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim()
    if (!raw) return undefined
    return JSON.parse(raw) as unknown
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const urlPath = (req.url ?? '/').split('?')[0] ?? '/'

    if (urlPath === '/health' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, service: 'museisle-mcp' }))
      return
    }

    if (urlPath !== '/mcp') {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Not found' }))
      return
    }

    // Strict Bearer Token Authentication (fail-closed)
    const expectedToken = await this.ensureBearerToken()
    const authHeader = req.headers.authorization ?? ''
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim())
    const providedToken = match?.[1]?.trim() ?? ''
    if (!providedToken || !constantTimeTokenMatch(providedToken, expectedToken)) {
      res.writeHead(401, {
        'Content-Type': 'application/json',
        'WWW-Authenticate': 'Bearer realm="MuseIsle MCP"'
      })
      res.end(JSON.stringify({ error: 'Unauthorized' }))
      return
    }

    if (req.method === 'DELETE' || req.method === 'GET') {
      // Stateless Streamable HTTP server only serves POST JSON-RPC calls
      res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'POST' })
      res.end(JSON.stringify({ error: 'Method not allowed; use POST /mcp' }))
      return
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'POST' })
      res.end(JSON.stringify({ error: 'Method not allowed' }))
      return
    }

    let parsedBody: unknown
    try {
      parsedBody = await this.readJsonBody(req)
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32700,
            message: err instanceof Error ? err.message : 'Invalid JSON payload'
          }
        })
      )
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
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: {
              code: -32603,
              message: err instanceof Error ? err.message : 'Internal MCP error'
            }
          })
        )
      }
    } finally {
      await transport.close().catch(() => undefined)
      await mcpServer.close().catch(() => undefined)
    }
  }

  // ---------------------------------------------------------------------------
  // MCP Tool Definitions & Handlers
  // ---------------------------------------------------------------------------

  getExposedToolDefinitions(): Tool[] {
    const policy = this.appStore.getMcpSettings().routingPolicy
    const tools: Tool[] = [
      {
        name: 'list_muses',
        description:
          'List all visible team Muse accounts with their manual roleNote, live status, health, and recent activity.',
        inputSchema: {
          type: 'object',
          properties: {},
          additionalProperties: false
        }
      },
      {
        name: 'get_workspace_brief',
        description:
          'Read MuseIsle long-term MEMORY.md and recent daily diary summaries to align with current team context.',
        inputSchema: {
          type: 'object',
          properties: {
            days: {
              type: 'number',
              description: 'Number of recent days of diaries to include (1..14, default 3).'
            }
          },
          additionalProperties: false
        }
      },
      {
        name: 'get_task_result',
        description:
          'Query real-time status and output of a task previously created by delegate_task or send_to_muse.',
        inputSchema: {
          type: 'object',
          properties: {
            task_id: {
              type: 'string',
              description: 'The task_id returned by delegate_task or send_to_muse.'
            }
          },
          required: ['task_id'],
          additionalProperties: false
        }
      },
      {
        name: 'cancel_task',
        description: 'Cancel a queued or running externally dispatched task.',
        inputSchema: {
          type: 'object',
          properties: {
            task_id: {
              type: 'string',
              description: 'The task_id to cancel.'
            }
          },
          required: ['task_id'],
          additionalProperties: false
        }
      }
    ]

    if (isDelegateEnabled(policy)) {
      tools.push({
        name: 'delegate_task',
        description:
          'Submit a high-level goal to MuseIsle built-in Orchestrator, which selects/coordinates team Muse(s) and synthesizes results.',
        inputSchema: {
          type: 'object',
          properties: {
            goal: {
              type: 'string',
              description: 'High-level goal or instructions for the Orchestrator.'
            },
            wait_sec: {
              type: 'number',
              description: 'Optional short wait in seconds (0..60) before returning current task status.'
            }
          },
          required: ['goal'],
          additionalProperties: false
        }
      })
    }

    if (isDirectEnabled(policy)) {
      tools.push({
        name: 'send_to_muse',
        description:
          'Directly send a chat message to a specific team Muse account by muse_id (bypasses Orchestrator LLM). The `prompt` is typed verbatim into the Muse chat box as a direct message from the user.',
        inputSchema: {
          type: 'object',
          properties: {
            muse_id: {
              type: 'string',
              description: 'Target team Muse account ID from list_muses.'
            },
            prompt: {
              type: 'string',
              description:
                'Exact chat message to submit directly in the Muse UI from the user’s first-person perspective (no relay/meta wrappers).'
            },
            title: {
              type: 'string',
              description: 'Optional short title for diary logging.'
            },
            wait_sec: {
              type: 'number',
              description: 'Optional short wait in seconds (0..60) before returning current task status.'
            }
          },
          required: ['muse_id', 'prompt'],
          additionalProperties: false
        }
      })
    }

    return tools
  }

  private createProtocolServer(clientName?: string): Server {
    const server = new Server(
      {
        name: 'museisle-mcp',
        version: '0.1.0'
      },
      {
        capabilities: {
          tools: {}
        }
      }
    )

    server.setRequestHandler(ListToolsRequestSchema, async () => {
      return {
        tools: this.getExposedToolDefinitions()
      }
    })

    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const name = request.params.name
      const args = (request.params.arguments ?? {}) as Record<string, unknown>
      return await this.executeMcpTool(name, args, clientName)
    })

    return server
  }

  private async executeMcpTool(
    name: string,
    args: Record<string, unknown>,
    clientName?: string
  ): Promise<CallToolResult> {
    const settings = this.appStore.getMcpSettings()
    const allAccounts = this.appStore.listAccounts()

    try {
      switch (name) {
        case 'list_muses': {
          const teamAccounts = filterTeamAccounts(allAccounts)
          const liveStates = this.dispatcher.getLiveStates()
          const items = teamAccounts.map((acc) => {
            const live = liveStates[acc.id]
            const archive = this.memoryStore.readMuseArchive(acc.id, allAccounts)
            const lastActivity = archive
              .split(/\r?\n/)
              .filter((line) => line.trim().startsWith('- ['))
              .slice(-1)[0]
            return {
              id: acc.id,
              name: acc.name,
              roleNote: acc.roleNote,
              health: acc.health,
              liveState: live?.liveState ?? 'offline',
              sessionTitle: live?.sessionTitle,
              queuedCount: live?.queuedCount ?? 0,
              recentActivity: lastActivity?.replace(/<!--\s*account:[^>]+\s*-->/g, '').trim()
            }
          })
          return textToolResult({ count: items.length, muses: items })
        }

        case 'get_workspace_brief': {
          const days =
            typeof args.days === 'number' && Number.isFinite(args.days) ? args.days : 3
          const brief = this.memoryStore.getWorkspaceBrief(days, allAccounts)
          return textToolResult({ days: Math.max(1, Math.min(14, Math.round(days))), brief })
        }

        case 'delegate_task': {
          if (!isDelegateEnabled(settings.routingPolicy)) {
            return textToolResult(
              {
                error: `Tool "delegate_task" is disabled under routingPolicy="${settings.routingPolicy}".`
              },
              true
            )
          }
          const goal = typeof args.goal === 'string' ? args.goal.trim() : ''
          if (!goal) {
            return textToolResult({ error: 'goal is required' }, true)
          }

          await this.approvalGate.authorizeWrite({
            toolName: 'delegate_task',
            clientName,
            prompt: goal,
            settings
          })

          const waitSec = clampWaitSec(args.wait_sec)
          const taskId = `mcp_orch_${randomUUID().slice(0, 12)}`
          const now = Date.now()
          const initialTask: TaskRecord = {
            id: taskId,
            source: 'mcp_delegate',
            accountId: null,
            title: goal.slice(0, 80),
            prompt: goal,
            status: 'running',
            createdAt: now,
            startedAt: now,
            updatedAt: now
          }
          await this.appStore.upsertTask(initialTask)

          const controller = new AbortController()
          const job: OrchestratedMcpJob = {
            task: initialTask,
            controller,
            promise: Promise.resolve(initialTask)
          }

          job.promise = this.orchestratorEngine
            .runDelegatedGoal(goal, {
              sessionId: `mcp:${taskId}`,
              persistHistory: false,
              source: 'mcp_delegate',
              parentTaskId: taskId,
              signal: controller.signal
            })
            .then(async (res) => {
              const completed: TaskRecord = {
                ...job.task,
                status: 'completed',
                resultText: res.message.content,
                completedAt: Date.now(),
                updatedAt: Date.now()
              }
              job.task = completed
              await this.appStore.upsertTask(completed)
              return completed
            })
            .catch(async (err) => {
              const failed: TaskRecord = {
                ...job.task,
                status: controller.signal.aborted ? 'cancelled' : 'failed',
                error: err instanceof Error ? err.message : String(err),
                completedAt: Date.now(),
                updatedAt: Date.now()
              }
              job.task = failed
              await this.appStore.upsertTask(failed)
              return failed
            })

          this.delegatedJobs.set(taskId, job)

          const maybeFinished = await waitUpTo(job.promise, waitSec * 1000)
          const snapshot = maybeFinished ?? job.task
          return textToolResult({
            task_id: snapshot.id,
            status: snapshot.status,
            resultText: snapshot.resultText,
            error: snapshot.error
          })
        }

        case 'send_to_muse': {
          if (!isDirectEnabled(settings.routingPolicy)) {
            return textToolResult(
              {
                error: `Tool "send_to_muse" is disabled under routingPolicy="${settings.routingPolicy}".`
              },
              true
            )
          }
          const museId = typeof args.muse_id === 'string' ? args.muse_id.trim() : ''
          const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
          const title = typeof args.title === 'string' ? args.title.trim() : undefined
          if (!prompt) {
            return textToolResult({ error: 'prompt is required' }, true)
          }

          // Anti-enumeration check BEFORE approval or rate limits:
          // Missing ID and `standalone` account MUST return the exact same uniform error.
          const target: MuseAccount = assertTeamAccount(allAccounts, museId)

          await this.approvalGate.authorizeWrite({
            toolName: 'send_to_muse',
            clientName,
            accountId: target.id,
            accountName: target.name,
            prompt,
            settings
          })

          const task = await this.dispatcher.dispatchToMuse({
            accountId: target.id,
            prompt,
            source: 'mcp_direct',
            title: title || prompt.slice(0, 80)
          })

          // Background Track A memory logging when the dispatched task finishes
          const waitPromise = this.dispatcher.waitForTask(task.id).then((finished) => {
            const latestAccount = this.appStore.getAccount(target.id)
            if (latestAccount) {
              this.memoryStore.recordDispatchedTask(finished, latestAccount)
            }
            return finished
          })
          // Prevent unhandled rejection when caller does not wait
          void waitPromise.catch(() => undefined)

          const waitSec = clampWaitSec(args.wait_sec)
          const maybeFinished = await waitUpTo(waitPromise, waitSec * 1000)
          const snapshot = maybeFinished ?? this.dispatcher.getTask(task.id) ?? task
          return textToolResult({
            task_id: snapshot.id,
            muse_id: target.id,
            muse_name: target.name,
            status: snapshot.status,
            resultText: snapshot.resultText,
            error: snapshot.error
          })
        }

        case 'get_task_result': {
          const taskId = typeof args.task_id === 'string' ? args.task_id.trim() : ''
          if (!taskId) {
            return textToolResult({ error: 'task_id is required' }, true)
          }

          const delegated = this.delegatedJobs.get(taskId)
          if (delegated) {
            const t = delegated.task
            return textToolResult({
              task_id: t.id,
              source: t.source,
              status: t.status,
              resultText: t.resultText,
              error: t.error,
              createdAt: t.createdAt,
              completedAt: t.completedAt
            })
          }

          const task = this.dispatcher.getTask(taskId) ?? this.appStore.getTask(taskId)
          if (!task) {
            return textToolResult({ error: 'Task not found' }, true)
          }
          if (task.accountId) {
            assertTeamAccount(allAccounts, task.accountId)
          }
          return textToolResult({
            task_id: task.id,
            source: task.source,
            muse_id: task.accountId,
            status: task.status,
            resultText: task.resultText,
            artifactsSummary: task.artifactsSummary,
            error: task.error,
            createdAt: task.createdAt,
            completedAt: task.completedAt
          })
        }

        case 'cancel_task': {
          const taskId = typeof args.task_id === 'string' ? args.task_id.trim() : ''
          if (!taskId) {
            return textToolResult({ error: 'task_id is required' }, true)
          }

          const delegated = this.delegatedJobs.get(taskId)
          if (delegated) {
            delegated.controller.abort()
            const cancelled: TaskRecord = {
              ...delegated.task,
              status: 'cancelled',
              completedAt: Date.now(),
              updatedAt: Date.now()
            }
            delegated.task = cancelled
            await this.appStore.upsertTask(cancelled)
            return textToolResult({
              task_id: cancelled.id,
              status: cancelled.status
            })
          }

          const existing = this.dispatcher.getTask(taskId)
          if (existing?.accountId) {
            assertTeamAccount(allAccounts, existing.accountId)
          }
          const cancelled = await this.dispatcher.cancelTask(taskId)
          if (!cancelled) {
            return textToolResult({ error: 'Task not found' }, true)
          }
          return textToolResult({
            task_id: cancelled.id,
            status: cancelled.status
          })
        }

        default:
          return textToolResult({ error: `Unknown tool: ${name}` }, true)
      }
    } catch (err) {
      if (err instanceof AccountNotFoundError) {
        return textToolResult({ error: UNIFORM_NOT_FOUND_MESSAGE }, true)
      }
      if (err instanceof McpGateError) {
        return textToolResult({ error: err.message, code: err.code }, true)
      }
      return textToolResult(
        { error: err instanceof Error ? err.message : String(err) },
        true
      )
    }
  }
}
