/**
 * Proxy pool and proxy slot persistence operations.
 *
 * Responsibility: read, normalize, create, update, move, remove, and quarantine proxy pools and slots on disk
 * Features: multi-proxy pools, slot CRUD, slot quarantine/restore
 * Depends on: node:crypto, proxyPool, proxyUrl, jsonFile
 */

import { randomUUID } from 'node:crypto'
import {
  DEFAULT_PROXY_POOL_ID,
  DEFAULT_PROXY_POOL_NAME,
  getSlotAssignedAccountIds,
  normalizePoolSlot,
  normalizeSlotPoolId,
  quarantinePoolSlot,
  unquarantinePoolSlot
} from '@shared/proxyPool'
import { parseProxyLine, proxyEndpointIdentity } from '@shared/proxyUrl'
import type {
  CreateProxyPoolInput,
  MuseAccount,
  ProxyCredentials,
  ProxyPool,
  ProxyScheme,
  ProxySlot,
  UpdateProxyPoolInput
} from '@shared/types'
import { readJsonFile, writeJsonAtomic } from './jsonFile'

export interface StorePaths {
  accountsPath: string
  proxyPoolPath: string
  proxyPoolsPath: string
  roomsPath: string
  roomMessagesPath: string
  tasksPath: string
  orchestratorMessagesPath: string
  settingsPath: string
}

export type AddProxySlotEntry = {
  creds: ProxyCredentials
  secretRef?: string
  label?: string
} & Partial<
  Pick<
    ProxySlot,
    | 'poolId'
    | 'syncedFromPoolId'
    | 'protocol'
    | 'coreManaged'
    | 'protocolDetail'
    | 'sourceLabel'
    | 'nodeFingerprint'
    | 'lastExitIp'
    | 'lastCountry'
    | 'lastLatencyMs'
    | 'lastCheckedAt'
    | 'lastError'
    | 'lastCnLeakStatus'
    | 'lastIgCountryCode'
    | 'lastCnLeakError'
    | 'lastCnLeakCheckedAt'
  >
>

export type UpdateProxySlotPatch = Partial<
  Pick<
    ProxySlot,
    | 'poolId'
    | 'syncedFromPoolId'
    | 'label'
    | 'scheme'
    | 'host'
    | 'port'
    | 'username'
    | 'hasPassword'
    | 'sourceLabel'
    | 'nodeFingerprint'
    | 'status'
    | 'secretRef'
    | 'protocol'
    | 'protocolDetail'
    | 'coreManaged'
    | 'lastExitIp'
    | 'lastCountry'
    | 'lastLatencyMs'
    | 'lastCheckedAt'
    | 'lastError'
    | 'lastCnLeakStatus'
    | 'lastIgCountryCode'
    | 'lastCnLeakError'
    | 'lastCnLeakCheckedAt'
    | 'quarantinedAt'
    | 'quarantinedReason'
  >
>

export type UpdateProxyPoolStorePatch = UpdateProxyPoolInput &
  Partial<Pick<ProxyPool, 'lastSyncedAt' | 'lastSyncSummary' | 'lastSyncError'>>

function pickOptionalTrimmed(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function normalizeProxyPoolItem(item: ProxyPool, id: string, now: number): ProxyPool {
  const isDefault = id === DEFAULT_PROXY_POOL_ID
  const fallbackName = isDefault ? DEFAULT_PROXY_POOL_NAME : id
  return {
    id,
    name: pickOptionalTrimmed(item.name) ?? fallbackName,
    note: pickOptionalTrimmed(item.note),
    ...(isDefault ? { isDefault: true } : {}),
    autoFailover: Boolean(item.autoFailover),
    subscriptionUrl: pickOptionalTrimmed(item.subscriptionUrl),
    subscriptionFetchProxy: pickOptionalTrimmed(item.subscriptionFetchProxy),
    lastSyncedAt: typeof item.lastSyncedAt === 'number' ? item.lastSyncedAt : undefined,
    lastSyncSummary: pickOptionalTrimmed(item.lastSyncSummary),
    lastSyncError: pickOptionalTrimmed(item.lastSyncError),
    createdAt: typeof item.createdAt === 'number' ? item.createdAt : now,
    updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : now
  }
}

export function readNormalizedProxyPools(paths: StorePaths): ProxyPool[] {
  const raw = readJsonFile<ProxyPool[]>(paths.proxyPoolsPath, [], Array.isArray)
  const now = Date.now()
  const seen = new Set<string>()
  const pools: ProxyPool[] = []

  for (const item of raw) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id.trim()) {
      continue
    }
    const id = item.id.trim()
    if (seen.has(id)) continue
    seen.add(id)
    pools.push(normalizeProxyPoolItem(item, id, now))
  }

  if (!seen.has(DEFAULT_PROXY_POOL_ID)) {
    pools.unshift({
      id: DEFAULT_PROXY_POOL_ID,
      name: DEFAULT_PROXY_POOL_NAME,
      isDefault: true,
      autoFailover: false,
      createdAt: 0,
      updatedAt: 0
    })
  } else {
    // Always keep the default pool first for predictable UI ordering.
    const defaultIdx = pools.findIndex((p) => p.id === DEFAULT_PROXY_POOL_ID)
    if (defaultIdx > 0) {
      const [def] = pools.splice(defaultIdx, 1)
      pools.unshift(def!)
    }
  }

  return pools
}

