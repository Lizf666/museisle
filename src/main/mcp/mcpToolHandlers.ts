/**
 * MCP tool definitions and per-tool execution handlers for MuseIsle's local MCP server.
 *
 * Responsibility: build policy-filtered MCP tool schemas and execute each tool with VisibilityGuard and ApprovalGate enforcement
 * Features: MCP tool schema registry, team-scoped task delegation and direct messaging, task status/cancellation
 * Depends on: node:crypto, @modelcontextprotocol/sdk, types, memoryStore, dispatcherPort, orchestratorEngine, visibilityGuard, appStore, approvalGate
 */

import { randomUUID } from 'node:crypto'
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import type { McpRoutingPolicy, McpSettings, MuseAccount, TaskRecord } from '@shared/types'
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
import { type ApprovalGate, McpGateError } from './approvalGate'

export interface OrchestratedMcpJob {
  task: TaskRecord
  controller: AbortController
  promise: Promise<TaskRecord>
}

export interface McpToolExecutionContext {
  appStore: AppStore
  memoryStore: MemoryStore
  orchestratorEngine: OrchestratorEngine
  dispatcher: MuseDispatcherPort
  approvalGate: ApprovalGate
  delegatedJobs: Map<string, OrchestratedMcpJob>
}

interface ResolvedMcpCallContext extends McpToolExecutionContext {
  settings: McpSettings
  allAccounts: readonly MuseAccount[]
  args: Record<string, unknown>
  clientName?: string
}

const MAX_WAIT_SEC = 60
const DEFAULT_BRIEF_DAYS = 3
const MAX_BRIEF_DAYS = 14
const TASK_TITLE_MAX_LEN = 80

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
  return Math.min(MAX_WAIT_SEC, raw)
}

function readTrimmedStringArg(args: Record<string, unknown>, key: string): string {
  const val = args[key]
  return typeof val === 'string' ? val.trim() : ''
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

export function buildExposedMcpTools(policy: McpRoutingPolicy): Tool[] {
  const tools: Tool[] = [
    {
      name: 'list_muses',
      description:
        'List all visible team Muse accounts with their manual roleNote, live status, health, and recent activity.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false }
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
          task_id: { type: 'string', description: 'The task_id to cancel.' }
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
            description:
              'Optional short wait in seconds (0..60) before returning current task status.'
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
          muse_id: { type: 'string', description: 'Target team Muse account ID from list_muses.' },
          prompt: {
            type: 'string',
            description:
              'Exact chat message to submit directly in the Muse UI from the user’s first-person perspective (no relay/meta wrappers).'
          },
          title: { type: 'string', description: 'Optional short title for diary logging.' },
          wait_sec: {
            type: 'number',
            description:
              'Optional short wait in seconds (0..60) before returning current task status.'
          }
        },
        required: ['muse_id', 'prompt'],
        additionalProperties: false
      }
    })
  }

  return tools
}

