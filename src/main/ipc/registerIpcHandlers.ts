/**
 * Central IPC handler registration for MuseIsle main process.
 *
 * Binds 100% of `IPC_CHANNELS` in `@shared/ipc` (matching `MuseIsleApi` and `appPreload.ts`)
 * to the main-process services while preserving all anti-chain-ban and `VisibilityGuard`
 * invariants.
 */

import { randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { dialog, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import { IPC_CHANNELS, type McpServerStatus } from '@shared/ipc'
import { getSlotAssignedAccountIds, normalizeSlotPoolId } from '@shared/proxyPool'
import { isLoopbackProxyUrl, proxyEndpointIdentity } from '@shared/proxyUrl'
import type {
  AppSettings,
  CreateAccountInput,
  CreateProxyPoolInput,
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
  SubscriptionCheckInput,
  SubscriptionImportInput,
  SubscriptionPreviewInput,
  SyncProxyPoolOptions,
  TaskRecord,
  ThemeMode,
  UpdateAccountInput,
  UpdateProxyPoolInput,
  ViewBounds
} from '@shared/types'
import type { AccountAvatarService } from '../isolation/accountAvatarService'
import { resolveOutboundBypassInterface } from '../isolation/proxy/networkInterface'
import type { ProxyCoreManager } from '../isolation/proxyCoreManager'
import {
  NODE_CONNECT_TIMEOUT_MS,
  probeProxyUrl,
  runWithConcurrency
} from '../isolation/proxy/proxyHealthCheck'
import {
  buildMihomoNodeFromStandardUrl,
  loadSlotCoreNode,
  resolveStandardSlotProxyUrl
} from '../isolation/proxy/slotResolver'
import { parseSubscriptionContent } from '../isolation/subscription/subscriptionParser'
import type { SubscriptionService } from '../isolation/subscription/subscriptionService'
import { detectSystemProxy, resolveConfiguredRelayProxy } from '../isolation/proxy/systemProxy'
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
  coreManager?: ProxyCoreManager
  subscriptionService?: SubscriptionService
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

function didFingerprintDeviceChange(
  prev: MuseAccount['fingerprint'],
  next: MuseAccount['fingerprint']
): boolean {
  return (
    prev.profileSeed !== next.profileSeed ||
    prev.userAgent !== next.userAgent ||
    prev.devicePresetId !== next.devicePresetId ||
    prev.deviceOs !== next.deviceOs ||
    prev.hardwareConcurrency !== next.hardwareConcurrency ||
    prev.deviceMemory !== next.deviceMemory ||
    prev.noiseSeed !== next.noiseSeed ||
    prev.screen.width !== next.screen.width ||
    prev.screen.height !== next.screen.height ||
    prev.webgl?.vendor !== next.webgl?.vendor ||
    prev.webgl?.renderer !== next.webgl?.renderer
  )
}

async function persistProbeResultForSlot(
  slot: ProxySlot,
  result: ProxyProbeResult,
  appStore: AppStore,
  runtime: ElectronIsolatedRuntime,
  emitAccountUpdated: (account: MuseAccount) => void
): Promise<ProxyProbeResult> {
  const assignedIds = getSlotAssignedAccountIds(slot)
  const patch: Parameters<AppStore['updateProxySlot']>[1] = {
    lastCheckedAt: result.checkedAt,
    lastLatencyMs: result.latencyMs,
    lastExitIp: result.exitIp ?? slot.lastExitIp,
    lastCountry: result.country ?? slot.lastCountry,
    lastError: result.ok ? undefined : result.error,
    ...(result.cnLeakStatus
      ? {
          lastCnLeakStatus: result.cnLeakStatus,
          lastIgCountryCode: result.igCountryCode,
          lastCnLeakError: result.cnLeakError,
          lastCnLeakCheckedAt: result.checkedAt
        }
      : {})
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

async function probeAndPersistSlot(
  slot: ProxySlot,
  appStore: AppStore,
  secretStore: SecretStore,
  runtime: ElectronIsolatedRuntime,
  emitAccountUpdated: (account: MuseAccount) => void,
  coreManager?: ProxyCoreManager,
  preboundLocalUrl?: string
): Promise<ProxyProbeResult> {
  const isolation = appStore.getSettings().isolation
  const checkCnLeak = isolation.checkCnLeakOnProbe !== false

  let result: ProxyProbeResult
  try {
    if (preboundLocalUrl) {
      result = await probeProxyUrl(preboundLocalUrl, {
        checkCnLeak,
        timeoutMs: NODE_CONNECT_TIMEOUT_MS
      })
    } else if (slot.coreManaged) {
      const liveUrl = coreManager?.getSlotTunnelUrl(slot.id)
      if (liveUrl) {
        result = await probeProxyUrl(liveUrl, { checkCnLeak, timeoutMs: NODE_CONNECT_TIMEOUT_MS })
      } else {
        if (!coreManager) {
          throw new Error(
            `Built-in proxy core unavailable for ${slot.protocol ?? 'core'} slot ${slot.id}`
          )
        }
        const coreNode = await loadSlotCoreNode(slot, secretStore)
        const relayProxyUrl = isolation.chainCoreThroughRelay
          ? resolveConfiguredRelayProxy(isolation)
          : undefined
        const chainThroughRelay = Boolean(isolation.chainCoreThroughRelay && relayProxyUrl)
        const outboundInterface = await resolveOutboundBypassInterface({
          bypassHostTun: isolation.bypassHostTun,
          bypassTunInterface: isolation.bypassTunInterface,
          chainThroughRelay
        })
        result = await coreManager.withTempListeners(
          [{ key: slot.id, node: coreNode }],
          async (urlMap, startupErrorMap) => {
            const startupErr = startupErrorMap.get(slot.id)
            if (startupErr) {
              return { ok: false, error: startupErr, checkedAt: Date.now() }
            }
            const tempUrl = urlMap.get(slot.id)
            if (!tempUrl) {
              return { ok: false, error: '未能启动内置代理核心临时监听端口', checkedAt: Date.now() }
            }
            return await probeProxyUrl(tempUrl, { checkCnLeak, timeoutMs: NODE_CONNECT_TIMEOUT_MS })
          },
          {
            relayProxyUrl,
            chainThroughRelay,
            outboundInterface
          }
        )
      }
    } else {
      const proxyUrl = await resolveStandardSlotProxyUrl(slot, secretStore)
      const relayProxyUrl = resolveConfiguredRelayProxy(isolation)
      const liveUrl = coreManager?.getSlotTunnelUrl(slot.id)
      if (liveUrl) {
        result = await probeProxyUrl(liveUrl, { checkCnLeak, timeoutMs: NODE_CONNECT_TIMEOUT_MS })
      } else if (
        isolation.bypassHostTun !== false &&
        !relayProxyUrl &&
        !isLoopbackProxyUrl(proxyUrl) &&
        coreManager?.resolveCoreBinary()
      ) {
        const outboundInterface = await resolveOutboundBypassInterface({
          bypassHostTun: isolation.bypassHostTun,
          bypassTunInterface: isolation.bypassTunInterface,
          chainThroughRelay: false
        })
        const stdCoreNode = outboundInterface
          ? buildMihomoNodeFromStandardUrl(slot.id, proxyUrl)
          : null
        if (outboundInterface && stdCoreNode) {
          result = await coreManager.withTempListeners(
            [{ key: slot.id, node: stdCoreNode }],
            async (urlMap, startupErrorMap) => {
              const startupErr = startupErrorMap.get(slot.id)
              if (startupErr) {
                return { ok: false, error: startupErr, checkedAt: Date.now() }
              }
              const tempUrl = urlMap.get(slot.id)
              if (!tempUrl) {
                return {
                  ok: false,
                  error: '未能启动内置代理核心临时监听端口',
                  checkedAt: Date.now()
                }
              }
              return await probeProxyUrl(tempUrl, {
                checkCnLeak,
                timeoutMs: NODE_CONNECT_TIMEOUT_MS
              })
            },
            { outboundInterface }
          )
        } else {
          result = await probeProxyUrl(proxyUrl, {
            relayProxyUrl,
            checkCnLeak,
            timeoutMs: NODE_CONNECT_TIMEOUT_MS
          })
        }
      } else {
        result = await probeProxyUrl(proxyUrl, {
          relayProxyUrl,
          checkCnLeak,
          timeoutMs: NODE_CONNECT_TIMEOUT_MS
        })
      }
    }
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    const checkedAt = Date.now()
    await appStore.updateProxySlot(slot.id, {
      lastCheckedAt: checkedAt,
      lastError: error
    })
    return { ok: false, error, checkedAt }
  }

  return await persistProbeResultForSlot(slot, result, appStore, runtime, emitAccountUpdated)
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
    coreManager,
    subscriptionService,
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

      if (patch.clearBrowserData) {
        await runtime.purgeAccountPartition(accountId)
        runtime.clearBlockedState(accountId)
      } else if (
        prev &&
        (prev.proxySlotId !== updated.proxySlotId ||
          prev.strictProxyOnly !== updated.strictProxyOnly ||
          didFingerprintGeoChange(prev.fingerprint, updated.fingerprint) ||
          didFingerprintDeviceChange(prev.fingerprint, updated.fingerprint))
      ) {
        await runtime.destroyAccountView(accountId)
        runtime.clearBlockedState(accountId)
      } else if (prev && prev.proxyPoolId !== updated.proxyPoolId) {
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

  handle(IPC_CHANNELS.proxies.listPools, () => appStore.listProxyPools())

  handle(IPC_CHANNELS.proxies.createPool, async (_event, input: CreateProxyPoolInput) => {
    const pool = await appStore.createProxyPool(input)
    emitRuntimeUpdated()
    return pool
  })

  handle(
    IPC_CHANNELS.proxies.updatePool,
    async (_event, poolId: string, patch: UpdateProxyPoolInput) => {
      const pool = await appStore.updateProxyPool(poolId, patch)
      emitRuntimeUpdated()
      return pool
    }
  )

  handle(
    IPC_CHANNELS.proxies.deletePool,
    async (_event, poolId: string, opts?: { deleteSlots?: boolean }) => {
      const res = await appStore.deleteProxyPool(poolId, opts)
      for (const slot of res.removedSlots) {
        await coreManager?.stopSlotTunnel(slot.id).catch(() => undefined)
        if (slot.secretRef) {
          await secretStore.deleteSecret(slot.secretRef).catch(() => undefined)
        }
      }
      for (const accountId of res.affectedAccountIds) {
        await runtime.destroyAccountView(accountId).catch(() => undefined)
        const updatedAccount = appStore.getAccount(accountId)
        if (updatedAccount) emitAccountUpdated(updatedAccount)
      }
      emitRuntimeUpdated()
      return { pools: res.pools, items: res.items }
    }
  )

  handle(
    IPC_CHANNELS.proxies.syncPool,
    async (_event, poolId: string, opts?: SyncProxyPoolOptions) => {
      if (!subscriptionService) {
        throw new Error('订阅同步服务未初始化')
      }
      const res = await subscriptionService.syncPoolSubscription(poolId, opts)
      void runtime.handleSlotCredentialsUpdated(res.credentialChangedSlotIds)
      emitRuntimeUpdated()
      return res
    }
  )

  handle(
    IPC_CHANNELS.proxies.moveSlotsToPool,
    async (_event, slotIds: string[], targetPoolId: string) => {
      const items = await appStore.moveProxySlotsToPool(slotIds, targetPoolId)
      emitRuntimeUpdated()
      return items
    }
  )

  handle(
    IPC_CHANNELS.proxies.import,
    async (
      _event,
      rawText: string,
      defaultScheme?: ProxyScheme,
      poolId?: string,
      newPoolName?: string
    ) => {
      const createPoolName = newPoolName?.trim()
      let targetPoolId = normalizeSlotPoolId(poolId)
      if (!createPoolName && !appStore.getProxyPool(targetPoolId)) {
        throw new Error(`Proxy pool not found: ${poolId}`)
      }

      const parsedPayload = parseSubscriptionContent(rawText, { defaultScheme })
      const supportedNodes = parsedPayload.nodes.filter((n) => n.supported)

      const entries: Parameters<AppStore['addProxySlots']>[0] = []
      const secretPayloadByIdentity = new Map<string, string>()

      for (const node of supportedNodes) {
        if (node.coreManaged && node.coreNode) {
          entries.push({
            creds: {
              scheme: 'socks5h',
              host: node.host,
              port: node.port,
              password: 'core'
            },
            label: node.name,
            protocol: node.protocol,
            coreManaged: true,
            protocolDetail: node.protocolDetail,
            nodeFingerprint: node.nodeFingerprint
          })
          secretPayloadByIdentity.set(
            node.nodeFingerprint,
            JSON.stringify({ coreNode: node.coreNode })
          )
        } else if (node.standardCreds) {
          const identity = proxyEndpointIdentity(node.standardCreds)
          entries.push({
            creds: node.standardCreds,
            label:
              node.name !== `${node.standardCreds.scheme.toUpperCase()}-${node.host}:${node.port}`
                ? node.name
                : undefined,
            protocol: node.standardCreds.scheme,
            coreManaged: false,
            nodeFingerprint: identity
          })
          if (node.standardCreds.password && !secretPayloadByIdentity.has(identity)) {
            secretPayloadByIdentity.set(identity, node.standardCreds.password)
          }
        }
      }

      if (createPoolName) {
        if (entries.length === 0) {
          throw new Error('没有解析到可导入的节点，未新建代理池')
        }
        targetPoolId = (await appStore.createProxyPool({ name: createPoolName })).id
      }
      const res = await appStore.addProxySlots(
        entries.map((entry) => ({ ...entry, poolId: targetPoolId }))
      )

      const persistedSecretRefs: string[] = []
      try {
        for (const slot of res.added) {
          const lookupKey = slot.nodeFingerprint || proxyEndpointIdentity(slot)
          const payload = secretPayloadByIdentity.get(lookupKey)
          if (payload) {
            const secretRef = `proxy.${slot.id}`
            await secretStore.setSecret(secretRef, payload)
            persistedSecretRefs.push(secretRef)
            await appStore.updateProxySlot(slot.id, { secretRef })
          }
        }
      } catch (err) {
        for (const slot of res.added) {
          await appStore.removeProxySlot(slot.id).catch(() => undefined)
        }
        for (const ref of persistedSecretRefs) {
          await secretStore.deleteSecret(ref).catch(() => undefined)
        }
        if (createPoolName) {
          await appStore.deleteProxyPool(targetPoolId).catch(() => undefined)
        }
        throw new Error(
          `加密保存代理凭据失败，已回滚本次导入：${err instanceof Error ? err.message : String(err)}`
        )
      }

      const items = appStore.listProxySlots()
      const pools = appStore.listProxyPools()
      emitRuntimeUpdated()
      return {
        added: res.added.length,
        total: items.length,
        poolId: targetPoolId,
        items,
        pools
      }
    }
  )

  handle(
    IPC_CHANNELS.proxies.add,
    async (_event, input: ProxyCredentials & { label?: string; poolId?: string }) => {
      const { label, poolId, ...creds } = input
      const secretRef = creds.password ? `proxy.${randomUUID()}` : undefined
      if (secretRef && creds.password) {
        await secretStore.setSecret(secretRef, creds.password)
      }

      const res = await appStore.addProxySlots([
        { creds, label, secretRef, poolId: normalizeSlotPoolId(poolId) }
      ])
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
    await coreManager?.stopSlotTunnel(slotId).catch(() => undefined)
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
    await coreManager?.stopSlotTunnel(slotId).catch(() => undefined)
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

  handle(IPC_CHANNELS.proxies.autoAssign, async (_event, poolId?: string) => {
    const before = new Map(appStore.listAccounts().map((a) => [a.id, a]))
    const result = await appStore.autoAssignProxyPool(poolId)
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
    const result = await probeAndPersistSlot(
      slot,
      appStore,
      secretStore,
      runtime,
      emitAccountUpdated,
      coreManager
    )
    emitRuntimeUpdated()
    return result
  })

  handle(IPC_CHANNELS.proxies.probeAll, async (_event, slotIds?: string[]) => {
    const allSlots = appStore.listProxySlots()
    const targets =
      slotIds && slotIds.length > 0
        ? allSlots.filter((slot) => slotIds.includes(slot.id))
        : allSlots

    const results: Record<string, ProxyProbeResult> = {}
    const directTargets: ProxySlot[] = []
    const idleCoreSlots: ProxySlot[] = []

    for (const slot of targets) {
      if (slot.coreManaged && !coreManager?.getSlotTunnelUrl(slot.id)) {
        idleCoreSlots.push(slot)
      } else {
        directTargets.push(slot)
      }
    }

    if (directTargets.length > 0) {
      const entries = await runWithConcurrency(
        directTargets,
        async (slot) =>
          [
            slot.id,
            await probeAndPersistSlot(
              slot,
              appStore,
              secretStore,
              runtime,
              emitAccountUpdated,
              coreManager
            )
          ] as const,
        5
      )
      for (const [id, res] of entries) {
        results[id] = res
      }
    }

    if (idleCoreSlots.length > 0) {
      const batchNodes: Array<{ slot: ProxySlot; coreNode: Record<string, unknown> }> = []
      for (const slot of idleCoreSlots) {
        try {
          const coreNode = await loadSlotCoreNode(slot, secretStore)
          batchNodes.push({ slot, coreNode })
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err)
          const checkedAt = Date.now()
          await appStore.updateProxySlot(slot.id, { lastCheckedAt: checkedAt, lastError: error })
          results[slot.id] = { ok: false, error, checkedAt }
        }
      }

      if (batchNodes.length > 0 && coreManager) {
        const isolation = appStore.getSettings().isolation
        let relayProxyUrl: string | undefined
        try {
          relayProxyUrl = isolation.chainCoreThroughRelay
            ? resolveConfiguredRelayProxy(isolation)
            : undefined
        } catch {
          relayProxyUrl = undefined
        }
        const chainThroughRelay = Boolean(isolation.chainCoreThroughRelay && relayProxyUrl)
        const outboundInterface = await resolveOutboundBypassInterface({
          bypassHostTun: isolation.bypassHostTun,
          bypassTunInterface: isolation.bypassTunInterface,
          chainThroughRelay
        })
        try {
          await coreManager.withTempListeners(
            batchNodes.map((b) => ({ key: b.slot.id, node: b.coreNode })),
            async (urlMap, startupErrorMap) => {
              const entries = await runWithConcurrency(
                batchNodes,
                async ({ slot }) => {
                  const startupErr = startupErrorMap.get(slot.id)
                  if (startupErr) {
                    const checkedAt = Date.now()
                    await appStore.updateProxySlot(slot.id, {
                      lastCheckedAt: checkedAt,
                      lastError: startupErr
                    })
                    return [slot.id, { ok: false, error: startupErr, checkedAt }] as const
                  }
                  return [
                    slot.id,
                    await probeAndPersistSlot(
                      slot,
                      appStore,
                      secretStore,
                      runtime,
                      emitAccountUpdated,
                      coreManager,
                      urlMap.get(slot.id)
                    )
                  ] as const
                },
                5
              )
              for (const [id, res] of entries) {
                results[id] = res
              }
            },
            {
              relayProxyUrl,
              chainThroughRelay,
              outboundInterface
            }
          )
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err)
          const checkedAt = Date.now()
          for (const { slot } of batchNodes) {
            await appStore.updateProxySlot(slot.id, { lastCheckedAt: checkedAt, lastError: error })
            results[slot.id] = { ok: false, error, checkedAt }
          }
        }
      } else if (batchNodes.length > 0) {
        const error = '内置代理核心服务不可用'
        const checkedAt = Date.now()
        for (const { slot } of batchNodes) {
          await appStore.updateProxySlot(slot.id, { lastCheckedAt: checkedAt, lastError: error })
          results[slot.id] = { ok: false, error, checkedAt }
        }
      }
    }

    emitRuntimeUpdated()
    return results
  })

  handle(IPC_CHANNELS.proxies.detectSystem, async () => {
    return await detectSystemProxy()
  })

  handle(IPC_CHANNELS.proxies.getCoreStatus, async () => {
    if (!coreManager) {
      return {
        available: false,
        engine: 'mihomo' as const,
        supportedProtocols: [],
        error: '内置代理核心管理器未初始化'
      }
    }
    return await coreManager.getStatus()
  })

  handle(IPC_CHANNELS.proxies.ensureCore, async (_event, opts?: { forceDownload?: boolean }) => {
    if (!coreManager) {
      return {
        available: false,
        engine: 'mihomo' as const,
        supportedProtocols: [],
        error: '内置代理核心管理器未初始化'
      }
    }
    return await coreManager.ensureCoreBinary(opts)
  })

  handle(IPC_CHANNELS.proxies.pickSubscriptionFile, async () => {
    const res = await dialog.showOpenDialog({
      title: '选择 Clash / Mihomo YAML 或 OpenVPN (.ovpn) 配置文件',
      properties: ['openFile'],
      filters: [
        { name: '代理订阅与配置文件', extensions: ['yaml', 'yml', 'ovpn', 'txt', 'conf'] },
        { name: '所有文件', extensions: ['*'] }
      ]
    })
    if (res.canceled || res.filePaths.length === 0) {
      return { canceled: true }
    }
    const filePath = res.filePaths[0]!
    const MAX_SUBSCRIPTION_FILE_BYTES = 10 * 1024 * 1024
    const fileSize = statSync(filePath).size
    if (fileSize > MAX_SUBSCRIPTION_FILE_BYTES) {
      throw new Error(
        `配置文件过大（${(fileSize / (1024 * 1024)).toFixed(1)} MB），仅支持 10 MB 以内的 YAML / OVPN / 节点列表文件`
      )
    }
    const content = readFileSync(filePath, 'utf8')
    return {
      canceled: false,
      fileName: basename(filePath),
      content
    }
  })

  handle(
    IPC_CHANNELS.proxies.previewSubscription,
    async (_event, input: SubscriptionPreviewInput) => {
      if (!subscriptionService) {
        throw new Error('订阅解析服务未初始化')
      }
      return await subscriptionService.preview(input)
    }
  )

  handle(IPC_CHANNELS.proxies.checkSubscription, async (_event, input: SubscriptionCheckInput) => {
    if (!subscriptionService) {
      throw new Error('订阅检测服务未初始化')
    }
    return await subscriptionService.check(input)
  })

  handle(
    IPC_CHANNELS.proxies.importSubscription,
    async (_event, input: SubscriptionImportInput) => {
      if (!subscriptionService) {
        throw new Error('订阅导入服务未初始化')
      }
      const res = await subscriptionService.importSelected(input)
      emitRuntimeUpdated()
      return res
    }
  )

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

    const transportSettingsChanged =
      Boolean(prev.isolation.relayProxyEnabled) !== Boolean(next.isolation.relayProxyEnabled) ||
      (prev.isolation.relayProxyUrl ?? '') !== (next.isolation.relayProxyUrl ?? '') ||
      Boolean(prev.isolation.chainCoreThroughRelay) !==
        Boolean(next.isolation.chainCoreThroughRelay) ||
      Boolean(prev.isolation.bypassHostTun ?? true) !==
        Boolean(next.isolation.bypassHostTun ?? true) ||
      (prev.isolation.bypassTunInterface ?? '') !== (next.isolation.bypassTunInterface ?? '') ||
      (prev.isolation.proxyCoreBinaryPath ?? '') !== (next.isolation.proxyCoreBinaryPath ?? '')
    const cnLeakPolicyChanged =
      Boolean(prev.isolation.blockCnLeakedProxy) !== Boolean(next.isolation.blockCnLeakedProxy)

    if (transportSettingsChanged || cnLeakPolicyChanged) {
      await runtime.handleProxySettingsChanged({
        cnLeakPolicyOnly: !transportSettingsChanged && cnLeakPolicyChanged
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