export function getProxyPoolFromDisk(paths: StorePaths, poolId: string): ProxyPool | undefined {
  const norm = normalizeSlotPoolId(poolId)
  return readNormalizedProxyPools(paths).find((p) => p.id === norm)
}

export function listProxySlotsFromDisk(paths: StorePaths): ProxySlot[] {
  const validPoolIds = new Set(readNormalizedProxyPools(paths).map((p) => p.id))
  return readJsonFile<ProxySlot[]>(paths.proxyPoolPath, [], Array.isArray).map((slot) => {
    const normalized = normalizePoolSlot(slot)
    if (!validPoolIds.has(normalized.poolId!)) {
      return { ...normalized, poolId: DEFAULT_PROXY_POOL_ID }
    }
    return normalized
  })
}

export function createProxyPoolOp(paths: StorePaths, input: CreateProxyPoolInput): ProxyPool {
  const name = input.name.trim()
  if (!name) {
    throw new Error('代理池名称不能为空')
  }
  const pools = readNormalizedProxyPools(paths)
  const now = Date.now()
  const pool: ProxyPool = {
    id: `pool_${randomUUID().slice(0, 10)}`,
    name,
    note: input.note?.trim() || undefined,
    autoFailover: Boolean(input.autoFailover),
    subscriptionUrl: input.subscriptionUrl?.trim() || undefined,
    subscriptionFetchProxy: input.subscriptionFetchProxy?.trim() || undefined,
    createdAt: now,
    updatedAt: now
  }
  pools.push(pool)
  writeJsonAtomic(paths.proxyPoolsPath, pools)
  return pool
}

function resolveOptionalStringPatch(
  prevValue: string | undefined,
  patchValue: string | null | undefined,
  trim = true
): string | undefined {
  if (patchValue === undefined) return prevValue
  if (patchValue === null) return undefined
  const normalized = trim ? patchValue.trim() : patchValue
  return normalized || undefined
}

export function updateProxyPoolOp(
  paths: StorePaths,
  poolId: string,
  patch: UpdateProxyPoolStorePatch
): ProxyPool {
  const normId = normalizeSlotPoolId(poolId)
  const pools = readNormalizedProxyPools(paths)
  const idx = pools.findIndex((p) => p.id === normId)
  if (idx < 0) {
    throw new Error(`Proxy pool not found: ${poolId}`)
  }
  const prev = pools[idx]!
  const nextName = patch.name !== undefined ? patch.name.trim() : prev.name
  if (!nextName) {
    throw new Error('代理池名称不能为空')
  }

  const updated: ProxyPool = {
    ...prev,
    name: nextName,
    note: resolveOptionalStringPatch(prev.note, patch.note),
    autoFailover:
      patch.autoFailover !== undefined ? Boolean(patch.autoFailover) : prev.autoFailover,
    subscriptionUrl: resolveOptionalStringPatch(prev.subscriptionUrl, patch.subscriptionUrl),
    subscriptionFetchProxy: resolveOptionalStringPatch(
      prev.subscriptionFetchProxy,
      patch.subscriptionFetchProxy
    ),
    lastSyncedAt: patch.lastSyncedAt !== undefined ? patch.lastSyncedAt : prev.lastSyncedAt,
    lastSyncSummary: resolveOptionalStringPatch(prev.lastSyncSummary, patch.lastSyncSummary, false),
    lastSyncError: resolveOptionalStringPatch(prev.lastSyncError, patch.lastSyncError, false),
    updatedAt: Date.now()
  }
  pools[idx] = updated
  writeJsonAtomic(paths.proxyPoolsPath, pools)
  return updated
}

