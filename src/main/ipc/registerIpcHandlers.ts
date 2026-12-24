/**
 * Central IPC handler registration for MuseIsle main process.
 *
 * Binds 100% of `IPC_CHANNELS` in `@shared/ipc` (matching `MuseIsleApi` and `appPreload.ts`)
 * to the main-process services while preserving all anti-chain-ban and `VisibilityGuard`
 * invariants.
 */

import { randomUUID } from 'node:crypto'
import { ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import { IPC_CHANNELS, type McpServerStatus } from '@shared/ipc'
import { getSlotAssignedAccountIds } from '@shared/proxyPool'
import { buildProxyUrl, normalizeProxyUrl, proxyEndpointIdentity } from '@shared/proxyUrl'
import type {
  AppSettings,
  CreateAccountInput,
  McpApprovalDecision,
  McpSettings,
  MemorySettings,
  MuseAccount,
  OrchestratorConfig,
  OrchestratorConfigUpdateInput,
  ProxyCredentials,
  ProxyProbeResult,
  ProxyScheme,
  ProxySlot,
  Room,
  RoomMode,
  RuntimeStatusSnapshot,
  SplitViewLayout,
  TaskRecord,
  ThemeMode,
  UpdateAccountInput,
  ViewBounds
} from '@shared/types'
import { probeProxyUrl, runWithConcurrency } from '../isolation/proxyHealthCheck'
import { detectSystemProxy, resolveConfiguredRelayProxy } from '../isolation/systemProxy'
import type { AccountAvatarService } from '../isolation/accountAvatarService'
import type { ElectronIsolatedRuntime } from '../isolation/viewManager'
import type { MuseIsleMcpServer } from '../mcp/mcpServer'
import type { DiarySummarizer } from '../memory/diarySummarizer'
import type { MemoryStore } from '../memory/memoryStore'
import type { MuseBridge } from '../muse/museBridge'
import type { StaggeredTaskScheduler } from '../muse/staggeredScheduler'
import type { OrchestratorEngine } from '../orchestrator/orchestratorEngine'
import type { RoomEngine } from '../rooms/roomEngine'
import type { AppStore } from '../store/appStore'
import type { SecretStore } from '../store/secretStore'

export interface IpcHandlerDependencies {
  appStore: AppStore
  secretStore: SecretStore
  runtime: ElectronIsolatedRuntime
  avatarService?: AccountAvatarService
  museBridge: MuseBridge
  scheduler: StaggeredTaskScheduler
  orchestratorEngine: OrchestratorEngine
  memoryStore: MemoryStore
  diarySummarizer: DiarySummarizer
  roomEngine: RoomEngine
  mcpServer: MuseIsleMcpServer
  getRuntimeStatus: () => RuntimeStatusSnapshot
  emitRuntimeUpdated: () => void
  emitAccountUpdated: (account: MuseAccount) => void
  emitMcpStatusChanged: (status: McpServerStatus) => void
  onThemeChanged?: (theme: ThemeMode) => void
}

async function resolveSlotProxyUrl(
  slot: ProxySlot,
  secretStore: SecretStore
): Promise<string> {
  let password: string | undefined
  if (slot.hasPassword) {
    if (!slot.secretRef) {
      throw new Error(`Encrypted proxy password unavailable for slot ${slot.id}`)
    }
    const rawSecret = await secretStore.getSecret(slot.secretRef)
    if (rawSecret === null) {
      throw new Error(`Missing encrypted proxy credential for slot ${slot.id}`)
    }
    const trimmed = rawSecret.trim()
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as { password?: string; url?: string }
        if (parsed.url) {
          const normalized = normalizeProxyUrl(parsed.url)
          if (!normalized) {
            throw new Error(`Invalid stored proxy URL for slot ${slot.id}`)
          }
          return normalized
        }
        password = parsed.password
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('Invalid stored proxy URL')) {
          throw err
        }
        password = rawSecret
      }
    } else {
      password = rawSecret
    }
  }

  const built = buildProxyUrl({
    scheme: slot.scheme,
    host: slot.host,
    port: slot.port,
    username: slot.username,
    password
  })
  const normalized = normalizeProxyUrl(built)
  if (!normalized) {
    throw new Error(`Proxy slot ${slot.id} produced an invalid proxy URL`)
  }
  return normalized
}

