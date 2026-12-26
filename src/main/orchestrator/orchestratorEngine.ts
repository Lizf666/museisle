/**
 * Built-in pure-dispatcher Orchestrator Engine for MuseIsle (DeepSeek SuperAgent style).
 *
 * Responsibility: manage OpenAI client creation, orchestrator conversation sessions, and iterative tool-delegation loops
 * Features: Orchestrator UI, coordinator-led Rooms, MCP `delegate_task`, strict VisibilityGuard isolation
 * Depends on: node:crypto, ipc, types, memoryStore, visibilityGuard, appStore, secretStore, dispatcherPort, openaiClient, orchestratorTools
 */

import { randomUUID } from 'node:crypto'
import type { OrchestratorStreamEvent } from '@shared/ipc'
import type {
  MuseAccount,
  OrchestratorConfig,
  OrchestratorConfigUpdateInput,
  OrchestratorMessage,
  TaskSource
} from '@shared/types'
import type { MemoryStore } from '../memory/memoryStore'
import { filterTeamAccounts } from '../security/visibilityGuard'
import type { AppStore } from '../store/appStore'
import type { SecretStore } from '../store/secretStore'
import type { MuseDispatcherPort } from './dispatcherPort'
import {
  OpenAiCompatClient,
  type OpenAiChatMessage,
  type OpenAiToolCall,
  type OrchestratorTestConnectionResult
} from './openaiClient'
import {
  ORCHESTRATOR_TOOLS,
  PURE_DISPATCHER_SYSTEM_PROMPT,
  executeOrchestratorTool,
  safeParseJsonObject
} from './orchestratorTools'

export { ORCHESTRATOR_TOOLS }

const MAX_PRIOR_HISTORY_MESSAGES = 24
const DEFAULT_MAX_ITERATIONS = 10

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