function detachAccountsFromSlot(
  paths: StorePaths,
  slotId: string,
  extraAccountIds: ReadonlySet<string>
): void {
  const currentAccounts = readJsonFile<MuseAccount[]>(paths.accountsPath, [], Array.isArray)
  let accountsChanged = false
  const now = Date.now()
  const nextAccounts = currentAccounts.map((a) => {
    if ((a.proxySlotId === slotId || extraAccountIds.has(a.id)) && a.proxySlotId !== null) {
      accountsChanged = true
      return { ...a, proxySlotId: null, updatedAt: now }
    }
    return a
  })
  if (accountsChanged) {
    writeJsonAtomic(paths.accountsPath, nextAccounts)
  }
}

export function deleteProxyPoolOp(
  paths: StorePaths,
  poolId: string,
  opts?: { deleteSlots?: boolean }
): {
  pools: ProxyPool[]
  items: ProxySlot[]
  removedSlots: ProxySlot[]
  affectedAccountIds: string[]
} {
  const normId = normalizeSlotPoolId(poolId)
  if (normId === DEFAULT_PROXY_POOL_ID) {
    throw new Error('默认代理池不可删除（可重命名或修改配置）')
  }
  const pools = readNormalizedProxyPools(paths)
  if (!pools.some((p) => p.id === normId)) {
    throw new Error(`Proxy pool not found: ${poolId}`)
  }
  const slots = listProxySlotsFromDisk(paths)
  const nextPools = pools.filter((p) => p.id !== normId)
  writeJsonAtomic(paths.proxyPoolsPath, nextPools)

  const removedSlots: ProxySlot[] = []
  const removedSlotIds = new Set<string>()
  const affectedAccountSet = new Set<string>()
  let nextSlots: ProxySlot[]

  if (opts?.deleteSlots) {
    nextSlots = []
    for (const slot of slots) {
      if (normalizeSlotPoolId(slot.poolId) === normId) {
        removedSlots.push(slot)
        removedSlotIds.add(slot.id)
        for (const accId of getSlotAssignedAccountIds(slot)) {
          affectedAccountSet.add(accId)
        }
      } else {
        nextSlots.push(slot)
      }
    }
  } else {
    nextSlots = slots.map((slot) =>
      normalizeSlotPoolId(slot.poolId) === normId
        ? { ...slot, poolId: DEFAULT_PROXY_POOL_ID }
        : slot
    )
  }
  writeJsonAtomic(paths.proxyPoolPath, nextSlots)

  const accounts = readJsonFile<MuseAccount[]>(paths.accountsPath, [], Array.isArray)
  const now = Date.now()
  let accountsChanged = false
  const nextAccounts = accounts.map((acc) => {
    const lostSlot = Boolean(acc.proxySlotId && removedSlotIds.has(acc.proxySlotId))
    const boundDeletedPool = acc.proxyPoolId === normId
    if (!lostSlot && !boundDeletedPool) return acc
    accountsChanged = true
    if (lostSlot) affectedAccountSet.add(acc.id)
    return {
      ...acc,
      ...(lostSlot ? { proxySlotId: null } : {}),
      ...(boundDeletedPool
        ? { proxyPoolId: opts?.deleteSlots ? null : DEFAULT_PROXY_POOL_ID }
        : {}),
      updatedAt: now
    }
  })
  if (accountsChanged) {
    writeJsonAtomic(paths.accountsPath, nextAccounts)
  }

  return {
    pools: nextPools,
    items: nextSlots,
    removedSlots,
    affectedAccountIds: Array.from(affectedAccountSet)
  }
}

export function moveProxySlotsToPoolOp(
  paths: StorePaths,
  slotIds: readonly string[],
  targetPoolId: string
): ProxySlot[] {
  const normTarget = normalizeSlotPoolId(targetPoolId)
  if (!getProxyPoolFromDisk(paths, normTarget)) {
    throw new Error(`Proxy pool not found: ${targetPoolId}`)
  }
  const targetSet = new Set(slotIds)
  const next = listProxySlotsFromDisk(paths).map((slot) =>
    targetSet.has(slot.id) ? { ...slot, poolId: normTarget } : slot
  )
  writeJsonAtomic(paths.proxyPoolPath, next)
  return next
}

