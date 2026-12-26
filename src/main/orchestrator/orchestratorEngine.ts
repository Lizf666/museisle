/**
 * Built-in pure-dispatcher Orchestrator Engine for MuseIsle (DeepSeek SuperAgent style).
 *
 * Design principles:
 * - Pure dispatcher: NEVER performs heavy writing/coding/research itself. Always inspects
 *   visible `team` Muses (`roleNote`, live status, memory/diary), decomposes work, delegates
 *   subtasks via `MuseDispatcherPort`, waits/tracks progress, and synthesizes final output.
 * - Hard airgap: strictly filters accounts through `VisibilityGuard`; `standalone` accounts
 *   are completely invisible (excluded from context, tool listings, counts, and dispatch).
 * - Unified entry point: `runDelegatedGoal` powers the Orchestrator UI, coordinator-led Rooms,
 *   and MCP `delegate_task`.
 */

import { randomUUID } from 'node:crypto'
import type { OrchestratorStreamEvent } from '@shared/ipc'
import type {
  MuseAccount,
  OrchestratorConfig,
  OrchestratorConfigUpdateInput,
  OrchestratorMessage,
  TaskRecord,
  TaskSource
} from '@shared/types'
import type { MemoryStore } from '../memory/memoryStore'
import {
  AccountNotFoundError,
  assertTeamAccount,
  filterTeamAccounts
} from '../security/visibilityGuard'
import type { AppStore } from '../store/appStore'
import type { SecretStore } from '../store/secretStore'
import type { MuseDispatcherPort } from './dispatcherPort'
import {
  OpenAiCompatClient,
  type OpenAiChatMessage,
  type OpenAiToolDefinition,
  type OrchestratorTestConnectionResult
} from './openaiClient'

export interface OrchestratorEngineDependencies {
  appStore: AppStore
  secretStore: SecretStore
  memoryStore: MemoryStore
  dispatcher: MuseDispatcherPort
  clientFactory?: (config: OrchestratorConfig, apiKey: string | null) => OpenAiCompatClient
  onStreamEvent?: (event: OrchestratorStreamEvent) => void
  maxIterations?: number
}

export interface RunDelegatedGoalOptions {
  sessionId?: string
  persistHistory?: boolean
  source?: TaskSource
  roomId?: string
  parentTaskId?: string
  /** Optional subset of account IDs (e.g. Room members); still strictly intersected with `team`. */
  allowedAccountIds?: readonly string[]
  extraContext?: string
  maxIterations?: number
  signal?: AbortSignal
  onStreamEvent?: (event: OrchestratorStreamEvent) => void
}

export interface RunDelegatedGoalResult {
  message: OrchestratorMessage
  dispatchedTaskIds: string[]
  iterations: number
}

