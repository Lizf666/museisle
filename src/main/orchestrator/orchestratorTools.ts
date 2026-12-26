/**
 * Orchestrator tool schemas, system prompt, and tool execution handlers.
 *
 * Responsibility: define pure-dispatcher tool schemas/prompt and execute team-scoped tools with strict `VisibilityGuard` enforcement
 * Features: orchestrator tool calls, team Muse delegation, memory/diary tools
 * Depends on: types, memoryStore, visibilityGuard, appStore, dispatcherPort, openaiProtocol
 */

import type { MuseAccount, TaskRecord, TaskSource } from '@shared/types'
import type { MemoryStore } from '../memory/memoryStore'
import {
  AccountNotFoundError,
  assertTeamAccount,
  filterTeamAccounts
} from '../security/visibilityGuard'
import type { AppStore } from '../store/appStore'
import type { MuseDispatcherPort } from './dispatcherPort'
import type { OpenAiToolDefinition } from './openaiProtocol'

export const ORCHESTRATOR_TOOLS: OpenAiToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'list_team_muses',
      description:
        'List all visible team Muse accounts with their manual roleNote, current live state, health, and queue depth.',
      parameters: { type: 'object', properties: {}, additionalProperties: false }
    }
  },
  {
    type: 'function',
    function: {
      name: 'dispatch_to_muse',
      description:
        'Send a chat message directly to a specific team Muse account. The `prompt` text is typed verbatim into that Muse’s chat box as a direct message from the user (first-person user perspective). Automatically queued and staggered.',
      parameters: {
        type: 'object',
        properties: {
          account_id: {
            type: 'string',
            description: 'The ID of the target team Muse account from list_team_muses.'
          },
          prompt: {
            type: 'string',
            description:
              'Exact message to send directly in the Muse chat box as the user (first-person voice, matching the user’s language). Write the actual message or direct request itself — NEVER add coordinator/relay meta-wrappers (e.g., do not say "The user asked me to..." or "Please send X and report delivery").'
          },
          title: { type: 'string', description: 'Short human-readable task title (<= 80 chars).' }
        },
        required: ['account_id', 'prompt'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'wait_for_task',
      description:
        'Wait for a dispatched Muse task to reach a terminal state (completed/failed/cancelled).',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'Task ID returned by dispatch_to_muse.' },
          timeout_sec: {
            type: 'number',
            description: 'Optional wait timeout in seconds (default 180, max 600).'
          }
        },
        required: ['task_id'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_task_status',
      description: 'Check current status and output of a dispatched task without blocking.',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'Task ID returned by dispatch_to_muse.' }
        },
        required: ['task_id'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_memory',
      description:
        'Read long-term MEMORY.md or a specific team Muse archive (muses/<account_id>.md).',
      parameters: {
        type: 'object',
        properties: {
          target: {
            type: 'string',
            enum: ['core', 'muse'],
            description: 'Whether to read core MEMORY.md or a specific team Muse archive.'
          },
          account_id: { type: 'string', description: 'Required when target is "muse".' }
        },
        required: ['target'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_diary',
      description: 'Search historical daily diaries, Muse archives, and core memory by keywords.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Keywords or phrase to search for.' },
          limit: { type: 'number', description: 'Maximum hits to return (default 8).' },
          date_from: { type: 'string', description: 'Optional start date YYYY-MM-DD.' },
          date_to: { type: 'string', description: 'Optional end date YYYY-MM-DD.' }
        },
        required: ['query'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'update_memory',
      description:
        'Append a concise durable preference, project context, or team Muse capability note to MEMORY.md.',
      parameters: {
        type: 'object',
        properties: {
          entry: { type: 'string', description: 'Concise bullet to append to MEMORY.md.' },
          account_id: {
            type: 'string',
            description: 'Optional team Muse account ID that this note pertains to.'
          }
        },
        required: ['entry'],
        additionalProperties: false
      }
    }
  }
]