export function addProxySlotsOp(
  paths: StorePaths,
  entries: AddProxySlotEntry[]
): { added: ProxySlot[]; items: ProxySlot[] } {
  const validPoolIds = new Set(readNormalizedProxyPools(paths).map((p) => p.id))
  const existing = listProxySlotsFromDisk(paths)
  const seen = new Set(
    existing.map(
      (slot) =>
        `${normalizeSlotPoolId(slot.poolId)}::${slot.nodeFingerprint || proxyEndpointIdentity(slot)}`
    )
  )
  const added: ProxySlot[] = []
  const now = Date.now()

  for (const entry of entries) {
    const rawPoolId = normalizeSlotPoolId(entry.poolId)
    const poolId = validPoolIds.has(rawPoolId) ? rawPoolId : DEFAULT_PROXY_POOL_ID
    const identity = `${poolId}::${entry.nodeFingerprint || proxyEndpointIdentity(entry.creds)}`
    if (seen.has(identity)) continue
    seen.add(identity)
    const slot: ProxySlot = {
      id: `px_${randomUUID().slice(0, 12)}`,
      poolId,
      syncedFromPoolId: entry.syncedFromPoolId,
      label: entry.label,
      scheme: entry.creds.scheme,
      protocol: entry.protocol ?? entry.creds.scheme,
      coreManaged: entry.coreManaged,
      protocolDetail: entry.protocolDetail,
      sourceLabel: entry.sourceLabel,
      nodeFingerprint: entry.nodeFingerprint,
      host: entry.creds.host,
      port: entry.creds.port,
      username: entry.creds.username,
      hasPassword: Boolean(entry.creds.password || entry.coreManaged),
      secretRef: entry.secretRef,
      status: 'available',
      assignedAccountIds: [],
      lastExitIp: entry.lastExitIp,
      lastCountry: entry.lastCountry,
      lastLatencyMs: entry.lastLatencyMs,
      lastCheckedAt: entry.lastCheckedAt,
      lastError: entry.lastError,
      lastCnLeakStatus: entry.lastCnLeakStatus,
      lastIgCountryCode: entry.lastIgCountryCode,
      lastCnLeakError: entry.lastCnLeakError,
      lastCnLeakCheckedAt: entry.lastCnLeakCheckedAt,
      createdAt: now
    }
    existing.push(slot)
    added.push(slot)
  }

  writeJsonAtomic(paths.proxyPoolPath, existing)
  return { added, items: existing }
}

export function parseProxyImportLines(
  rawText: string,
  defaultScheme: ProxyScheme = 'socks5h'
): ProxyCredentials[] {
  const parsed: ProxyCredentials[] = []
  for (const line of rawText.split(/\r?\n/)) {
    const creds = parseProxyLine(line, defaultScheme)
    if (creds) parsed.push(creds)
  }
  return parsed
}

export function updateProxySlotOp(
  paths: StorePaths,
  slotId: string,
  patch: UpdateProxySlotPatch
): ProxySlot | undefined {
  const pool = listProxySlotsFromDisk(paths)
  const idx = pool.findIndex((s) => s.id === slotId)
  if (idx < 0) return undefined
  const updated: ProxySlot = { ...pool[idx]!, ...patch }
  pool[idx] = updated
  writeJsonAtomic(paths.proxyPoolPath, pool)
  return updated
}

export function removeProxySlotOp(paths: StorePaths, slotId: string): ProxySlot[] {
  const pool = listProxySlotsFromDisk(paths)
  const target = pool.find((s) => s.id === slotId)
  const nextPool = pool.filter((s) => s.id !== slotId)
  writeJsonAtomic(paths.proxyPoolPath, nextPool)
  const boundIds = new Set(target ? getSlotAssignedAccountIds(target) : [])
  detachAccountsFromSlot(paths, slotId, boundIds)
  return nextPool
}

export function quarantineProxySlotOp(
  paths: StorePaths,
  slotId: string,
  reason?: string
): ProxySlot {
  const pool = listProxySlotsFromDisk(paths)
  const {
    pool: nextPool,
    quarantinedSlot,
    detachedAccountIds
  } = quarantinePoolSlot(pool, slotId, reason)
  if (!quarantinedSlot) throw new Error(`Proxy slot not found: ${slotId}`)
  writeJsonAtomic(paths.proxyPoolPath, nextPool)
  detachAccountsFromSlot(paths, slotId, new Set(detachedAccountIds))
  return quarantinedSlot
}

export function unquarantineProxySlotOp(paths: StorePaths, slotId: string): ProxySlot {
  const { pool: nextPool, restoredSlot } = unquarantinePoolSlot(
    listProxySlotsFromDisk(paths),
    slotId
  )
  if (!restoredSlot) throw new Error(`Proxy slot not found: ${slotId}`)
  writeJsonAtomic(paths.proxyPoolPath, nextPool)
  return restoredSlot
}