function didFingerprintGeoChange(
  prev: MuseAccount['fingerprint'],
  next: MuseAccount['fingerprint']
): boolean {
  return (
    prev.timezone !== next.timezone ||
    prev.locale !== next.locale ||
    prev.acceptLanguage !== next.acceptLanguage
  )
}

async function probeAndPersistSlot(
  slot: ProxySlot,
  appStore: AppStore,
  secretStore: SecretStore,
  runtime: ElectronIsolatedRuntime,
  emitAccountUpdated: (account: MuseAccount) => void
): Promise<ProxyProbeResult> {
  let proxyUrl: string
  let relayProxyUrl: string | undefined
  try {
    proxyUrl = await resolveSlotProxyUrl(slot, secretStore)
    relayProxyUrl = resolveConfiguredRelayProxy(appStore.getSettings().isolation)
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    const checkedAt = Date.now()
    await appStore.updateProxySlot(slot.id, {
      lastCheckedAt: checkedAt,
      lastError: error
    })
    return { ok: false, error, checkedAt }
  }

  const result = await probeProxyUrl(proxyUrl, { relayProxyUrl })
  const assignedIds = getSlotAssignedAccountIds(slot)
  const patch: Parameters<AppStore['updateProxySlot']>[1] = {
    lastCheckedAt: result.checkedAt,
    lastLatencyMs: result.latencyMs,
    lastExitIp: result.exitIp ?? slot.lastExitIp,
    lastCountry: result.country ?? slot.lastCountry,
    lastError: result.ok ? undefined : result.error
  }

  if (slot.status === 'error' && result.ok) {
    patch.status = assignedIds.length > 0 ? 'assigned' : 'available'
  }
  await appStore.updateProxySlot(slot.id, patch)

  // If this slot is assigned to one or more accounts in `auto_proxy` mode, immediately align their fingerprints.
  if (result.ok && assignedIds.length > 0) {
    for (const accountId of assignedIds) {
      const prevAccount = appStore.getAccount(accountId)
      if (!prevAccount) continue
      const updatedAccount = await appStore
        .updateAccount(prevAccount.id, {
          lastVerifiedExitIp: result.exitIp ?? prevAccount.lastVerifiedExitIp,
          lastVerifiedCountry: result.country ?? prevAccount.lastVerifiedCountry,
          lastLatencyMs: result.latencyMs ?? prevAccount.lastLatencyMs,
          lastVerifiedAt: result.checkedAt
        })
        .catch(() => undefined)
      if (updatedAccount) {
        if (didFingerprintGeoChange(prevAccount.fingerprint, updatedAccount.fingerprint)) {
          await runtime.destroyAccountView(updatedAccount.id).catch(() => undefined)
        }
        emitAccountUpdated(updatedAccount)
      }
    }
  }

  return result
}

async function reconcileMcpServer(
  prev: McpSettings,
  next: McpSettings,
  mcpServer: MuseIsleMcpServer,
  emitMcpStatusChanged: (status: McpServerStatus) => void,
  emitRuntimeUpdated: () => void
): Promise<void> {
  const status = mcpServer.getStatus()
  if (status.running) {
    if (!next.enabled) {
      await mcpServer.stop()
    } else if (prev.port !== next.port) {
      await mcpServer.stop()
      await mcpServer.start(next.port)
    } else {
      emitMcpStatusChanged(mcpServer.getStatus())
    }
  } else if (next.enabled && !prev.enabled) {
    await mcpServer.start(next.port)
  } else {
    emitMcpStatusChanged(mcpServer.getStatus())
  }
  emitRuntimeUpdated()
}