function mergeDraftOrchestratorConfig(
  stored: OrchestratorConfig,
  draft?: OrchestratorConfigUpdateInput
): OrchestratorConfig {
  if (!draft) return { ...stored }
  return {
    ...stored,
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
    this.defaultMaxIterations = Math.max(1, deps.maxIterations ?? DEFAULT_MAX_ITERATIONS)
  }

  async createClient(draft?: OrchestratorConfigUpdateInput): Promise<OpenAiCompatClient> {
    const merged = mergeDraftOrchestratorConfig(this.appStore.getOrchestratorConfig(), draft)
    let apiKey: string | null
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

  private getVisibleTeamAccounts(allowedAccountIds?: readonly string[]): MuseAccount[] {
    const team = filterTeamAccounts(this.appStore.listAccounts())
    if (!allowedAccountIds) return team
    const allowedSet = new Set(allowedAccountIds)
    return team.filter((acc) => allowedSet.has(acc.id))
  }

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

  private async buildConversation(params: {
    goal: string
    sessionId: string
    persistHistory: boolean
    visibleAccounts: readonly MuseAccount[]
    extraContext?: string
  }): Promise<OpenAiChatMessage[]> {
    const { goal, sessionId, persistHistory, visibleAccounts, extraContext } = params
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
    if (extraContext?.trim()) {
      systemParts.push('', '## Additional Scope Context', extraContext.trim())
    }

    const conversation: OpenAiChatMessage[] = [{ role: 'system', content: systemParts.join('\n') }]

    if (persistHistory) {
      const prior = this.appStore
        .listOrchestratorMessages(sessionId)
        .slice(-MAX_PRIOR_HISTORY_MESSAGES)
      for (const msg of prior) {
        if (msg.role === 'user' || msg.role === 'assistant') {
          conversation.push({ role: msg.role, content: msg.content })
        }
      }
      await this.appStore.appendOrchestratorMessage({
        id: `user_${randomUUID().slice(0, 12)}`,
        sessionId,
        role: 'user',
        content: goal,
        createdAt: Date.now()
      })
    }

    conversation.push({ role: 'user', content: goal })
    return conversation
  }

  private async runToolCallsForStep(params: {
    toolCalls: readonly OpenAiToolCall[]
    conversation: OpenAiChatMessage[]
    sessionId: string
    assistantMessageId: string
    persistHistory: boolean
    visibleAccounts: readonly MuseAccount[]
    source: TaskSource
    roomId?: string
    parentTaskId?: string
    dispatchedTaskIds: string[]
    recordedTaskIds: Set<string>
    emit: (event: OrchestratorStreamEvent) => void
  }): Promise<void> {
    const {
      toolCalls,
      conversation,
      sessionId,
      assistantMessageId,
      persistHistory,
      visibleAccounts,
      source,
      roomId,
      parentTaskId,
      dispatchedTaskIds,
      recordedTaskIds,
      emit
    } = params

    for (const toolCall of toolCalls) {
      const toolName = toolCall.function.name
      const toolArgs = safeParseJsonObject(toolCall.function.arguments)
      emit({ sessionId, messageId: assistantMessageId, kind: 'tool_call', toolName, toolArgs })

      const toolResult = await executeOrchestratorTool({
        appStore: this.appStore,
        memoryStore: this.memoryStore,
        dispatcher: this.dispatcher,
        toolName,
        toolArgs,
        visibleAccounts,
        source,
        roomId,
        parentTaskId,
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
  }

  private createRunController(sessionId: string, parentSignal?: AbortSignal): AbortController {
    this.cancelRun(sessionId)
    const controller = new AbortController()
    this.activeControllers.set(sessionId, controller)
    if (parentSignal) {
      if (parentSignal.aborted) {
        controller.abort()
      } else {
        parentSignal.addEventListener('abort', () => controller.abort(), { once: true })
      }
    }
    return controller
  }

  private async executeDelegationLoop(params: {
    client: OpenAiCompatClient
    conversation: OpenAiChatMessage[]
    controller: AbortController
    maxIterations: number
    sessionId: string
    assistantMessageId: string
    persistHistory: boolean
    visibleAccounts: readonly MuseAccount[]
    source: TaskSource
    roomId?: string
    parentTaskId?: string
    dispatchedTaskIds: string[]
    recordedTaskIds: Set<string>
    emit: (event: OrchestratorStreamEvent) => void
  }): Promise<{ finalContent: string; iterations: number }> {
    const {
      client,
      conversation,
      controller,
      maxIterations,
      sessionId,
      assistantMessageId,
      persistHistory,
      visibleAccounts,
      source,
      roomId,
      parentTaskId,
      dispatchedTaskIds,
      recordedTaskIds,
      emit
    } = params

    let finalContent = ''
    let iterations = 0

    for (let step = 0; step < maxIterations; step++) {
      if (controller.signal.aborted) throw new Error('Orchestrator run cancelled')
      iterations = step + 1

      const completion = await client.streamChatCompletion(
        { messages: conversation, tools: ORCHESTRATOR_TOOLS, signal: controller.signal },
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

      conversation.push({
        role: 'assistant',
        content: completion.content || null,
        tool_calls: completion.toolCalls
      })

      await this.runToolCallsForStep({
        toolCalls: completion.toolCalls,
        conversation,
        sessionId,
        assistantMessageId,
        persistHistory,
        visibleAccounts,
        source,
        roomId,
        parentTaskId,
        dispatchedTaskIds,
        recordedTaskIds,
        emit
      })

      if (step === maxIterations - 1) {
        finalContent =
          completion.content.trim() ||
          'Reached maximum orchestration steps. Dispatched tasks have been tracked above.'
      }
    }

    return { finalContent, iterations }
  }

  async runDelegatedGoal(
    goal: string,
    options?: RunDelegatedGoalOptions
  ): Promise<RunDelegatedGoalResult> {
    const opts = options ?? {}
    const sessionId = opts.sessionId ?? `goal_${randomUUID().slice(0, 10)}`
    const persistHistory = opts.persistHistory ?? false
    const source: TaskSource = opts.source ?? 'orchestrator'
    const maxIterations = Math.max(1, opts.maxIterations ?? this.defaultMaxIterations)
    const emit = (event: OrchestratorStreamEvent): void => {
      opts.onStreamEvent?.(event)
      this.onStreamEvent?.(event)
    }

    const controller = this.createRunController(sessionId, opts.signal)
    const assistantMessageId = `orch_${randomUUID().slice(0, 12)}`
    const dispatchedTaskIds: string[] = []
    const recordedTaskIds = new Set<string>()

    try {
      const client = await this.createClient()
      const visibleAccounts = this.getVisibleTeamAccounts(opts.allowedAccountIds)
      const conversation = await this.buildConversation({
        goal,
        sessionId,
        persistHistory,
        visibleAccounts,
        extraContext: opts.extraContext
      })

      const { finalContent, iterations } = await this.executeDelegationLoop({
        client,
        conversation,
        controller,
        maxIterations,
        sessionId,
        assistantMessageId,
        persistHistory,
        visibleAccounts,
        source,
        roomId: opts.roomId,
        parentTaskId: opts.parentTaskId,
        dispatchedTaskIds,
        recordedTaskIds,
        emit
      })

      const assistantRecord: OrchestratorMessage = {
        id: assistantMessageId,
        sessionId,
        role: 'assistant',
        content: finalContent || '(No response text returned by Orchestrator model.)',
        dispatchedTaskIds: dispatchedTaskIds.length > 0 ? [...dispatchedTaskIds] : undefined,
        createdAt: Date.now()
      }

      if (persistHistory) await this.appStore.appendOrchestratorMessage(assistantRecord)
      emit({ sessionId, messageId: assistantMessageId, kind: 'done', message: assistantRecord })
      return { message: assistantRecord, dispatchedTaskIds, iterations }
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err)
      emit({ sessionId, messageId: assistantMessageId, kind: 'error', error: errorMessage })
      throw err
    } finally {
      if (this.activeControllers.get(sessionId) === controller) {
        this.activeControllers.delete(sessionId)
      }
    }
  }
}
