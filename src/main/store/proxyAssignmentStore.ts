/**
 * Account-to-proxy slot assignment, failover restoration, and pool auto-assignment operations.
 *
 * Responsibility: bind, release, restore, and auto-assign proxy slots while keeping account geo-fingerprints aligned
 * Features: proxy pool assignment, failover binding restore, CN-leak-aware auto-assignment
 * Depends on: proxyPool, siteProviders, fingerprintFactory, jsonFile, proxyPoolStore
 */

import {
  assignSpecificPoolSlot,
  normalizeSlotPoolId,
  pickBestSlotInPool,
  planPoolAssignment,
  releasePoolSlot
} from '@shared/proxyPool'
import { providerEnforcesCnLeakBlock } from '@shared/siteProviders'
import type { AppSettings, MuseAccount, ProxySlot } from '@shared/types'
import { alignFingerprintToCountry } from './fingerprintFactory'
import { readJsonFile, writeJsonAtomic } from './jsonFile'
import { getProxyPoolFromDisk, listProxySlotsFromDisk, type StorePaths } from './proxyPoolStore'

export function assignProxySlotOp(params: {
  paths: StorePaths
  isolation: AppSettings['isolation']
  accountId: string
  slotId: string
  opts?: { preservePoolId?: boolean }
}): { account: MuseAccount; slot: ProxySlot } {
  const { paths, isolation, accountId, slotId, opts } = params
  const accounts = readJsonFile<MuseAccount[]>(paths.accountsPath, [], Array.isArray)
  const idx = accounts.findIndex((a) => a.id === accountId)
  if (idx < 0) throw new Error(`Account not found: ${accountId}`)

  const { pool: nextPool, slot } = assignSpecificPoolSlot(
    listProxySlotsFromDisk(paths),
    slotId,
    accountId,
    { maxAccountsPerProxy: isolation.maxAccountsPerProxy }
  )
  writeJsonAtomic(paths.proxyPoolPath, nextPool)

  const prevAccount = accounts[idx]!
  const aligned = alignFingerprintToCountry(prevAccount.fingerprint, slot.lastCountry)
  const matchesPool =
    prevAccount.proxyPoolId &&
    normalizeSlotPoolId(slot.poolId) === normalizeSlotPoolId(prevAccount.proxyPoolId)
  const nextPoolId = opts?.preservePoolId
    ? prevAccount.proxyPoolId
    : matchesPool
      ? prevAccount.proxyPoolId
      : null
  const updatedAccount: MuseAccount = {
    ...prevAccount,
    proxySlotId: slot.id,
    proxyPoolId: nextPoolId,
    fingerprint: aligned.fingerprint,
    updatedAt: Date.now()
  }
  accounts[idx] = updatedAccount
  writeJsonAtomic(paths.accountsPath, accounts)
  return { account: updatedAccount, slot }
}

export function restoreAccountProxyBindingOp(params: {
  paths: StorePaths
  isolation: AppSettings['isolation']
  accountId: string
  binding: Pick<MuseAccount, 'proxySlotId' | 'proxyPoolId' | 'fingerprint'>
}): MuseAccount | undefined {
  const { paths, isolation, accountId, binding } = params
  const accounts = readJsonFile<MuseAccount[]>(paths.accountsPath, [], Array.isArray)
  const idx = accounts.findIndex((a) => a.id === accountId)
  if (idx < 0) return undefined
  const slots = listProxySlotsFromDisk(paths)
  let nextSlots: ProxySlot[]
  if (binding.proxySlotId) {
    try {
      nextSlots = assignSpecificPoolSlot(slots, binding.proxySlotId, accountId, {
        maxAccountsPerProxy: isolation.maxAccountsPerProxy
      }).pool
    } catch {
      return undefined
    }
  } else {
    nextSlots = releasePoolSlot(slots, accountId)
  }
  writeJsonAtomic(paths.proxyPoolPath, nextSlots)
  const restored: MuseAccount = {
    ...accounts[idx]!,
    proxySlotId: binding.proxySlotId,
    proxyPoolId: binding.proxyPoolId ?? null,
    fingerprint: binding.fingerprint,
    updatedAt: Date.now()
  }
  accounts[idx] = restored
  writeJsonAtomic(paths.accountsPath, accounts)
  return restored
}