export function registerIpcHandlers(deps: IpcHandlerDependencies): () => void {
  const {
    appStore,
    secretStore,
    runtime,
    avatarService,
    museBridge,
    scheduler,
    orchestratorEngine,
    memoryStore,
    diarySummarizer,
    roomEngine,
    mcpServer,
    getRuntimeStatus,
    emitRuntimeUpdated,
    emitAccountUpdated,
    emitMcpStatusChanged,
    onThemeChanged
  } = deps

  const registeredHandleChannels: string[] = []
  const handle = <Args extends unknown[], R>(
    channel: string,
    listener: (event: IpcMainInvokeEvent, ...args: Args) => R | Promise<R>
  ): void => {
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, (event, ...args) => listener(event, ...(args as Args)))
    registeredHandleChannels.push(channel)
  }

  const decorateOrchestratorConfig = (config: OrchestratorConfig): OrchestratorConfig => ({
    ...config,
    hasApiKey: secretStore.hasSecret(config.apiKeyRef)
  })

  // ---------------------------------------------------------------------------
  // Accounts
  // ---------------------------------------------------------------------------

  handle(IPC_CHANNELS.accounts.list, () => {
    const accounts = appStore.listAccounts()
    if (!avatarService) return accounts
    return accounts.map((account) => {
      if (account.avatar && !avatarService.hasCachedFile(account.avatar)) {
        return { ...account, avatar: null }
      }
      return account
    })
  })

  handle(IPC_CHANNELS.accounts.create, async (_event, input: CreateAccountInput) => {
    const account = await appStore.createAccount(input)
    emitAccountUpdated(account)
    emitRuntimeUpdated()
    return account
  })

  handle(
    IPC_CHANNELS.accounts.update,
    async (_event, accountId: string, patch: UpdateAccountInput) => {
      const prev = appStore.getAccount(accountId)
      const updated = await appStore.updateAccount(accountId, patch)

      if (prev && prev.visibility !== updated.visibility) {
        await runtime.handleVisibilityChanged(accountId)
        await roomEngine.handleAccountVisibilityChanged(accountId, updated.visibility)
      }

      if (patch.eraseHistoryOnStandalone && updated.visibility === 'standalone') {
        memoryStore.purgeAccountMemory(accountId)
      }

      if (
        prev &&
        (prev.proxySlotId !== updated.proxySlotId ||
          prev.strictProxyOnly !== updated.strictProxyOnly ||
          didFingerprintGeoChange(prev.fingerprint, updated.fingerprint))
      ) {
        await runtime.destroyAccountView(accountId)
        runtime.clearBlockedState(accountId)
      }

      emitAccountUpdated(updated)
      emitRuntimeUpdated()
      return updated
    }
  )

  handle(
    IPC_CHANNELS.accounts.delete,
    async (_event, accountId: string, opts?: { clearPartition?: boolean }) => {
      if (opts?.clearPartition !== false) {
        await runtime.purgeAccountPartition(accountId)
      } else {
        await runtime.destroyAccountView(accountId)
      }
      avatarService?.deleteAvatarFiles(accountId)
      await appStore.deleteAccount(accountId)
      emitRuntimeUpdated()
    }
  )

  handle(IPC_CHANNELS.accounts.quarantine, async (_event, accountId: string, reason?: string) => {
    const result = await runtime.quarantineAccountProxy(accountId, reason)
    emitAccountUpdated(result.account)
    for (const peerId of result.affectedAccountIds ?? []) {
      const peer = appStore.getAccount(peerId)
      if (peer) emitAccountUpdated(peer)
    }
    emitRuntimeUpdated()
    return result
  })

  handle(IPC_CHANNELS.accounts.restore, async (_event, accountId: string) => {
    const updated = await appStore.updateAccount(accountId, {
      health: 'active',
      quarantinedReason: undefined
    })
    runtime.clearBlockedState(accountId)
    emitAccountUpdated(updated)
    emitRuntimeUpdated()
    return updated
  })

  handle(IPC_CHANNELS.accounts.networkAudit, async (_event, accountId: string) => {
    return await runtime.getNetworkAudit(accountId)
  })

  handle(IPC_CHANNELS.accounts.checkCollision, async (_event, accountId: string) => {
    return await runtime.checkAccountCollision(accountId)
  })

  handle(IPC_CHANNELS.accounts.syncAvatar, async (_event, accountId: string) => {
    const account = appStore.getAccount(accountId)
    if (!account) {
      throw new Error(`Account not found: ${accountId}`)
    }
    if (!avatarService) {
      return { found: false, updated: false, account }
    }
    const wc = runtime.getAccountWebContents(accountId)
    if (!wc || wc.isDestroyed()) {
      return { found: false, updated: false, account }
    }
    const result = await avatarService.syncFromWebContents(accountId, wc, { force: true })
    return {
      found: result.found,
      updated: result.updated,
      account: result.account ?? account
    }
  })

  handle(IPC_CHANNELS.accounts.clearAvatar, async (_event, accountId: string) => {
    if (avatarService) {
      return await avatarService.clearAvatar(accountId)
    }
    const updated = await appStore.updateAccount(accountId, { avatar: null })
    emitAccountUpdated(updated)
    return updated
  })

  // ---------------------------------------------------------------------------
  // Proxies
  // ---------------------------------------------------------------------------

  handle(IPC_CHANNELS.proxies.list, () => appStore.listProxySlots())

  handle(
    IPC_CHANNELS.proxies.import,
    async (_event, rawText: string, defaultScheme?: ProxyScheme) => {
      const parsed = appStore.parseImportLines(rawText, defaultScheme)
      const passwordByIdentity = new Map<string, string>()
      for (const creds of parsed) {
        if (creds.password) {
          const identity = proxyEndpointIdentity(creds)
          if (!passwordByIdentity.has(identity)) {
            passwordByIdentity.set(identity, creds.password)
          }
        }
      }

      const res = await appStore.addProxySlots(parsed.map((creds) => ({ creds })))

      for (const slot of res.added) {
        const password = passwordByIdentity.get(proxyEndpointIdentity(slot))
        if (password) {
          const secretRef = `proxy.${slot.id}`
          await secretStore.setSecret(secretRef, password)
          await appStore.updateProxySlot(slot.id, { secretRef })
        }
      }

      const items = appStore.listProxySlots()
      emitRuntimeUpdated()
      return {
        added: res.added.length,
        total: items.length,
        items
      }
    }
  )

  handle(
    IPC_CHANNELS.proxies.add,
    async (_event, input: ProxyCredentials & { label?: string }) => {
      const { label, ...creds } = input
      const secretRef = creds.password ? `proxy.${randomUUID()}` : undefined
      if (secretRef && creds.password) {
        await secretStore.setSecret(secretRef, creds.password)
      }

      const res = await appStore.addProxySlots([{ creds, label, secretRef }])
      const added = res.added[0]
      if (!added) {
        if (secretRef) {
          await secretStore.deleteSecret(secretRef).catch(() => undefined)
        }
        throw new Error('Proxy endpoint already exists in pool')
      }

      emitRuntimeUpdated()
      return added
    }
  )

  handle(IPC_CHANNELS.proxies.remove, async (_event, slotId: string) => {
    const existing = appStore.getProxySlot(slotId)
    const boundAccountIds = existing ? getSlotAssignedAccountIds(existing) : []
    const items = await appStore.removeProxySlot(slotId)
    if (existing?.secretRef) {
      await secretStore.deleteSecret(existing.secretRef).catch(() => undefined)
    }
    for (const accountId of boundAccountIds) {
      await runtime.destroyAccountView(accountId).catch(() => undefined)
      const updatedAccount = appStore.getAccount(accountId)
      if (updatedAccount) emitAccountUpdated(updatedAccount)
    }
    emitRuntimeUpdated()
    return items
  })

  handle(IPC_CHANNELS.proxies.quarantine, async (_event, slotId: string, reason?: string) => {
    const existing = appStore.getProxySlot(slotId)
    const prevOwners = existing ? getSlotAssignedAccountIds(existing) : []
    const slot = await appStore.quarantineProxySlot(slotId, reason)
    for (const ownerId of prevOwners) {
      await runtime.destroyAccountView(ownerId).catch(() => undefined)
      const updatedAccount = appStore.getAccount(ownerId)
      if (updatedAccount) emitAccountUpdated(updatedAccount)
    }
    emitRuntimeUpdated()
    return slot
  })

  handle(IPC_CHANNELS.proxies.unquarantine, async (_event, slotId: string) => {
    const slot = await appStore.unquarantineProxySlot(slotId)
    emitRuntimeUpdated()
    return slot
  })

  handle(IPC_CHANNELS.proxies.assign, async (_event, accountId: string, slotId: string) => {
    const result = await appStore.assignProxySlot(accountId, slotId)
    await runtime.destroyAccountView(accountId).catch(() => undefined)
    runtime.clearBlockedState(accountId)
    emitAccountUpdated(result.account)
    emitRuntimeUpdated()
    return result
  })

  handle(IPC_CHANNELS.proxies.release, async (_event, accountId: string) => {
    const account = await appStore.releaseAccountProxy(accountId)
    await runtime.destroyAccountView(accountId).catch(() => undefined)
    emitAccountUpdated(account)
    emitRuntimeUpdated()
    return account
  })

  handle(IPC_CHANNELS.proxies.autoAssign, async () => {
    const before = new Map(appStore.listAccounts().map((a) => [a.id, a]))
    const result = await appStore.autoAssignProxyPool()
    for (const account of appStore.listAccounts()) {
      const prev = before.get(account.id)
      if (
        prev &&
        (prev.proxySlotId !== account.proxySlotId ||
          didFingerprintGeoChange(prev.fingerprint, account.fingerprint))
      ) {
        await runtime.destroyAccountView(account.id).catch(() => undefined)
        runtime.clearBlockedState(account.id)
        emitAccountUpdated(account)
      }
    }
    emitRuntimeUpdated()
    return result
  })

  handle(IPC_CHANNELS.proxies.probe, async (_event, slotId: string) => {
    const slot = appStore.getProxySlot(slotId)
    if (!slot) {
      throw new Error(`Proxy slot not found: ${slotId}`)
    }
    const result = await probeAndPersistSlot(slot, appStore, secretStore, runtime, emitAccountUpdated)
    emitRuntimeUpdated()
    return result
  })

  handle(IPC_CHANNELS.proxies.probeAll, async (_event, slotIds?: string[]) => {
    const allSlots = appStore.listProxySlots()
    const targets =
      slotIds && slotIds.length > 0
        ? allSlots.filter((slot) => slotIds.includes(slot.id))
        : allSlots

    const entries = await runWithConcurrency(
      targets,
      async (slot) =>
        [
          slot.id,
          await probeAndPersistSlot(slot, appStore, secretStore, runtime, emitAccountUpdated)
        ] as const,
      5
    )
    emitRuntimeUpdated()
    return Object.fromEntries(entries)
  })

  handle(IPC_CHANNELS.proxies.detectSystem, async () => {
    return await detectSystemProxy()
  })

  // ---------------------------------------------------------------------------
  // Views / SplitView / Runtime
  // ---------------------------------------------------------------------------

  handle(
    IPC_CHANNELS.views.activate,
    async (_event, accountId: string, bounds: ViewBounds, slot?: 'primary' | 'secondary') => {
      return await runtime.activateAccount(accountId, bounds, slot)
    }
  )

  const onSetBounds = (
    _event: IpcMainEvent,
    bounds: { primary?: ViewBounds; secondary?: ViewBounds }
  ): void => {
    if (bounds && typeof bounds === 'object') {
      runtime.setBounds(bounds)
    }
  }
  ipcMain.on(IPC_CHANNELS.views.setBounds, onSetBounds)

  handle(IPC_CHANNELS.views.hideAll, async () => {
    await runtime.hideAll()
  })

  handle(IPC_CHANNELS.views.setSplitLayout, async (_event, layout: SplitViewLayout) => {
    return await runtime.setSplitLayout(layout)
  })

  handle(IPC_CHANNELS.views.reload, async (_event, accountId: string) => {
    await runtime.reloadAccount(accountId)
  })

  handle(IPC_CHANNELS.views.openDevTools, async (_event, accountId: string) => {
    await runtime.openDevTools(accountId)
  })

  handle(IPC_CHANNELS.views.navigate, async (_event, accountId: string, url: string) => {
    await runtime.navigateAccount(accountId, url)
  })

  handle(IPC_CHANNELS.views.destroy, async (_event, accountId: string) => {
    await runtime.destroyAccountView(accountId)
  })

  handle(IPC_CHANNELS.views.getRuntimeStatus, () => getRuntimeStatus())

  // ---------------------------------------------------------------------------
  // Orchestrator
  // ---------------------------------------------------------------------------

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

  // ---------------------------------------------------------------------------
  // Collaboration Rooms
  // ---------------------------------------------------------------------------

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
    ) => {
      return await roomEngine.createRoom(input)
    }
  )

  handle(
    IPC_CHANNELS.rooms.update,
    async (
      _event,
      roomId: string,
      patch: Partial<
        Pick<Room, 'name' | 'description' | 'mode' | 'memberAccountIds' | 'orchestratorEnabled'>
      >
    ) => {
      return await roomEngine.updateRoom(roomId, patch)
    }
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

  // ---------------------------------------------------------------------------
  // Memory & Daily Diary
  // ---------------------------------------------------------------------------

  handle(IPC_CHANNELS.memory.getSettings, () => appStore.getMemorySettings())

  handle(
    IPC_CHANNELS.memory.updateSettings,
    async (_event, patch: Partial<MemorySettings>) => {
      const next = await appStore.updateMemorySettings(patch)
      await museBridge.updateObserverSettings(next.manualObserverMode, next.observerDebounceMs)
      return next
    }
  )

  handle(IPC_CHANNELS.memory.readCoreMemory, () => memoryStore.readCoreMemory())

  handle(IPC_CHANNELS.memory.writeCoreMemory, (_event, markdown: string) => {
    memoryStore.writeCoreMemory(markdown)
  })

  handle(IPC_CHANNELS.memory.readMuseArchive, (_event, accountId: string) => {
    return memoryStore.readMuseArchive(accountId, appStore.listAccounts())
  })

  handle(IPC_CHANNELS.memory.listDiaries, () => memoryStore.listDiaries())

  handle(IPC_CHANNELS.memory.readDiary, (_event, date: string) => {
    return memoryStore.readDiary(date)
  })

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
      return memoryStore.searchMemory(query, {
        ...opts,
        accounts: appStore.listAccounts()
      })
    }
  )

  handle(IPC_CHANNELS.memory.eraseAccountHistory, (_event, accountId: string) => {
    const result = memoryStore.purgeAccountMemory(accountId)
    return { removedEntries: result.removedEntries }
  })

  // ---------------------------------------------------------------------------
  // Local MCP Server
  // ---------------------------------------------------------------------------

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

  handle(IPC_CHANNELS.mcp.getClientSnippets, async () => {
    return await mcpServer.generateClientSnippets()
  })

  handle(IPC_CHANNELS.mcp.listApprovals, () => mcpServer.listApprovals())

  handle(
    IPC_CHANNELS.mcp.resolveApproval,
    (_event, approvalId: string, decision: Extract<McpApprovalDecision, 'approved' | 'denied'>) => {
      const resolved = mcpServer.resolveApproval(approvalId, decision)
      emitRuntimeUpdated()
      return resolved
    }
  )

  // ---------------------------------------------------------------------------
  // Global Settings
  // ---------------------------------------------------------------------------

  handle(IPC_CHANNELS.settings.get, () => {
    const settings = appStore.getSettings()
    return {
      ...settings,
      orchestrator: decorateOrchestratorConfig(settings.orchestrator)
    }
  })

  handle(IPC_CHANNELS.settings.update, async (_event, patch: Partial<AppSettings>) => {
    const prev = appStore.getSettings()
    const next = await appStore.updateSettings(patch)

    if (prev.theme !== next.theme) {
      onThemeChanged?.(next.theme)
    }

    if (
      prev.memory.manualObserverMode !== next.memory.manualObserverMode ||
      prev.memory.observerDebounceMs !== next.memory.observerDebounceMs
    ) {
      await museBridge.updateObserverSettings(
        next.memory.manualObserverMode,
        next.memory.observerDebounceMs
      )
    }

    if (
      Boolean(prev.isolation.relayProxyEnabled) !== Boolean(next.isolation.relayProxyEnabled) ||
      (prev.isolation.relayProxyUrl ?? '') !== (next.isolation.relayProxyUrl ?? '')
    ) {
      await runtime.handleProxySettingsChanged()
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

    return {
      ...next,
      orchestrator: decorateOrchestratorConfig(next.orchestrator)
    }
  })

  return () => {
    for (const channel of registeredHandleChannels) {
      ipcMain.removeHandler(channel)
    }
    ipcMain.removeListener(IPC_CHANNELS.views.setBounds, onSetBounds)
  }
}
