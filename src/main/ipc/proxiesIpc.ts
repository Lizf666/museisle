/**
 * Proxy pool, proxy slot, built-in core, and subscription IPC handlers.
 *
 * Responsibility: register IPC handlers for proxy pools, node CRUD, raw proxy import, probing, Mihomo core, and subscriptions
 * Features: proxy pools, subscription import/sync, node probing, built-in Mihomo management
 * Depends on: node:crypto, node:fs, node:path, electron, ipc, proxyPool, proxyUrl, subscriptionParser, systemProxy, ipcContext, proxyProbeIpc
 */

import { randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { dialog } from 'electron'
import { IPC_CHANNELS } from '@shared/ipc'
import { getSlotAssignedAccountIds, normalizeSlotPoolId } from '@shared/proxyPool'
import { proxyEndpointIdentity } from '@shared/proxyUrl'
import type {
  CreateProxyPoolInput,
  ProxyCredentials,
  ProxyPool,
  ProxyScheme,
  ProxySlot,
  SubscriptionCheckInput,
  SubscriptionImportInput,
  SubscriptionPreviewInput,
  SyncProxyPoolOptions,
  UpdateProxyPoolInput
} from '@shared/types'
import { detectSystemProxy } from '../isolation/proxy/systemProxy'
import {
  parseSubscriptionContent,
  type ParsedProxyNode
} from '../isolation/subscription/subscriptionParser'
import type { AppStore } from '../store/appStore'
import {
  didFingerprintGeoChange,
  type IpcHandlerDependencies,
  type IpcRegistrationContext
} from './ipcContext'
import { probeAndPersistSlot, probeMultipleSlots } from './proxyProbeIpc'

const MAX_SUBSCRIPTION_FILE_BYTES = 10 * 1024 * 1024

function buildImportSlotEntries(supportedNodes: readonly ParsedProxyNode[]): {
  entries: Parameters<AppStore['addProxySlots']>[0]
  secretPayloadByIdentity: Map<string, string>
} {
  const entries: Parameters<AppStore['addProxySlots']>[0] = []
  const secretPayloadByIdentity = new Map<string, string>()

  for (const node of supportedNodes) {
    if (node.coreManaged && node.coreNode) {
      entries.push({
        creds: { scheme: 'socks5h', host: node.host, port: node.port, password: 'core' },
        label: node.name,
        protocol: node.protocol,
        coreManaged: true,
        protocolDetail: node.protocolDetail,
        nodeFingerprint: node.nodeFingerprint
      })
      secretPayloadByIdentity.set(node.nodeFingerprint, JSON.stringify({ coreNode: node.coreNode }))
      continue
    }
    if (!node.standardCreds) continue
    const identity = proxyEndpointIdentity(node.standardCreds)
    const defaultName = `${node.standardCreds.scheme.toUpperCase()}-${node.host}:${node.port}`
    entries.push({
      creds: node.standardCreds,
      label: node.name !== defaultName ? node.name : undefined,
      protocol: node.standardCreds.scheme,
      coreManaged: false,
      nodeFingerprint: identity
    })
    if (node.standardCreds.password && !secretPayloadByIdentity.has(identity)) {
      secretPayloadByIdentity.set(identity, node.standardCreds.password)
    }
  }
  return { entries, secretPayloadByIdentity }
}

async function persistImportedSecretsOrRollback(params: {
  deps: IpcHandlerDependencies
  added: readonly ProxySlot[]
  secretPayloadByIdentity: ReadonlyMap<string, string>
  createdPoolId?: string
}): Promise<void> {
  const { deps, added, secretPayloadByIdentity, createdPoolId } = params
  const persistedSecretRefs: string[] = []
  try {
    for (const slot of added) {
      const lookupKey = slot.nodeFingerprint || proxyEndpointIdentity(slot)
      const payload = secretPayloadByIdentity.get(lookupKey)
      if (!payload) continue
      const secretRef = `proxy.${slot.id}`
      await deps.secretStore.setSecret(secretRef, payload)
      persistedSecretRefs.push(secretRef)
      await deps.appStore.updateProxySlot(slot.id, { secretRef })
    }
  } catch (err) {
    for (const slot of added) {
      await deps.appStore.removeProxySlot(slot.id).catch(() => undefined)
    }
    for (const ref of persistedSecretRefs) {
      await deps.secretStore.deleteSecret(ref).catch(() => undefined)
    }
    if (createdPoolId) {
      await deps.appStore.deleteProxyPool(createdPoolId).catch(() => undefined)
    }
    throw new Error(
      `加密保存代理凭据失败，已回滚本次导入：${err instanceof Error ? err.message : String(err)}`
    )
  }
}

async function importRawProxiesToPool(params: {
  deps: IpcHandlerDependencies
  rawText: string
  defaultScheme?: ProxyScheme
  poolId?: string
  newPoolName?: string
}): Promise<{
  added: number
  total: number
  poolId: string
  items: ProxySlot[]
  pools: ProxyPool[]
}> {
  const { deps, rawText, defaultScheme, poolId, newPoolName } = params
  const createPoolName = newPoolName?.trim()
  let targetPoolId = normalizeSlotPoolId(poolId)
  if (!createPoolName && !deps.appStore.getProxyPool(targetPoolId)) {
    throw new Error(`Proxy pool not found: ${poolId}`)
  }

  const parsedPayload = parseSubscriptionContent(rawText, { defaultScheme })
  const supportedNodes = parsedPayload.nodes.filter((n) => n.supported)
  const { entries, secretPayloadByIdentity } = buildImportSlotEntries(supportedNodes)

  if (createPoolName) {
    if (entries.length === 0) {
      throw new Error('没有解析到可导入的节点，未新建代理池')
    }
    targetPoolId = (await deps.appStore.createProxyPool({ name: createPoolName })).id
  }

  const res = await deps.appStore.addProxySlots(
    entries.map((entry) => ({ ...entry, poolId: targetPoolId }))
  )
  await persistImportedSecretsOrRollback({
    deps,
    added: res.added,
    secretPayloadByIdentity,
    createdPoolId: createPoolName ? targetPoolId : undefined
  })

  const items = deps.appStore.listProxySlots()
  const pools = deps.appStore.listProxyPools()
  deps.emitRuntimeUpdated()
  return { added: res.added.length, total: items.length, poolId: targetPoolId, items, pools }
}

function registerProxyCoreAndSubscriptionIpc(ctx: IpcRegistrationContext): void {
  const { deps, handle } = ctx
  const { coreManager, subscriptionService, emitRuntimeUpdated } = deps

  handle(IPC_CHANNELS.proxies.detectSystem, async () => detectSystemProxy())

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
    const fileSize = statSync(filePath).size
    if (fileSize > MAX_SUBSCRIPTION_FILE_BYTES) {
      throw new Error(
        `配置文件过大（${(fileSize / (1024 * 1024)).toFixed(1)} MB），仅支持 10 MB 以内的 YAML / OVPN / 节点列表文件`
      )
    }
    return {
      canceled: false,
      fileName: basename(filePath),
      content: readFileSync(filePath, 'utf8')
    }
  })

  handle(
    IPC_CHANNELS.proxies.previewSubscription,
    async (_event, input: SubscriptionPreviewInput) => {
      if (!subscriptionService) throw new Error('订阅解析服务未初始化')
      return await subscriptionService.preview(input)
    }
  )

  handle(IPC_CHANNELS.proxies.checkSubscription, async (_event, input: SubscriptionCheckInput) => {
    if (!subscriptionService) throw new Error('订阅检测服务未初始化')
    return await subscriptionService.check(input)
  })

  handle(
    IPC_CHANNELS.proxies.importSubscription,
    async (_event, input: SubscriptionImportInput) => {
      if (!subscriptionService) throw new Error('订阅导入服务未初始化')
      const res = await subscriptionService.importSelected(input)
      emitRuntimeUpdated()
      return res
    }
  )
}

