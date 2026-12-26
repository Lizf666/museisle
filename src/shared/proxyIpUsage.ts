/**
 * Exit-IP collision detection and live per-IP account usage counters.
 *
 * Responsibility: check exit-IP leak/collision rules and summarize how many accounts share each IP/slot
 * Features: anti-chain-ban exit-IP check, multi-account IP usage display
 * Depends on: proxyPool (slot normalization & capacity clamping), types (domain contracts)
 */

import type { ExitIpCollisionCheck } from './types'
import {
  clampMaxAccountsPerProxy,
  DEFAULT_MAX_ACCOUNTS_PER_PROXY,
  getSlotAssignedAccountIds,
  UNLIMITED_ACCOUNTS_PER_PROXY,
  type PoolSlotLike
} from './proxyPool'

export interface ExitIpRecord {
  accountId: string
  accountName: string
  exitIp?: string
  proxySlotId?: string | null
}

export interface IpUsageAccountLike {
  id: string
  name: string
  proxySlotId: string | null
  lastVerifiedExitIp?: string
}

export interface IpUsageRuntimeLike {
  network?: {
    verifiedExitIp?: string
  }
}

export interface IpUsageSummary {
  exitIp?: string
  count: number
  accountIds: string[]
  accountNames: string[]
}

function normalizeIpKey(ip?: string | null): string | undefined {
  const trimmed = ip?.trim().toLowerCase()
  return trimmed || undefined
}

function classifySameIpPeers(params: {
  accountId: string
  proxySlotId?: string | null
  normalizedExit: string
  otherAccounts: readonly ExitIpRecord[]
}): {
  sameIpPeers: ExitIpRecord[]
  sameSlotPeers: ExitIpRecord[]
  firstCrossSlotPeer?: ExitIpRecord
} {
  const sameIpPeers: ExitIpRecord[] = []
  const sameSlotPeers: ExitIpRecord[] = []
  let firstCrossSlotPeer: ExitIpRecord | undefined

  for (const other of params.otherAccounts) {
    if (other.accountId === params.accountId) continue
    const otherIp = normalizeIpKey(other.exitIp)
    if (!otherIp || otherIp !== params.normalizedExit) continue

    sameIpPeers.push(other)
    const isSameSlot =
      Boolean(params.proxySlotId) &&
      Boolean(other.proxySlotId) &&
      params.proxySlotId === other.proxySlotId

    if (isSameSlot) {
      sameSlotPeers.push(other)
    } else if (!firstCrossSlotPeer) {
      firstCrossSlotPeer = other
    }
  }

  return { sameIpPeers, sameSlotPeers, firstCrossSlotPeer }
}

/**
 * Verify that an account's probed exit IP:
 * 1. Is non-empty (`probe_failed` otherwise).
 * 2. Never matches the host's direct exit IP (`matches_direct_ip`).
 * 3. Counts all peer accounts currently using the same `exitIp` (`sharedAccountCount` / `sharedAccountNames`).
 * 4. When `maxAccountsPerProxy === 0` (default, unlimited), allows arbitrary multi-account IP sharing
 *    (both same-slot and cross-slot) while reporting how many accounts share the IP.
 * 5. When an explicit positive cap (`1..3`) is set, blocks cross-slot collisions and same-slot over-cap.
 */
export function detectExitIpCollision(params: {
  accountId: string
  proxySlotId?: string | null
  exitIp: string | undefined
  directExitIp?: string
  otherAccounts: readonly ExitIpRecord[]
  maxAccountsPerProxy?: number
}): ExitIpCollisionCheck {
  const normalizedExit = normalizeIpKey(params.exitIp)
  if (!normalizedExit) {
    return {
      ok: false,
      reason: 'probe_failed',
      message: 'Exit IP probe returned no IP address'
    }
  }

  const normalizedDirect = normalizeIpKey(params.directExitIp)
  if (normalizedDirect && normalizedExit === normalizedDirect) {
    return {
      ok: false,
      exitIp: params.exitIp,
      directExitIp: params.directExitIp,
      reason: 'matches_direct_ip',
      message: `Proxy exit IP (${params.exitIp}) matches the host direct IP; blocking launch to prevent leak`
    }
  }

  const limit = clampMaxAccountsPerProxy(params.maxAccountsPerProxy, DEFAULT_MAX_ACCOUNTS_PER_PROXY)
  const { sameIpPeers, sameSlotPeers, firstCrossSlotPeer } = classifySameIpPeers({
    accountId: params.accountId,
    proxySlotId: params.proxySlotId,
    normalizedExit,
    otherAccounts: params.otherAccounts
  })

  const sharedAccountCount = sameIpPeers.length + 1
  const sharedAccountNames = sameIpPeers.map((p) => p.accountName)
  const base = {
    exitIp: params.exitIp,
    directExitIp: params.directExitIp,
    sharedAccountCount,
    sharedAccountNames
  }

  if (limit === UNLIMITED_ACCOUNTS_PER_PROXY) {
    return { ok: true, ...base }
  }

  if (firstCrossSlotPeer) {
    return {
      ok: false,
      ...base,
      collidingAccountId: firstCrossSlotPeer.accountId,
      collidingAccountName: firstCrossSlotPeer.accountName,
      reason: 'collides_with_account',
      message: `Exit IP (${params.exitIp}) collides with account "${firstCrossSlotPeer.accountName}" (${firstCrossSlotPeer.accountId}) on a different proxy slot`
    }
  }

  if (sameSlotPeers.length + 1 > limit) {
    const firstPeer = sameSlotPeers[0]!
    return {
      ok: false,
      ...base,
      collidingAccountId: firstPeer.accountId,
      collidingAccountName: firstPeer.accountName,
      reason: 'collides_with_account',
      message: `Shared proxy exit IP (${params.exitIp}) exceeds max ${limit} accounts per proxy (already used by ${sameSlotPeers.length} peer account(s))`
    }
  }

  return { ok: true, ...base }
}

