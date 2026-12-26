/**
 * Orchestrator, rooms, memory, MCP, and global settings IPC handlers.
 *
 * Responsibility: register IPC handlers for workspace collaboration, local memory/diary, MCP control, and global settings
 * Features: orchestrator chat, team rooms, memory/diary, local MCP server, app settings
 * Depends on: ipc, types, ipcContext
 */

import { IPC_CHANNELS } from '@shared/ipc'
import type {
  AppSettings,
  McpApprovalDecision,
  McpSettings,
  MemorySettings,
  OrchestratorConfigUpdateInput,
  Room,
  RoomMode,
  TaskRecord
} from '@shared/types'
import { reconcileMcpServer, type IpcRegistrationContext } from './ipcContext'

function didTransportSettingsChange(
  prev: AppSettings['isolation'],
  next: AppSettings['isolation']
): boolean {
  return (
    Boolean(prev.relayProxyEnabled) !== Boolean(next.relayProxyEnabled) ||
    (prev.relayProxyUrl ?? '') !== (next.relayProxyUrl ?? '') ||
    Boolean(prev.chainCoreThroughRelay) !== Boolean(next.chainCoreThroughRelay) ||
    Boolean(prev.bypassHostTun ?? true) !== Boolean(next.bypassHostTun ?? true) ||
    (prev.bypassTunInterface ?? '') !== (next.bypassTunInterface ?? '') ||
    (prev.proxyCoreBinaryPath ?? '') !== (next.proxyCoreBinaryPath ?? '')
  )
}

function registerOrchestratorAndRoomsIpc(ctx: IpcRegistrationContext): void {
  const { deps, handle, decorateOrchestratorConfig } = ctx
  const { appStore, secretStore, scheduler, orchestratorEngine, roomEngine } = deps

  handle(IPC_CHANNELS.orchestrator.getConfig, () => {
    return decorateOrchestratorConfig(appStore.getOrchestratorConfig())
  })

  handle(
    IPC_CHANNELS.orchestrator.updateConfig,
    async (_event, patch: OrchestratorConfigUpdateInput) => {
      const { apiKey, clearApiKey, ...rest } = patch
      const current = appStore.getOrchestratorConfig()
      if (clearApiKey) {
        await secretStore.deleteSecret(current.apiKeyRef)
      } else if (apiKey !== undefined && apiKey.trim()) {
        await secretStore.setSecret(current.apiKeyRef, apiKey.trim())
      }
      const updated = await appStore.updateOrchestratorConfig(rest)
      return decorateOrchestratorConfig(updated)
    }
  )

  handle(
    IPC_CHANNELS.orchestrator.testConnection,
    async (_event, draft?: OrchestratorConfigUpdateInput) => {
      return await orchestratorEngine.testConnection(draft)
    }
  )

  handle(
    IPC_CHANNELS.orchestrator.listModels,
    async (_event, draft?: OrchestratorConfigUpdateInput) => {
      return await orchestratorEngine.fetchModels(draft)
    }
  )

  handle(
    IPC_CHANNELS.orchestrator.sendMessage,
    async (_event, sessionId: string, prompt: string) => {
      return await orchestratorEngine.sendMessage(sessionId, prompt)
    }
  )

  handle(IPC_CHANNELS.orchestrator.getHistory, (_event, sessionId?: string) => {
    return orchestratorEngine.getHistory(sessionId)
  })

  handle(IPC_CHANNELS.orchestrator.clearHistory, async (_event, sessionId?: string) => {
    await orchestratorEngine.clearHistory(sessionId)
  })

  handle(IPC_CHANNELS.orchestrator.cancelRun, (_event, sessionId: string) => {
    orchestratorEngine.cancelRun(sessionId)
  })

  handle(
    IPC_CHANNELS.orchestrator.listTasks,
    (_event, filter?: { accountId?: string; status?: TaskRecord['status'] }) => {
      return scheduler.listTasks(filter)
    }
  )

  handle(IPC_CHANNELS.orchestrator.cancelTask, async (_event, taskId: string) => {
    return await scheduler.cancelTask(taskId)
  })

  handle(IPC_CHANNELS.rooms.list, () => roomEngine.listRooms())

  handle(
    IPC_CHANNELS.rooms.create,
    async (
      _event,
      input: {
        name: string
        description?: string
        mode?: RoomMode
        memberAccountIds: string[]
        orchestratorEnabled?: boolean
      }
    ) => roomEngine.createRoom(input)
  )

  handle(
    IPC_CHANNELS.rooms.update,
    async (
      _event,
      roomId: string,
      patch: Partial<
        Pick<Room, 'name' | 'description' | 'mode' | 'memberAccountIds' | 'orchestratorEnabled'>
      >
    ) => roomEngine.updateRoom(roomId, patch)
  )

  handle(IPC_CHANNELS.rooms.delete, async (_event, roomId: string) => {
    await roomEngine.deleteRoom(roomId)
  })

  handle(IPC_CHANNELS.rooms.getMessages, (_event, roomId: string) => {
    return roomEngine.getMessages(roomId)
  })

  handle(IPC_CHANNELS.rooms.sendMessage, async (_event, roomId: string, content: string) => {
    const result = await roomEngine.sendMessage(roomId, content)
    return result.userMessage
  })
}