function registerProxyPoolManagementIpc(ctx: IpcRegistrationContext): void {
  const { deps, handle } = ctx
  const {
    appStore,
    secretStore,
    runtime,
    coreManager,
    subscriptionService,
    emitRuntimeUpdated,
    emitAccountUpdated
  } = deps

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
      if (!subscriptionService) throw new Error('订阅同步服务未初始化')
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
}

export function registerProxiesIpc(ctx: IpcRegistrationContext): void {
  const { deps, handle } = ctx
  const { appStore, secretStore, runtime, coreManager, emitRuntimeUpdated, emitAccountUpdated } =
    deps

  registerProxyPoolManagementIpc(ctx)

  handle(
    IPC_CHANNELS.proxies.import,
    async (
      _event,
      rawText: string,
      defaultScheme?: ProxyScheme,
      poolId?: string,
      newPoolName?: string
    ) => importRawProxiesToPool({ deps, rawText, defaultScheme, poolId, newPoolName })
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
        if (secretRef) await secretStore.deleteSecret(secretRef).catch(() => undefined)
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
    if (!slot) throw new Error(`Proxy slot not found: ${slotId}`)
    const result = await probeAndPersistSlot({ deps, slot })
    emitRuntimeUpdated()
    return result
  })

  handle(IPC_CHANNELS.proxies.probeAll, async (_event, slotIds?: string[]) => {
    return await probeMultipleSlots(deps, slotIds)
  })

  registerProxyCoreAndSubscriptionIpc(ctx)
}