export const ORCHESTRATOR_TOOLS: OpenAiToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'list_team_muses',
      description:
        'List all visible team Muse accounts with their manual roleNote, current live state, health, and queue depth.',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false
      }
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
          title: {
            type: 'string',
            description: 'Short human-readable task title (<= 80 chars).'
          }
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
          task_id: {
            type: 'string',
            description: 'Task ID returned by dispatch_to_muse.'
          },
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
          task_id: {
            type: 'string',
            description: 'Task ID returned by dispatch_to_muse.'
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
          account_id: {
            type: 'string',
            description: 'Required when target is "muse".'
          }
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
          query: {
            type: 'string',
            description: 'Keywords or phrase to search for.'
          },
          limit: {
            type: 'number',
            description: 'Maximum hits to return (default 8).'
          },
          date_from: {
            type: 'string',
            description: 'Optional start date YYYY-MM-DD.'
          },
          date_to: {
            type: 'string',
            description: 'Optional end date YYYY-MM-DD.'
          }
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
          entry: {
            type: 'string',
            description: 'Concise bullet to append to MEMORY.md.'
          },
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

const PURE_DISPATCHER_SYSTEM_PROMPT = [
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

function safeParseJsonObject(raw: string): Record<string, unknown> {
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

export class OrchestratorEngine {
  private readonly appStore: AppStore
  private readonly secretStore: SecretStore
  private readonly memoryStore: MemoryStore
  private readonly dispatcher: MuseDispatcherPort
  private readonly clientFactory: (
    config: OrchestratorConfig,
    apiKey: string | null
  ) => OpenAiCompatClient
  private readonly onStreamEvent?: (event: OrchestratorStreamEvent) => void
  private readonly defaultMaxIterations: number
  private readonly activeControllers = new Map<string, AbortController>()

  constructor(deps: OrchestratorEngineDependencies) {
    this.appStore = deps.appStore
    this.secretStore = deps.secretStore
    this.memoryStore = deps.memoryStore
    this.dispatcher = deps.dispatcher
    this.clientFactory =
      deps.clientFactory ?? ((config, apiKey) => new OpenAiCompatClient({ config, apiKey }))
    this.onStreamEvent = deps.onStreamEvent
    this.defaultMaxIterations = Math.max(1, deps.maxIterations ?? 10)
  }

  // ---------------------------------------------------------------------------
  // Client & Config Helpers
  // ---------------------------------------------------------------------------

  async createClient(draft?: OrchestratorConfigUpdateInput): Promise<OpenAiCompatClient> {
    const stored = this.appStore.getOrchestratorConfig()
    const merged: OrchestratorConfig = {
      ...stored,
      ...(draft
        ? {
            baseUrl: draft.baseUrl ?? stored.baseUrl,
            model: draft.model ?? stored.model,
            temperature: draft.temperature ?? stored.temperature,
            maxTokens: draft.maxTokens ?? stored.maxTokens,
            requestTimeoutMs: draft.requestTimeoutMs ?? stored.requestTimeoutMs,
            toolCallMode: draft.toolCallMode ?? stored.toolCallMode,
            customUserAgent:
              draft.customUserAgent !== undefined ? draft.customUserAgent : stored.customUserAgent,
            customHeaders: draft.customHeaders ?? stored.customHeaders,
            proxyMode: draft.proxyMode ?? stored.proxyMode,
            customProxyUrl:
              draft.customProxyUrl !== undefined ? draft.customProxyUrl : stored.customProxyUrl
          }
        : {})
    }

    let apiKey: string | null = null
    if (draft?.clearApiKey) {
      apiKey = null
    } else if (draft?.apiKey !== undefined) {
      apiKey = draft.apiKey
    } else {
      apiKey = await this.secretStore.getSecret(merged.apiKeyRef)
    }

    return this.clientFactory(merged, apiKey)
  }

  async testConnection(
    draft?: OrchestratorConfigUpdateInput
  ): Promise<OrchestratorTestConnectionResult> {
    const client = await this.createClient(draft)
    return await client.testConnection()
  }

  async fetchModels(draft?: OrchestratorConfigUpdateInput): Promise<string[]> {
    const client = await this.createClient(draft)
    return await client.fetchModels()
  }

  getHistory(sessionId = 'default'): OrchestratorMessage[] {
    return this.appStore.listOrchestratorMessages(sessionId)
  }

  async clearHistory(sessionId = 'default'): Promise<void> {
    await this.appStore.clearOrchestratorMessages(sessionId)
  }

  cancelRun(sessionId: string): void {
    const ctrl = this.activeControllers.get(sessionId)
    if (ctrl) {
      ctrl.abort()
      this.activeControllers.delete(sessionId)
    }
  }

  // ---------------------------------------------------------------------------
  // Visible Accounts Helper (Strictly team-only via VisibilityGuard)
  // ---------------------------------------------------------------------------

  private getVisibleTeamAccounts(allowedAccountIds?: readonly string[]): MuseAccount[] {
    const team = filterTeamAccounts(this.appStore.listAccounts())
    if (!allowedAccountIds) return team
    const allowedSet = new Set(allowedAccountIds)
    return team.filter((acc) => allowedSet.has(acc.id))
  }

  // ---------------------------------------------------------------------------
  // Interactive Send Message (Orchestrator UI)
  // ---------------------------------------------------------------------------

  async sendMessage(
    sessionId: string,
    prompt: string,
    options?: Omit<RunDelegatedGoalOptions, 'sessionId' | 'persistHistory'>
  ): Promise<OrchestratorMessage> {
    const result = await this.runDelegatedGoal(prompt, {
      ...options,
      sessionId,
      persistHistory: true,
      source: options?.source ?? 'orchestrator'
    })
    return result.message
  }

  // ---------------------------------------------------------------------------
  // Unified Delegation Loop (Orchestrator UI, Rooms, MCP `delegate_task`)
  // ---------------------------------------------------------------------------

  async runDelegatedGoal(
    goal: string,
    options?: RunDelegatedGoalOptions
  ): Promise<RunDelegatedGoalResult> {
    const sessionId = options?.sessionId ?? `goal_${randomUUID().slice(0, 10)}`
    const persistHistory = options?.persistHistory ?? false
    const source: TaskSource = options?.source ?? 'orchestrator'
    const maxIterations = Math.max(1, options?.maxIterations ?? this.defaultMaxIterations)
    const emit = (event: OrchestratorStreamEvent): void => {
      options?.onStreamEvent?.(event)
      this.onStreamEvent?.(event)
    }

    // Abort any previous in-flight run on the same session
    this.cancelRun(sessionId)
    const controller = new AbortController()
    this.activeControllers.set(sessionId, controller)
    if (options?.signal) {
      if (options.signal.aborted) {
        controller.abort()
      } else {
        options.signal.addEventListener('abort', () => controller.abort(), { once: true })
      }
    }

    const assistantMessageId = `orch_${randomUUID().slice(0, 12)}`
    const dispatchedTaskIds: string[] = []
    const recordedTaskIds = new Set<string>()

    try {
      const client = await this.createClient()
      const allAccounts = this.appStore.listAccounts()
      const visibleAccounts = this.getVisibleTeamAccounts(options?.allowedAccountIds)
      const liveStates = this.dispatcher.getLiveStates()
      const memorySettings = this.appStore.getMemorySettings()

      const contextBlock = this.memoryStore.buildOrchestratorContext(visibleAccounts, liveStates, {
        tokenBudget: memorySettings.contextTokenBudget
      })

      const systemParts = [
        PURE_DISPATCHER_SYSTEM_PROMPT,
        '',
        '## Current Workspace Context',
        contextBlock
      ]
      if (options?.extraContext?.trim()) {
        systemParts.push('', '## Additional Scope Context', options.extraContext.trim())
      }

      const conversation: OpenAiChatMessage[] = [
        { role: 'system', content: systemParts.join('\n') }
      ]

      if (persistHistory) {
        const prior = this.appStore.listOrchestratorMessages(sessionId).slice(-24)
        for (const msg of prior) {
          if (msg.role === 'user' || msg.role === 'assistant') {
            conversation.push({ role: msg.role, content: msg.content })
          }
        }
        const userRecord: OrchestratorMessage = {
          id: `user_${randomUUID().slice(0, 12)}`,
          sessionId,
          role: 'user',
          content: goal,
          createdAt: Date.now()
        }
        await this.appStore.appendOrchestratorMessage(userRecord)
      }

      conversation.push({ role: 'user', content: goal })

      let finalContent = ''
      let iterations = 0

      for (let step = 0; step < maxIterations; step++) {
        if (controller.signal.aborted) {
          throw new Error('Orchestrator run cancelled')
        }
        iterations = step + 1

        const completion = await client.streamChatCompletion(
          {
            messages: conversation,
            tools: ORCHESTRATOR_TOOLS,
            signal: controller.signal
          },
          (delta) => {
            if (delta.contentDelta) {
              emit({
                sessionId,
                messageId: assistantMessageId,
                kind: 'delta',
                delta: delta.contentDelta
              })
            }
          }
        )

        if (completion.toolCalls.length === 0) {
          finalContent = completion.content.trim()
          break
        }

        // Record assistant message with tool_calls in conversation loop
        conversation.push({
          role: 'assistant',
          content: completion.content || null,
          tool_calls: completion.toolCalls
        })

        for (const toolCall of completion.toolCalls) {
          const toolName = toolCall.function.name
          const toolArgs = safeParseJsonObject(toolCall.function.arguments)

          emit({
            sessionId,
            messageId: assistantMessageId,
            kind: 'tool_call',
            toolName,
            toolArgs
          })

          const toolResult = await this.executeTool({
            toolName,
            toolArgs,
            allAccounts,
            visibleAccounts,
            source,
            roomId: options?.roomId,
            parentTaskId: options?.parentTaskId,
            dispatchedTaskIds,
            recordedTaskIds
          })

          emit({
            sessionId,
            messageId: assistantMessageId,
            kind: 'tool_result',
            toolName,
            toolArgs,
            toolResult
          })

          if (persistHistory) {
            await this.appStore.appendOrchestratorMessage({
              id: `tool_${randomUUID().slice(0, 12)}`,
              sessionId,
              role: 'tool',
              content: toolResult,
              toolName,
              toolArgs,
              toolResult,
              createdAt: Date.now()
            })
          }

          conversation.push({
            role: 'tool',
            tool_call_id: toolCall.id,
            name: toolName,
            content: toolResult
          })
        }

        // If this was the final allowed iteration, synthesize a summary reply
        if (step === maxIterations - 1) {
          finalContent =
            completion.content.trim() ||
            'Reached maximum orchestration steps. Dispatched tasks have been tracked above.'
        }
      }

      const assistantRecord: OrchestratorMessage = {
        id: assistantMessageId,
        sessionId,
        role: 'assistant',
        content: finalContent || '(No response text returned by Orchestrator model.)',
        dispatchedTaskIds: dispatchedTaskIds.length > 0 ? [...dispatchedTaskIds] : undefined,
        createdAt: Date.now()
      }

      if (persistHistory) {
        await this.appStore.appendOrchestratorMessage(assistantRecord)
      }

      emit({
        sessionId,
        messageId: assistantMessageId,
        kind: 'done',
        message: assistantRecord
      })

      return {
        message: assistantRecord,
        dispatchedTaskIds,
        iterations
      }
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err)
      emit({
        sessionId,
        messageId: assistantMessageId,
        kind: 'error',
        error: errorMessage
      })
      throw err
    } finally {
      if (this.activeControllers.get(sessionId) === controller) {
        this.activeControllers.delete(sessionId)
      }
    }
  }

  private async executeTool(ctx: {
    toolName: string
    toolArgs: Record<string, unknown>
    allAccounts: readonly MuseAccount[]
    visibleAccounts: readonly MuseAccount[]
    source: TaskSource
    roomId?: string
    parentTaskId?: string
    dispatchedTaskIds: string[]
    recordedTaskIds: Set<string>
  }): Promise<string> {
    const { toolName, toolArgs } = ctx
    // Re-read fresh accounts so mid-run visibility flips take effect immediately
    const latestAll = this.appStore.listAccounts()
    const allowedSet = new Set(ctx.visibleAccounts.map((a) => a.id))
    const latestVisible = filterTeamAccounts(latestAll).filter((a) =>
      ctx.roomId ? allowedSet.has(a.id) : true
    )

    try {
      switch (toolName) {
        case 'list_team_muses': {
          const liveStates = this.dispatcher.getLiveStates()
          const list = latestVisible.map((acc) => {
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

        case 'dispatch_to_muse': {
          const accountId =
            typeof toolArgs.account_id === 'string' ? toolArgs.account_id.trim() : ''
          const prompt = typeof toolArgs.prompt === 'string' ? toolArgs.prompt.trim() : ''
          const title = typeof toolArgs.title === 'string' ? toolArgs.title.trim() : undefined
          if (!prompt) {
            return JSON.stringify({ ok: false, error: 'prompt is required' })
          }
          // Hard visibility airgap: standalone or unknown -> uniform "Account not found"
          const target = assertTeamAccount(latestVisible, accountId)
          const task = await this.dispatcher.dispatchToMuse({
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

        case 'wait_for_task': {
          const taskId = typeof toolArgs.task_id === 'string' ? toolArgs.task_id.trim() : ''
          if (!taskId) {
            return JSON.stringify({ ok: false, error: 'task_id is required' })
          }
          const existing = this.dispatcher.getTask(taskId)
          if (existing?.accountId) {
            assertTeamAccount(latestVisible, existing.accountId)
          }
          const timeoutSec =
            typeof toolArgs.timeout_sec === 'number' && Number.isFinite(toolArgs.timeout_sec)
              ? Math.max(1, Math.min(600, toolArgs.timeout_sec))
              : 180
          const finished = await this.dispatcher.waitForTask(taskId, timeoutSec * 1000)
          this.maybeRecordTaskMemory(finished, latestAll, ctx.recordedTaskIds)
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

        case 'get_task_status': {
          const taskId = typeof toolArgs.task_id === 'string' ? toolArgs.task_id.trim() : ''
          const task = this.dispatcher.getTask(taskId)
          if (!task) {
            return JSON.stringify({ ok: false, error: 'Task not found' })
          }
          if (task.accountId) {
            assertTeamAccount(latestVisible, task.accountId)
          }
          this.maybeRecordTaskMemory(task, latestAll, ctx.recordedTaskIds)
          return JSON.stringify({
            ok: true,
            task_id: task.id,
            account_id: task.accountId,
            status: task.status,
            resultText: task.resultText,
            error: task.error
          })
        }

        case 'read_memory': {
          const target = toolArgs.target === 'muse' ? 'muse' : 'core'
          if (target === 'core') {
            return JSON.stringify({
              ok: true,
              target: 'core',
              content: this.memoryStore.readCoreMemory()
            })
          }
          const accountId =
            typeof toolArgs.account_id === 'string' ? toolArgs.account_id.trim() : ''
          const account = assertTeamAccount(latestVisible, accountId)
          return JSON.stringify({
            ok: true,
            target: 'muse',
            account_id: account.id,
            account_name: account.name,
            content: this.memoryStore.readMuseArchive(account.id, latestAll)
          })
        }

        case 'search_diary': {
          const query = typeof toolArgs.query === 'string' ? toolArgs.query.trim() : ''
          const limit =
            typeof toolArgs.limit === 'number' && Number.isFinite(toolArgs.limit)
              ? Math.max(1, Math.min(20, Math.round(toolArgs.limit)))
              : 8
          const dateFrom =
            typeof toolArgs.date_from === 'string' ? toolArgs.date_from.trim() : undefined
          const dateTo = typeof toolArgs.date_to === 'string' ? toolArgs.date_to.trim() : undefined
          const hits = this.memoryStore.searchMemory(query, {
            limit,
            dateFrom,
            dateTo,
            accounts: latestAll
          })
          return JSON.stringify({ ok: true, count: hits.length, hits })
        }

        case 'update_memory': {
          const entry = typeof toolArgs.entry === 'string' ? toolArgs.entry.trim() : ''
          if (!entry) {
            return JSON.stringify({ ok: false, error: 'entry is required' })
          }
          const accountId =
            typeof toolArgs.account_id === 'string' && toolArgs.account_id.trim()
              ? toolArgs.account_id.trim()
              : undefined
          const account = accountId ? assertTeamAccount(latestVisible, accountId) : undefined
          const appended = this.memoryStore.appendCoreMemory(entry, { account })
          return JSON.stringify({ ok: appended, entry })
        }

        default:
          return JSON.stringify({ ok: false, error: `Unknown tool: ${toolName}` })
      }
    } catch (err) {
      if (err instanceof AccountNotFoundError) {
        return JSON.stringify({ ok: false, error: err.message })
      }
      return JSON.stringify({
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      })
    }
  }

  private maybeRecordTaskMemory(
    task: TaskRecord,
    accounts: readonly MuseAccount[],
    recordedTaskIds: Set<string>
  ): void {
    if (recordedTaskIds.has(task.id)) return
    if (task.status !== 'completed' && task.status !== 'failed') return
    if (!task.accountId) return
    const account = accounts.find((a) => a.id === task.accountId)
    if (!account) return
    if (this.memoryStore.recordDispatchedTask(task, account)) {
      recordedTaskIds.add(task.id)
    }
  }
}