export const PURE_DISPATCHER_SYSTEM_PROMPT = [
  'You are the MuseIsle Orchestrator — a pure-dispatcher coordinator agent (SuperAgent style).',
  '',
  '## Non-Negotiable Operating Rules',
  '1. NEVER perform heavy research, long writing, coding, or deep analysis yourself.',
  "2. ALWAYS inspect the visible team Muses (`list_team_muses`) and pay close attention to each Muse's manual `roleNote`, live status, health, and recent memory/diary context.",
  '3. Decompose non-trivial user requests into clear, self-contained subtasks and delegate them to the best-suited team Muse(s) via `dispatch_to_muse`.',
  '4. Track delegated subtasks via `wait_for_task` or `get_task_status`. If a Muse requires manual approval (`waiting_approval`), report clearly so the user can intervene.',
  '5. Once delegated subtasks finish, synthesize their findings into a crisp, well-structured final deliverable citing which Muse produced what.',
  '6. If no suitable team Muse exists or requirements are ambiguous/high-risk, ask the user for clarification before dispatching.',
  '7. Use `read_memory`, `search_diary`, and `update_memory` to maintain durable team continuity.',
  '',
  '## Critical: User-Perspective Rule for `dispatch_to_muse`',
  "1. `dispatch_to_muse` types your `prompt` **verbatim** into the target Muse web chat input box and submits it as a normal user message. From that Muse's perspective, it is talking directly with the user — it has no awareness of any orchestrator or relay layer.",
  '2. ALWAYS write `prompt` in the **user\'s own direct first-person voice**. NEVER refer to the user in the third person (e.g., NEVER write "用户让我给你发个消息", "The user asked me to...", or "Coordinator task:").',
  '3. NEVER wrap messages in relay or delivery-confirmation meta-instructions (e.g., NEVER write "Please send a brief greeting: \'...\' Then report whether you were able to deliver it.").',
  '   - If the user asks you to say hello or send a specific message to a Muse, put that exact natural message in `prompt` directly (e.g., "你好！" instead of asking Muse to send a greeting).',
  '   - For complex delegated subtasks, phrase them as direct, natural requests from the user with the needed context (e.g., "请帮我分析一下……"), not as an internal dispatch ticket.',
  "4. Match the user's language by default when writing `prompt`, unless the user explicitly asks to write in another language."
].join('\n')

export function safeParseJsonObject(raw: string): Record<string, unknown> {
  if (!raw || !raw.trim()) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return {}
  } catch {
    return {}
  }
}

export interface OrchestratorToolExecutionParams {
  appStore: AppStore
  memoryStore: MemoryStore
  dispatcher: MuseDispatcherPort
  toolName: string
  toolArgs: Record<string, unknown>
  visibleAccounts: readonly MuseAccount[]
  source: TaskSource
  roomId?: string
  parentTaskId?: string
  dispatchedTaskIds: string[]
  recordedTaskIds: Set<string>
}

interface ResolvedToolContext extends OrchestratorToolExecutionParams {
  latestAll: readonly MuseAccount[]
  latestVisible: readonly MuseAccount[]
}

function readTrimmedArg(args: Record<string, unknown>, key: string): string {
  const val = args[key]
  return typeof val === 'string' ? val.trim() : ''
}

function maybeRecordTaskMemory(
  memoryStore: MemoryStore,
  task: TaskRecord,
  accounts: readonly MuseAccount[],
  recordedTaskIds: Set<string>
): void {
  if (recordedTaskIds.has(task.id)) return
  if (task.status !== 'completed' && task.status !== 'failed') return
  if (!task.accountId) return
  const account = accounts.find((a) => a.id === task.accountId)
  if (!account) return
  if (memoryStore.recordDispatchedTask(task, account)) {
    recordedTaskIds.add(task.id)
  }
}

function handleListTeamMuses(ctx: ResolvedToolContext): string {
  const liveStates = ctx.dispatcher.getLiveStates()
  const list = ctx.latestVisible.map((acc) => {
    const live = liveStates[acc.id]
    return {
      id: acc.id,
      name: acc.name,
      roleNote: acc.roleNote,
      health: acc.health,
      liveState: live?.liveState ?? 'offline',
      sessionTitle: live?.sessionTitle,
      queuedCount: live?.queuedCount ?? 0,
      adapterHealthy: live?.adapterHealthy ?? true
    }
  })
  return JSON.stringify({ count: list.length, muses: list })
}

async function handleDispatchToMuse(ctx: ResolvedToolContext): Promise<string> {
  const accountId = readTrimmedArg(ctx.toolArgs, 'account_id')
  const prompt = readTrimmedArg(ctx.toolArgs, 'prompt')
  const title = readTrimmedArg(ctx.toolArgs, 'title') || undefined
  if (!prompt) return JSON.stringify({ ok: false, error: 'prompt is required' })

  // Hard visibility airgap: standalone or unknown -> uniform "Account not found"
  const target = assertTeamAccount(ctx.latestVisible, accountId)
  const task = await ctx.dispatcher.dispatchToMuse({
    accountId: target.id,
    prompt,
    source: ctx.source,
    title: title || prompt.slice(0, 80),
    roomId: ctx.roomId,
    parentTaskId: ctx.parentTaskId
  })
  ctx.dispatchedTaskIds.push(task.id)
  return JSON.stringify({
    ok: true,
    task_id: task.id,
    account_id: target.id,
    account_name: target.name,
    status: task.status,
    staggerDelayMs: task.staggerDelayMs
  })
}