function handleListMuses(ctx: ResolvedMcpCallContext): CallToolResult {
  const teamAccounts = filterTeamAccounts(ctx.allAccounts)
  const liveStates = ctx.dispatcher.getLiveStates()
  const items = teamAccounts.map((acc) => {
    const live = liveStates[acc.id]
    const archive = ctx.memoryStore.readMuseArchive(acc.id, ctx.allAccounts)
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

function handleGetWorkspaceBrief(ctx: ResolvedMcpCallContext): CallToolResult {
  const rawDays = ctx.args.days
  const days =
    typeof rawDays === 'number' && Number.isFinite(rawDays) ? rawDays : DEFAULT_BRIEF_DAYS
  const brief = ctx.memoryStore.getWorkspaceBrief(days, ctx.allAccounts)
  return textToolResult({ days: Math.max(1, Math.min(MAX_BRIEF_DAYS, Math.round(days))), brief })
}

async function handleDelegateTask(ctx: ResolvedMcpCallContext): Promise<CallToolResult> {
  if (!isDelegateEnabled(ctx.settings.routingPolicy)) {
    return textToolResult(
      {
        error: `Tool "delegate_task" is disabled under routingPolicy="${ctx.settings.routingPolicy}".`
      },
      true
    )
  }
  const goal = readTrimmedStringArg(ctx.args, 'goal')
  if (!goal) return textToolResult({ error: 'goal is required' }, true)

  await ctx.approvalGate.authorizeWrite({
    toolName: 'delegate_task',
    clientName: ctx.clientName,
    prompt: goal,
    settings: ctx.settings
  })

  const waitSec = clampWaitSec(ctx.args.wait_sec)
  const taskId = `mcp_orch_${randomUUID().slice(0, 12)}`
  const now = Date.now()
  const initialTask: TaskRecord = {
    id: taskId,
    source: 'mcp_delegate',
    accountId: null,
    title: goal.slice(0, TASK_TITLE_MAX_LEN),
    prompt: goal,
    status: 'running',
    createdAt: now,
    startedAt: now,
    updatedAt: now
  }
  await ctx.appStore.upsertTask(initialTask)

  const controller = new AbortController()
  const job: OrchestratedMcpJob = {
    task: initialTask,
    controller,
    promise: Promise.resolve(initialTask)
  }

  job.promise = ctx.orchestratorEngine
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
      await ctx.appStore.upsertTask(completed)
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
      await ctx.appStore.upsertTask(failed)
      return failed
    })

  ctx.delegatedJobs.set(taskId, job)
  const maybeFinished = await waitUpTo(job.promise, waitSec * 1000)
  const snapshot = maybeFinished ?? job.task
  return textToolResult({
    task_id: snapshot.id,
    status: snapshot.status,
    resultText: snapshot.resultText,
    error: snapshot.error
  })
}

async function handleSendToMuse(ctx: ResolvedMcpCallContext): Promise<CallToolResult> {
  if (!isDirectEnabled(ctx.settings.routingPolicy)) {
    return textToolResult(
      {
        error: `Tool "send_to_muse" is disabled under routingPolicy="${ctx.settings.routingPolicy}".`
      },
      true
    )
  }
  const museId = readTrimmedStringArg(ctx.args, 'muse_id')
  const prompt = readTrimmedStringArg(ctx.args, 'prompt')
  const title = readTrimmedStringArg(ctx.args, 'title') || undefined
  if (!prompt) return textToolResult({ error: 'prompt is required' }, true)

  // Anti-enumeration check BEFORE approval or rate limits:
  // Missing ID and `standalone` account MUST return the exact same uniform error.
  const target: MuseAccount = assertTeamAccount(ctx.allAccounts, museId)

  await ctx.approvalGate.authorizeWrite({
    toolName: 'send_to_muse',
    clientName: ctx.clientName,
    accountId: target.id,
    accountName: target.name,
    prompt,
    settings: ctx.settings
  })

  const task = await ctx.dispatcher.dispatchToMuse({
    accountId: target.id,
    prompt,
    source: 'mcp_direct',
    title: title || prompt.slice(0, TASK_TITLE_MAX_LEN)
  })

  // Background Track A memory logging when the dispatched task finishes
  const waitPromise = ctx.dispatcher.waitForTask(task.id).then((finished) => {
    const latestAccount = ctx.appStore.getAccount(target.id)
    if (latestAccount) {
      ctx.memoryStore.recordDispatchedTask(finished, latestAccount)
    }
    return finished
  })
  // Prevent unhandled rejection when caller does not wait
  void waitPromise.catch(() => undefined)

  const waitSec = clampWaitSec(ctx.args.wait_sec)
  const maybeFinished = await waitUpTo(waitPromise, waitSec * 1000)
  const snapshot = maybeFinished ?? ctx.dispatcher.getTask(task.id) ?? task
  return textToolResult({
    task_id: snapshot.id,
    muse_id: target.id,
    muse_name: target.name,
    status: snapshot.status,
    resultText: snapshot.resultText,
    error: snapshot.error
  })
}

function handleGetTaskResult(ctx: ResolvedMcpCallContext): CallToolResult {
  const taskId = readTrimmedStringArg(ctx.args, 'task_id')
  if (!taskId) return textToolResult({ error: 'task_id is required' }, true)

  const delegated = ctx.delegatedJobs.get(taskId)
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

  const task = ctx.dispatcher.getTask(taskId) ?? ctx.appStore.getTask(taskId)
  if (!task) return textToolResult({ error: 'Task not found' }, true)
  if (task.accountId) assertTeamAccount(ctx.allAccounts, task.accountId)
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

async function handleCancelTask(ctx: ResolvedMcpCallContext): Promise<CallToolResult> {
  const taskId = readTrimmedStringArg(ctx.args, 'task_id')
  if (!taskId) return textToolResult({ error: 'task_id is required' }, true)

  const delegated = ctx.delegatedJobs.get(taskId)
  if (delegated) {
    delegated.controller.abort()
    const cancelled: TaskRecord = {
      ...delegated.task,
      status: 'cancelled',
      completedAt: Date.now(),
      updatedAt: Date.now()
    }
    delegated.task = cancelled
    await ctx.appStore.upsertTask(cancelled)
    return textToolResult({ task_id: cancelled.id, status: cancelled.status })
  }

  const existing = ctx.dispatcher.getTask(taskId)
  if (existing?.accountId) assertTeamAccount(ctx.allAccounts, existing.accountId)
  const cancelled = await ctx.dispatcher.cancelTask(taskId)
  if (!cancelled) return textToolResult({ error: 'Task not found' }, true)
  return textToolResult({ task_id: cancelled.id, status: cancelled.status })
}

// A Map, not a plain object: names come from the client, and `constructor` would resolve to an
// inherited function that hands back the whole call context.
const MCP_TOOL_HANDLERS = new Map<
  string,
  (ctx: ResolvedMcpCallContext) => CallToolResult | Promise<CallToolResult>
>([
  ['list_muses', handleListMuses],
  ['get_workspace_brief', handleGetWorkspaceBrief],
  ['delegate_task', handleDelegateTask],
  ['send_to_muse', handleSendToMuse],
  ['get_task_result', handleGetTaskResult],
  ['cancel_task', handleCancelTask]
])

export async function executeMcpToolCall(
  baseCtx: McpToolExecutionContext,
  name: string,
  args: Record<string, unknown>,
  clientName?: string
): Promise<CallToolResult> {
  const settings = baseCtx.appStore.getMcpSettings()
  const allAccounts = baseCtx.appStore.listAccounts()

  try {
    const handler = MCP_TOOL_HANDLERS.get(name)
    if (!handler) {
      return textToolResult({ error: `Unknown tool: ${name}` }, true)
    }
    return await handler({ ...baseCtx, settings, allAccounts, args, clientName })
  } catch (err) {
    if (err instanceof AccountNotFoundError) {
      return textToolResult({ error: UNIFORM_NOT_FOUND_MESSAGE }, true)
    }
    if (err instanceof McpGateError) {
      return textToolResult({ error: err.message, code: err.code }, true)
    }
    return textToolResult({ error: err instanceof Error ? err.message : String(err) }, true)
  }
}