/**
 * Resolve an account's best known exit IP from live runtime, account record, or bound proxy slot.
 */
export function resolveAccountEffectiveExitIp(
  account: IpUsageAccountLike,
  slotById: ReadonlyMap<string, Pick<PoolSlotLike, 'id' | 'lastExitIp'>>,
  runtimeByAccountId?: Readonly<Record<string, IpUsageRuntimeLike | undefined>>
): string | undefined {
  const runtimeIp = runtimeByAccountId?.[account.id]?.network?.verifiedExitIp?.trim()
  if (runtimeIp) return runtimeIp
  const accIp = account.lastVerifiedExitIp?.trim()
  if (accIp) return accIp
  if (account.proxySlotId) {
    const slotIp = slotById.get(account.proxySlotId)?.lastExitIp?.trim()
    if (slotIp) return slotIp
  }
  return undefined
}

/**
 * Count how many accounts are currently using the same exit IP (across all proxy slots)
 * or bound to the same proxy slot when no exit IP has been probed yet.
 */
export function getAccountIpUsage(
  account: IpUsageAccountLike,
  accounts: readonly IpUsageAccountLike[],
  proxies: readonly PoolSlotLike[],
  runtimeByAccountId?: Readonly<Record<string, IpUsageRuntimeLike | undefined>>
): IpUsageSummary & { peerNames: string[] } {
  const slotById = new Map(proxies.map((s) => [s.id, s]))
  const targetIp = resolveAccountEffectiveExitIp(account, slotById, runtimeByAccountId)
  const targetIpKey = normalizeIpKey(targetIp)

  const matchedIds: string[] = []
  const matchedNames: string[] = []
  const seen = new Set<string>()
  const add = (acc: IpUsageAccountLike): void => {
    if (seen.has(acc.id)) return
    seen.add(acc.id)
    matchedIds.push(acc.id)
    matchedNames.push(acc.name)
  }

  if (targetIpKey || account.proxySlotId) {
    add(account)
  }

  for (const other of accounts) {
    if (other.id === account.id) continue
    if (account.proxySlotId && other.proxySlotId === account.proxySlotId) {
      add(other)
      continue
    }
    if (targetIpKey) {
      const otherIpKey = normalizeIpKey(
        resolveAccountEffectiveExitIp(other, slotById, runtimeByAccountId)
      )
      if (otherIpKey && otherIpKey === targetIpKey) {
        add(other)
      }
    }
  }

  return {
    exitIp: targetIp,
    count: matchedIds.length,
    accountIds: matchedIds,
    accountNames: matchedNames,
    peerNames: matchedNames.filter((_, idx) => matchedIds[idx] !== account.id)
  }
}

/**
 * Count how many accounts are currently using a proxy slot OR any other slot sharing its `lastExitIp`.
 */
export function getSlotIpUsage(
  slot: PoolSlotLike,
  accounts: readonly IpUsageAccountLike[],
  proxies: readonly PoolSlotLike[],
  runtimeByAccountId?: Readonly<Record<string, IpUsageRuntimeLike | undefined>>
): IpUsageSummary & {
  slotBoundCount: number
  slotBoundNames: string[]
  crossSlotCount: number
} {
  const slotById = new Map(proxies.map((s) => [s.id, s]))
  const accountById = new Map(accounts.map((a) => [a.id, a]))
  const slotIpKey = normalizeIpKey(slot.lastExitIp)

  const slotBoundIds = getSlotAssignedAccountIds(slot)
  const slotBoundNames = slotBoundIds.map((id) => accountById.get(id)?.name ?? id.slice(0, 8))

  const allIds: string[] = []
  const allNames: string[] = []
  const seen = new Set<string>()
  const add = (id: string, name: string): void => {
    if (seen.has(id)) return
    seen.add(id)
    allIds.push(id)
    allNames.push(name)
  }

  for (let i = 0; i < slotBoundIds.length; i += 1) {
    add(slotBoundIds[i]!, slotBoundNames[i]!)
  }

  if (slotIpKey) {
    for (const acc of accounts) {
      if (seen.has(acc.id)) continue
      const accIpKey = normalizeIpKey(
        resolveAccountEffectiveExitIp(acc, slotById, runtimeByAccountId)
      )
      if (accIpKey && accIpKey === slotIpKey) {
        add(acc.id, acc.name)
      }
    }
  }

  return {
    exitIp: slot.lastExitIp,
    count: allIds.length,
    accountIds: allIds,
    accountNames: allNames,
    slotBoundCount: slotBoundIds.length,
    slotBoundNames,
    crossSlotCount: Math.max(0, allIds.length - slotBoundIds.length)
  }
}