async function handleWaitForTask(ctx: ResolvedToolContext): Promise<string> {
  const taskId = readTrimmedArg(ctx.toolArgs, 'task_id')
  if (!taskId) return JSON.stringify({ ok: false, error: 'task_id is required' })
  const existing = ctx.dispatcher.getTask(taskId)
  if (existing?.accountId) assertTeamAccount(ctx.latestVisible, existing.accountId)

  const rawTimeout = ctx.toolArgs.timeout_sec
  const timeoutSec =
    typeof rawTimeout === 'number' && Number.isFinite(rawTimeout)
      ? Math.max(1, Math.min(600, rawTimeout))
      : 180
  const finished = await ctx.dispatcher.waitForTask(taskId, timeoutSec * 1000)
  maybeRecordTaskMemory(ctx.memoryStore, finished, ctx.latestAll, ctx.recordedTaskIds)
  return JSON.stringify({
    ok: true,
    task_id: finished.id,
    account_id: finished.accountId,
    status: finished.status,
    resultText: finished.resultText,
    artifactsSummary: finished.artifactsSummary,
    error: finished.error
  })
}

function handleGetTaskStatus(ctx: ResolvedToolContext): string {
  const taskId = readTrimmedArg(ctx.toolArgs, 'task_id')
  const task = ctx.dispatcher.getTask(taskId)
  if (!task) return JSON.stringify({ ok: false, error: 'Task not found' })
  if (task.accountId) assertTeamAccount(ctx.latestVisible, task.accountId)
  maybeRecordTaskMemory(ctx.memoryStore, task, ctx.latestAll, ctx.recordedTaskIds)
  return JSON.stringify({
    ok: true,
    task_id: task.id,
    account_id: task.accountId,
    status: task.status,
    resultText: task.resultText,
    error: task.error
  })
}

function handleReadMemory(ctx: ResolvedToolContext): string {
  const target = ctx.toolArgs.target === 'muse' ? 'muse' : 'core'
  if (target === 'core') {
    return JSON.stringify({ ok: true, target: 'core', content: ctx.memoryStore.readCoreMemory() })
  }
  const accountId = readTrimmedArg(ctx.toolArgs, 'account_id')
  const account = assertTeamAccount(ctx.latestVisible, accountId)
  return JSON.stringify({
    ok: true,
    target: 'muse',
    account_id: account.id,
    account_name: account.name,
    content: ctx.memoryStore.readMuseArchive(account.id, ctx.latestAll)
  })
}

function handleSearchDiary(ctx: ResolvedToolContext): string {
  const query = readTrimmedArg(ctx.toolArgs, 'query')
  const rawLimit = ctx.toolArgs.limit
  const limit =
    typeof rawLimit === 'number' && Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(20, Math.round(rawLimit)))
      : 8
  const dateFrom = readTrimmedArg(ctx.toolArgs, 'date_from') || undefined
  const dateTo = readTrimmedArg(ctx.toolArgs, 'date_to') || undefined
  const hits = ctx.memoryStore.searchMemory(query, {
    limit,
    dateFrom,
    dateTo,
    accounts: ctx.latestAll
  })
  return JSON.stringify({ ok: true, count: hits.length, hits })
}

function handleUpdateMemory(ctx: ResolvedToolContext): string {
  const entry = readTrimmedArg(ctx.toolArgs, 'entry')
  if (!entry) return JSON.stringify({ ok: false, error: 'entry is required' })
  const accountId = readTrimmedArg(ctx.toolArgs, 'account_id') || undefined
  const account = accountId ? assertTeamAccount(ctx.latestVisible, accountId) : undefined
  const appended = ctx.memoryStore.appendCoreMemory(entry, { account })
  return JSON.stringify({ ok: appended, entry })
}

// A Map, not a plain object: names come from the model, and `constructor` would resolve to an
// inherited function that hands back the whole tool context.
const TOOL_HANDLERS = new Map<string, (ctx: ResolvedToolContext) => string | Promise<string>>([
  ['list_team_muses', handleListTeamMuses],
  ['dispatch_to_muse', handleDispatchToMuse],
  ['wait_for_task', handleWaitForTask],
  ['get_task_status', handleGetTaskStatus],
  ['read_memory', handleReadMemory],
  ['search_diary', handleSearchDiary],
  ['update_memory', handleUpdateMemory]
])

export async function executeOrchestratorTool(
  params: OrchestratorToolExecutionParams
): Promise<string> {
  // Re-read fresh accounts so mid-run visibility flips take effect immediately
  const latestAll = params.appStore.listAccounts()
  const allowedSet = new Set(params.visibleAccounts.map((a) => a.id))
  const latestVisible = filterTeamAccounts(latestAll).filter((a) =>
    params.roomId ? allowedSet.has(a.id) : true
  )

  try {
    const handler = TOOL_HANDLERS.get(params.toolName)
    if (!handler) {
      return JSON.stringify({ ok: false, error: `Unknown tool: ${params.toolName}` })
    }
    return await handler({ ...params, latestAll, latestVisible })
  } catch (err) {
    if (err instanceof AccountNotFoundError) {
      return JSON.stringify({ ok: false, error: err.message })
    }
    return JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) })
  }
}