function registerMemoryMcpAndSettingsIpc(ctx: IpcRegistrationContext): void {
  const { deps, handle, decorateOrchestratorConfig } = ctx
  const {
    appStore,
    runtime,
    museBridge,
    memoryStore,
    diarySummarizer,
    mcpServer,
    emitRuntimeUpdated,
    emitMcpStatusChanged,
    onThemeChanged
  } = deps

  handle(IPC_CHANNELS.memory.getSettings, () => appStore.getMemorySettings())

  handle(IPC_CHANNELS.memory.updateSettings, async (_event, patch: Partial<MemorySettings>) => {
    const next = await appStore.updateMemorySettings(patch)
    await museBridge.updateObserverSettings(next.manualObserverMode, next.observerDebounceMs)
    return next
  })

  handle(IPC_CHANNELS.memory.readCoreMemory, () => memoryStore.readCoreMemory())
  handle(IPC_CHANNELS.memory.writeCoreMemory, (_event, markdown: string) => {
    memoryStore.writeCoreMemory(markdown)
  })

  handle(IPC_CHANNELS.memory.readMuseArchive, (_event, accountId: string) => {
    return memoryStore.readMuseArchive(accountId, appStore.listAccounts())
  })

  handle(IPC_CHANNELS.memory.listDiaries, () => memoryStore.listDiaries())
  handle(IPC_CHANNELS.memory.readDiary, (_event, date: string) => memoryStore.readDiary(date))
  handle(IPC_CHANNELS.memory.writeDiary, (_event, date: string, markdown: string) => {
    memoryStore.writeDiary(date, markdown)
  })

  handle(IPC_CHANNELS.memory.summarizeDiary, async (_event, date: string) => {
    const result = await diarySummarizer.summarizeDate(date)
    return { date: result.date, summary: result.summary }
  })

  handle(
    IPC_CHANNELS.memory.search,
    (_event, query: string, opts?: { limit?: number; dateFrom?: string; dateTo?: string }) => {
      return memoryStore.searchMemory(query, { ...opts, accounts: appStore.listAccounts() })
    }
  )

  handle(IPC_CHANNELS.memory.eraseAccountHistory, (_event, accountId: string) => {
    const result = memoryStore.purgeAccountMemory(accountId)
    return { removedEntries: result.removedEntries }
  })

  handle(IPC_CHANNELS.mcp.getSettings, () => appStore.getMcpSettings())

  handle(
    IPC_CHANNELS.mcp.updateSettings,
    async (_event, patch: Partial<Omit<McpSettings, 'bearerTokenRef'>>) => {
      const prev = appStore.getMcpSettings()
      const next = await appStore.updateMcpSettings(patch)
      await reconcileMcpServer(prev, next, mcpServer, emitMcpStatusChanged, emitRuntimeUpdated)
      return next
    }
  )

  handle(IPC_CHANNELS.mcp.start, async () => {
    const status = await mcpServer.start()
    emitRuntimeUpdated()
    return status
  })

  handle(IPC_CHANNELS.mcp.stop, async () => {
    const status = await mcpServer.stop()
    emitRuntimeUpdated()
    return status
  })

  handle(IPC_CHANNELS.mcp.getStatus, () => mcpServer.getStatus())

  handle(IPC_CHANNELS.mcp.rotateToken, async () => {
    const res = await mcpServer.rotateToken()
    return { tokenPreview: res.tokenPreview }
  })

  handle(IPC_CHANNELS.mcp.getClientSnippets, async () => mcpServer.generateClientSnippets())
  handle(IPC_CHANNELS.mcp.listApprovals, () => mcpServer.listApprovals())

  handle(
    IPC_CHANNELS.mcp.resolveApproval,
    (_event, approvalId: string, decision: Extract<McpApprovalDecision, 'approved' | 'denied'>) => {
      const resolved = mcpServer.resolveApproval(approvalId, decision)
      emitRuntimeUpdated()
      return resolved
    }
  )

  handle(IPC_CHANNELS.settings.get, () => {
    const settings = appStore.getSettings()
    return { ...settings, orchestrator: decorateOrchestratorConfig(settings.orchestrator) }
  })

  handle(IPC_CHANNELS.settings.update, async (_event, patch: Partial<AppSettings>) => {
    const prev = appStore.getSettings()
    const next = await appStore.updateSettings(patch)

    if (prev.theme !== next.theme) onThemeChanged?.(next.theme)

    if (
      prev.memory.manualObserverMode !== next.memory.manualObserverMode ||
      prev.memory.observerDebounceMs !== next.memory.observerDebounceMs
    ) {
      await museBridge.updateObserverSettings(
        next.memory.manualObserverMode,
        next.memory.observerDebounceMs
      )
    }

    const transportChanged = didTransportSettingsChange(prev.isolation, next.isolation)
    const cnLeakChanged =
      Boolean(prev.isolation.blockCnLeakedProxy) !== Boolean(next.isolation.blockCnLeakedProxy)
    if (transportChanged || cnLeakChanged) {
      await runtime.handleProxySettingsChanged({
        cnLeakPolicyOnly: !transportChanged && cnLeakChanged
      })
    }

    if (patch.mcp !== undefined) {
      await reconcileMcpServer(
        prev.mcp,
        next.mcp,
        mcpServer,
        emitMcpStatusChanged,
        emitRuntimeUpdated
      )
    } else {
      emitRuntimeUpdated()
    }

    return { ...next, orchestrator: decorateOrchestratorConfig(next.orchestrator) }
  })
}

export function registerWorkspaceIpc(ctx: IpcRegistrationContext): void {
  registerOrchestratorAndRoomsIpc(ctx)
  registerMemoryMcpAndSettingsIpc(ctx)
}
