/**
 * Atomic persisted application store facade for MuseIsle.
 *
 * Responsibility: serialize cross-file reads/writes under a mutex and delegate to account, proxy pool, proxy assignment, collaboration, and settings stores
 * Features: accounts, proxy pools/slots, rooms, tasks, orchestrator chat history, settings persistence
 * Depends on: node:path, proxyPool, jsonFile, fingerprintFactory, settingsStore, proxyPoolStore, proxyAssignmentStore, accountStoreOps, collaborationStoreOps
 */

import { join } from 'node:path'
import { createMutex } from '@shared/proxyPool'
import type {
  AppSettings,
  CreateAccountInput,
  CreateProxyPoolInput,
  McpSettings,
  MemorySettings,
  MuseAccount,
  OrchestratorConfig,
  OrchestratorMessage,
  ProxyCredentials,
  ProxyPool,
  ProxyScheme,
  ProxySlot,
  Room,
  RoomMessage,
  RoomMode,
  TaskRecord,
  UpdateAccountInput
} from '@shared/types'
import {
  createAccountOp,
  deleteAccountOp,
  listAccountsFromDisk,
  migrateStaleChromeVersionsOp,
  quarantineAccountOp,
  updateAccountOp
} from './accountStoreOps'
import {
  appendOrchestratorMessageOp,
  appendRoomMessageOp,
  clearOrchestratorMessagesOp,
  createRoomOp,
  deleteRoomOp,
  listOrchestratorMessagesOp,
  listRoomMessagesOp,
  listRoomsOp,
  listTasksOp,
  updateRoomOp,
  upsertTaskOp
} from './collaborationStoreOps'
import {
  alignFingerprintToCountry,
  createDeterministicFingerprint,
  type CreateFingerprintOptions
} from './fingerprintFactory'
import { readJsonFile, writeJsonAtomic } from './jsonFile'
import {
  assignBestSlotFromPoolOp,
  assignProxySlotOp,
  autoAssignProxyPoolOp,
  releaseAccountProxyOp,
  restoreAccountProxyBindingOp
} from './proxyAssignmentStore'
import {
  addProxySlotsOp,
  createProxyPoolOp,
  deleteProxyPoolOp,
  getProxyPoolFromDisk,
  listProxySlotsFromDisk,
  moveProxySlotsToPoolOp,
  parseProxyImportLines,
  quarantineProxySlotOp,
  readNormalizedProxyPools,
  removeProxySlotOp,
  unquarantineProxySlotOp,
  updateProxyPoolOp,
  updateProxySlotOp,
  type AddProxySlotEntry,
  type StorePaths,
  type UpdateProxyPoolStorePatch,
  type UpdateProxySlotPatch
} from './proxyPoolStore'
import { DEFAULT_MCP_PORT, createDefaultSettings, isRecord, mergeSettings } from './settingsStore'

export {
  DEFAULT_MCP_PORT,
  alignFingerprintToCountry,
  createDefaultSettings,
  createDeterministicFingerprint,
  type CreateFingerprintOptions
}

export class AppStore {
  private readonly paths: StorePaths
  private readonly withLock = createMutex()

  constructor(private readonly dataDir: string) {
    this.paths = {
      accountsPath: join(dataDir, 'accounts.json'),
      proxyPoolPath: join(dataDir, 'proxy-pool.json'),
      proxyPoolsPath: join(dataDir, 'proxy-pools.json'),
      roomsPath: join(dataDir, 'rooms.json'),
      roomMessagesPath: join(dataDir, 'room-messages.json'),
      tasksPath: join(dataDir, 'tasks.json'),
      orchestratorMessagesPath: join(dataDir, 'orchestrator-messages.json'),
      settingsPath: join(dataDir, 'settings.json')
    }
  }

  getDataDir(): string {
    return this.dataDir
  }

  getSettings(): AppSettings {
    const raw = readJsonFile<unknown>(this.paths.settingsPath, null, isRecord)
    const merged = mergeSettings(raw)
    if (
      isRecord(raw) &&
      (raw.themeDefaultMigratedV2 !== true || raw.unlimitedIpSharingMigratedV1 !== true)
    ) {
      try {
        writeJsonAtomic(this.paths.settingsPath, merged)
      } catch {
        // Ignore best-effort migration persistence failure on read-only paths.
      }
    }
    return merged
  }