export function assignBestSlotFromPoolOp(params: {
  paths: StorePaths
  isolation: AppSettings['isolation']
  accountId: string
  poolId: string
  opts?: {
    excludeSlotIds?: ReadonlySet<string>
    excludeCnLeaked?: boolean
    preservePoolBinding?: boolean
  }
}): { account: MuseAccount; slot: ProxySlot } | null {
  const { paths, isolation, accountId, poolId, opts } = params
  const accounts = readJsonFile<MuseAccount[]>(paths.accountsPath, [], Array.isArray)
  const idx = accounts.findIndex((a) => a.id === accountId)
  if (idx < 0) throw new Error(`Account not found: ${accountId}`)

  const normPoolId = normalizeSlotPoolId(poolId)
  const allSlots = listProxySlotsFromDisk(paths)
  const candidate = pickBestSlotInPool(allSlots, normPoolId, {
    excludeSlotIds: opts?.excludeSlotIds,
    excludeCnLeaked: opts?.excludeCnLeaked !== false,
    maxAccountsPerProxy: isolation.maxAccountsPerProxy,
    forAccountId: accountId
  })
  if (!candidate) return null

  const { pool: nextPool, slot } = assignSpecificPoolSlot(allSlots, candidate.id, accountId, {
    maxAccountsPerProxy: isolation.maxAccountsPerProxy
  })
  writeJsonAtomic(paths.proxyPoolPath, nextPool)

  const prevAccount = accounts[idx]!
  const aligned = alignFingerprintToCountry(prevAccount.fingerprint, slot.lastCountry)
  const updatedAccount: MuseAccount = {
    ...prevAccount,
    proxySlotId: slot.id,
    ...(opts?.preservePoolBinding !== false
      ? { proxyPoolId: prevAccount.proxyPoolId ?? normPoolId }
      : {}),
    fingerprint: aligned.fingerprint,
    updatedAt: Date.now()
  }
  accounts[idx] = updatedAccount
  writeJsonAtomic(paths.accountsPath, accounts)
  return { account: updatedAccount, slot }
}

export function releaseAccountProxyOp(paths: StorePaths, accountId: string): MuseAccount {
  const accounts = readJsonFile<MuseAccount[]>(paths.accountsPath, [], Array.isArray)
  const idx = accounts.findIndex((a) => a.id === accountId)
  if (idx < 0) throw new Error(`Account not found: ${accountId}`)

  const nextPool = releasePoolSlot(listProxySlotsFromDisk(paths), accountId)
  writeJsonAtomic(paths.proxyPoolPath, nextPool)

  const updatedAccount: MuseAccount = {
    ...accounts[idx]!,
    proxySlotId: null,
    proxyPoolId: null,
    updatedAt: Date.now()
  }
  accounts[idx] = updatedAccount
  writeJsonAtomic(paths.accountsPath, accounts)
  return updatedAccount
}

export function autoAssignProxyPoolOp(params: {
  paths: StorePaths
  isolation: AppSettings['isolation']
  poolId?: string
}): { assignedCount: number; items: ProxySlot[] } {
  const { paths, isolation, poolId } = params
  const targetPoolId = poolId ? normalizeSlotPoolId(poolId) : undefined
  if (targetPoolId && !getProxyPoolFromDisk(paths, targetPoolId)) {
    throw new Error(`Proxy pool not found: ${poolId}`)
  }
  const accounts = readJsonFile<MuseAccount[]>(paths.accountsPath, [], Array.isArray)
  const activeAccountIds = accounts
    .filter((a) => a.health !== 'quarantined' && a.health !== 'banned')
    .map((a) => a.id)

  const cnLeakExemptAccountIds = new Set(
    accounts.filter((a) => !providerEnforcesCnLeakBlock(a)).map((a) => a.id)
  )
  const plan = planPoolAssignment(listProxySlotsFromDisk(paths), activeAccountIds, undefined, {
    maxAccountsPerProxy: isolation.maxAccountsPerProxy,
    excludeCnLeaked: Boolean(isolation.blockCnLeakedProxy),
    cnLeakExemptAccountIds,
    poolId: targetPoolId,
    accountPoolIds: new Map(
      accounts.flatMap((a): Array<[string, string]> =>
        a.proxyPoolId ? [[a.id, a.proxyPoolId]] : []
      )
    )
  })
  writeJsonAtomic(paths.proxyPoolPath, plan.pool)

  const slotByAccount = new Map(plan.assigned.map((entry) => [entry.accountId, entry.slot]))
  const activeSet = new Set(activeAccountIds)
  const now = Date.now()
  const nextAccounts = accounts.map((account) => {
    const mappedSlot = slotByAccount.get(account.id)
    if (mappedSlot && mappedSlot.id !== account.proxySlotId) {
      const aligned = alignFingerprintToCountry(account.fingerprint, mappedSlot.lastCountry)
      return {
        ...account,
        proxySlotId: mappedSlot.id,
        fingerprint: aligned.fingerprint,
        updatedAt: now
      }
    }
    if (!mappedSlot && activeSet.has(account.id) && account.proxySlotId !== null) {
      return {
        ...account,
        proxySlotId: null,
        updatedAt: now
      }
    }
    return account
  })
  writeJsonAtomic(paths.accountsPath, nextAccounts)
  return { assignedCount: plan.assigned.length, items: plan.pool }
}