  async updateSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
    return this.withLock(() => {
      const current = this.getSettings()
      const merged = mergeSettings({
        ...current,
        ...patch,
        isolation: { ...current.isolation, ...(patch.isolation ?? {}) },
        memory: { ...current.memory, ...(patch.memory ?? {}) },
        mcp: { ...current.mcp, ...(patch.mcp ?? {}), host: '127.0.0.1' },
        orchestrator: { ...current.orchestrator, ...(patch.orchestrator ?? {}) }
      })
      if (merged.isolation.staggerMaxMs < merged.isolation.staggerMinMs) {
        merged.isolation.staggerMaxMs = merged.isolation.staggerMinMs
      }
      writeJsonAtomic(this.paths.settingsPath, merged)
      return merged
    })
  }

  getOrchestratorConfig(): OrchestratorConfig {
    return this.getSettings().orchestrator
  }

  async updateOrchestratorConfig(patch: Partial<OrchestratorConfig>): Promise<OrchestratorConfig> {
    const next = await this.updateSettings({
      orchestrator: { ...this.getOrchestratorConfig(), ...patch }
    })
    return next.orchestrator
  }

  getMemorySettings(): MemorySettings {
    return this.getSettings().memory
  }

  async updateMemorySettings(patch: Partial<MemorySettings>): Promise<MemorySettings> {
    const next = await this.updateSettings({
      memory: { ...this.getMemorySettings(), ...patch }
    })
    return next.memory
  }

  getMcpSettings(): McpSettings {
    return this.getSettings().mcp
  }

  async updateMcpSettings(patch: Partial<McpSettings>): Promise<McpSettings> {
    const next = await this.updateSettings({
      mcp: { ...this.getMcpSettings(), ...patch, host: '127.0.0.1' }
    })
    return next.mcp
  }

  listAccounts(): MuseAccount[] {
    return listAccountsFromDisk(this.paths)
  }

  getAccount(accountId: string): MuseAccount | undefined {
    return this.listAccounts().find((a) => a.id === accountId)
  }

  async migrateStaleChromeVersions(): Promise<number> {
    return this.withLock(() => migrateStaleChromeVersionsOp(this.paths))
  }

  async createAccount(input: CreateAccountInput): Promise<MuseAccount> {
    return this.withLock(() =>
      createAccountOp({ paths: this.paths, isolation: this.getSettings().isolation, input })
    )
  }

  async updateAccount(accountId: string, patch: UpdateAccountInput): Promise<MuseAccount> {
    return this.withLock(() =>
      updateAccountOp({
        paths: this.paths,
        isolation: this.getSettings().isolation,
        accountId,
        patch
      })
    )
  }

  async deleteAccount(accountId: string): Promise<void> {
    await this.withLock(() => deleteAccountOp(this.paths, accountId))
  }

  async quarantineAccount(
    accountId: string,
    reason = 'Flagged or banned by upstream'
  ): Promise<{ account: MuseAccount; proxySlot?: ProxySlot; affectedAccountIds: string[] }> {
    return this.withLock(() => quarantineAccountOp(this.paths, accountId, reason))
  }

  listProxyPools(): ProxyPool[] {
    return readNormalizedProxyPools(this.paths)
  }

  getProxyPool(poolId: string): ProxyPool | undefined {
    return getProxyPoolFromDisk(this.paths, poolId)
  }

  async createProxyPool(input: CreateProxyPoolInput): Promise<ProxyPool> {
    return this.withLock(() => createProxyPoolOp(this.paths, input))
  }

  async updateProxyPool(poolId: string, patch: UpdateProxyPoolStorePatch): Promise<ProxyPool> {
    return this.withLock(() => updateProxyPoolOp(this.paths, poolId, patch))
  }

  async deleteProxyPool(
    poolId: string,
    opts?: { deleteSlots?: boolean }
  ): Promise<{
    pools: ProxyPool[]
    items: ProxySlot[]
    removedSlots: ProxySlot[]
    affectedAccountIds: string[]
  }> {
    return this.withLock(() => deleteProxyPoolOp(this.paths, poolId, opts))
  }

  listProxySlots(): ProxySlot[] {
    return listProxySlotsFromDisk(this.paths)
  }

  getProxySlot(slotId: string): ProxySlot | undefined {
    return this.listProxySlots().find((s) => s.id === slotId)
  }

  async moveProxySlotsToPool(
    slotIds: readonly string[],
    targetPoolId: string
  ): Promise<ProxySlot[]> {
    return this.withLock(() => moveProxySlotsToPoolOp(this.paths, slotIds, targetPoolId))
  }

  async addProxySlots(
    entries: AddProxySlotEntry[]
  ): Promise<{ added: ProxySlot[]; items: ProxySlot[] }> {
    return this.withLock(() => addProxySlotsOp(this.paths, entries))
  }

  parseImportLines(rawText: string, defaultScheme: ProxyScheme = 'socks5h'): ProxyCredentials[] {
    return parseProxyImportLines(rawText, defaultScheme)
  }

  async updateProxySlot(
    slotId: string,
    patch: UpdateProxySlotPatch
  ): Promise<ProxySlot | undefined> {
    return this.withLock(() => updateProxySlotOp(this.paths, slotId, patch))
  }

  async removeProxySlot(slotId: string): Promise<ProxySlot[]> {
    return this.withLock(() => removeProxySlotOp(this.paths, slotId))
  }

  async quarantineProxySlot(slotId: string, reason?: string): Promise<ProxySlot> {
    return this.withLock(() => quarantineProxySlotOp(this.paths, slotId, reason))
  }

  async unquarantineProxySlot(slotId: string): Promise<ProxySlot> {
    return this.withLock(() => unquarantineProxySlotOp(this.paths, slotId))
  }

  async assignProxySlot(
    accountId: string,
    slotId: string,
    opts?: { preservePoolId?: boolean }
  ): Promise<{ account: MuseAccount; slot: ProxySlot }> {
    return this.withLock(() =>
      assignProxySlotOp({
        paths: this.paths,
        isolation: this.getSettings().isolation,
        accountId,
        slotId,
        opts
      })
    )
  }

  async restoreAccountProxyBinding(
    accountId: string,
    binding: Pick<MuseAccount, 'proxySlotId' | 'proxyPoolId' | 'fingerprint'>
  ): Promise<MuseAccount | undefined> {
    return this.withLock(() =>
      restoreAccountProxyBindingOp({
        paths: this.paths,
        isolation: this.getSettings().isolation,
        accountId,
        binding
      })
    )
  }

  async assignBestSlotFromPool(
    accountId: string,
    poolId: string,
    opts?: {
      excludeSlotIds?: ReadonlySet<string>
      excludeCnLeaked?: boolean
      preservePoolBinding?: boolean
    }
  ): Promise<{ account: MuseAccount; slot: ProxySlot } | null> {
    return this.withLock(() =>
      assignBestSlotFromPoolOp({
        paths: this.paths,
        isolation: this.getSettings().isolation,
        accountId,
        poolId,
        opts
      })
    )
  }

  async releaseAccountProxy(accountId: string): Promise<MuseAccount> {
    return this.withLock(() => releaseAccountProxyOp(this.paths, accountId))
  }

  async autoAssignProxyPool(
    poolId?: string
  ): Promise<{ assignedCount: number; items: ProxySlot[] }> {
    return this.withLock(() =>
      autoAssignProxyPoolOp({
        paths: this.paths,
        isolation: this.getSettings().isolation,
        poolId
      })
    )
  }

  listRooms(): Room[] {
    return listRoomsOp(this.paths)
  }

  getRoom(roomId: string): Room | undefined {
    return this.listRooms().find((r) => r.id === roomId)
  }

  async createRoom(input: {
    name: string
    description?: string
    mode?: RoomMode
    memberAccountIds: string[]
    orchestratorEnabled?: boolean
  }): Promise<Room> {
    return this.withLock(() => createRoomOp(this.paths, input))
  }

  async updateRoom(
    roomId: string,
    patch: Partial<
      Pick<Room, 'name' | 'description' | 'mode' | 'memberAccountIds' | 'orchestratorEnabled'>
    >
  ): Promise<Room> {
    return this.withLock(() => updateRoomOp(this.paths, roomId, patch))
  }

  async deleteRoom(roomId: string): Promise<void> {
    await this.withLock(() => deleteRoomOp(this.paths, roomId))
  }

  listRoomMessages(roomId: string): RoomMessage[] {
    return listRoomMessagesOp(this.paths, roomId)
  }

  async appendRoomMessage(message: RoomMessage): Promise<RoomMessage> {
    return this.withLock(() => appendRoomMessageOp(this.paths, message))
  }

  listTasks(): TaskRecord[] {
    return listTasksOp(this.paths)
  }

  getTask(taskId: string): TaskRecord | undefined {
    return this.listTasks().find((t) => t.id === taskId)
  }

  async upsertTask(task: TaskRecord): Promise<TaskRecord> {
    return this.withLock(() => upsertTaskOp(this.paths, task))
  }

  listOrchestratorMessages(sessionId = 'default'): OrchestratorMessage[] {
    return listOrchestratorMessagesOp(this.paths, sessionId)
  }

  async appendOrchestratorMessage(message: OrchestratorMessage): Promise<OrchestratorMessage> {
    return this.withLock(() => appendOrchestratorMessageOp(this.paths, message))
  }

  async clearOrchestratorMessages(sessionId = 'default'): Promise<void> {
    await this.withLock(() => clearOrchestratorMessagesOp(this.paths, sessionId))
  }
}
