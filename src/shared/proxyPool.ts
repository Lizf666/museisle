/**
 * Pure proxy-pool bookkeeping with configurable per-proxy account cap (`0` = unlimited, or `1..3`),
 * `quarantined` state protection, exit-IP leak checks, and live per-IP account usage counters.
 */

import type { CnLeakStatus, ExitIpCollisionCheck, ProxySlotStatus } from './types'

export const UNLIMITED_ACCOUNTS_PER_PROXY = 0
export const MIN_ACCOUNTS_PER_PROXY = 1
export const MAX_ACCOUNTS_PER_PROXY = 3
export const DEFAULT_MAX_ACCOUNTS_PER_PROXY = UNLIMITED_ACCOUNTS_PER_PROXY
export const DEFAULT_PROXY_POOL_ID = 'pool_default'
export const DEFAULT_PROXY_POOL_NAME = '默认代理池'

export interface PoolSlotLike {
  id: string
  poolId?: string
  status: ProxySlotStatus
  assignedAccountId?: string
  assignedAccountIds?: string[]
  lastExitIp?: string
  lastLatencyMs?: number
  lastCheckedAt?: number
  /** Last connectivity failure; cleared by the next successful probe or launch. */
  lastError?: string
  lastCnLeakStatus?: CnLeakStatus
  quarantinedAt?: number
  quarantinedReason?: string
  createdAt?: number
}

export interface ExitIpRecord {
  accountId: string
  accountName: string
  exitIp?: string
  proxySlotId?: string | null
}

export interface PoolAssignmentOptions {
  /** Maximum accounts permitted per proxy slot (`0` = unlimited, or `1..3`). Defaults to `0` (unlimited) when omitted. */
  maxAccountsPerProxy?: number
  /** Skip slots already known to be CN-leaked (`lastCnLeakStatus === 'cn_leaked'`) when assigning new accounts. */
  excludeCnLeaked?: boolean
  /** Account IDs exempt from `excludeCnLeaked` (still prefer clean slots first, but may use CN-leaked slots). */
  cnLeakExemptAccountIds?: ReadonlySet<string>
  /** Optional pool ID restriction: only newly assign slots belonging to this pool. */
  poolId?: string
  /** Accounts bound to a whole pool (`accountId -> poolId`): they only ever receive slots of that pool. */
  accountPoolIds?: ReadonlyMap<string, string>
}

export interface PoolAssignmentPlan<T extends PoolSlotLike> {
  pool: T[]
  assigned: Array<{ accountId: string; slot: T }>
  unassignedAccountIds: string[]
}

export function normalizeSlotPoolId(poolId?: string | null): string {
  const trimmed = poolId?.trim()
  return trimmed || DEFAULT_PROXY_POOL_ID
}

export function clampMaxAccountsPerProxy(
  value: number | undefined,
  fallback: number = DEFAULT_MAX_ACCOUNTS_PER_PROXY
): number {
  const effective = typeof value === 'number' && Number.isFinite(value) ? value : fallback
  const rounded = Math.round(effective)
  if (rounded <= 0) return UNLIMITED_ACCOUNTS_PER_PROXY
  return Math.max(MIN_ACCOUNTS_PER_PROXY, Math.min(MAX_ACCOUNTS_PER_PROXY, rounded))
}

/**
 * Normalize assigned account IDs from both legacy `assignedAccountId` and
 * multi-account `assignedAccountIds` fields into a deduplicated array.
 */
export function getSlotAssignedAccountIds(
  slot: Pick<PoolSlotLike, 'assignedAccountId' | 'assignedAccountIds'>
): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  const push = (id: unknown): void => {
    if (typeof id !== 'string') return
    const trimmed = id.trim()
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    result.push(trimmed)
  }

  if (Array.isArray(slot.assignedAccountIds)) {
    for (const id of slot.assignedAccountIds) push(id)
  }
  if (slot.assignedAccountId) {
    push(slot.assignedAccountId)
  }
  return result
}

function withSlotAssignedAccounts<T extends PoolSlotLike>(
  slot: T,
  accountIds: readonly string[],
  statusOverride?: ProxySlotStatus
): T {
  const unique: string[] = []
  const seen = new Set<string>()
  for (const id of accountIds) {
    if (!id || seen.has(id)) continue
    seen.add(id)
    unique.push(id)
  }
  const status: ProxySlotStatus = statusOverride ?? (unique.length > 0 ? 'assigned' : 'available')
  return {
    ...slot,
    poolId: normalizeSlotPoolId(slot.poolId),
    status,
    assignedAccountId: unique[0],
    assignedAccountIds: unique
  }
}

/** Normalize a proxy slot on read so `poolId`, `assignedAccountIds`, and `assignedAccountId` stay in sync. */
export function normalizePoolSlot<T extends PoolSlotLike>(slot: T): T {
  const poolId = normalizeSlotPoolId(slot.poolId)
  if (slot.status === 'quarantined' || slot.status === 'error') {
    return {
      ...slot,
      poolId,
      assignedAccountId: undefined,
      assignedAccountIds: []
    }
  }
  const ids = getSlotAssignedAccountIds(slot)
  return withSlotAssignedAccounts({ ...slot, poolId }, ids)
}

function cnLeakRank(status?: CnLeakStatus): number {
  if (status === 'clean') return 0
  if (status === 'cn_leaked') return 2
  return 1
}

/**
 * Pick the best healthy candidate slot within a specific proxy pool (used for initial pool binding
 * and optional auto-failover to the next non-CN-leaked node).
 *
 * Priority: not `cn_leaked`, then nodes whose last connection did not fail, then verified `clean`
 * over unchecked, then least loaded, then lowest known latency, then oldest created.
 * Failed nodes stay eligible (they may have recovered) and rotate, least recently tried first.
 */
export function pickBestSlotInPool<T extends PoolSlotLike>(
  slots: readonly T[],
  poolId: string,
  options?: {
    excludeSlotIds?: ReadonlySet<string>
    excludeCnLeaked?: boolean
    maxAccountsPerProxy?: number
    forAccountId?: string
  }
): T | undefined {
  const targetPoolId = normalizeSlotPoolId(poolId)
  const limit = clampMaxAccountsPerProxy(
    options?.maxAccountsPerProxy,
    DEFAULT_MAX_ACCOUNTS_PER_PROXY
  )
  const isUnlimited = limit === UNLIMITED_ACCOUNTS_PER_PROXY
  const excludeCnLeaked = options?.excludeCnLeaked !== false
  const excludeIds = options?.excludeSlotIds

  const candidates = slots.filter((slot) => {
    if (normalizeSlotPoolId(slot.poolId) !== targetPoolId) return false
    if (slot.status === 'quarantined' || slot.status === 'error') return false
    if (excludeIds?.has(slot.id)) return false
    if (excludeCnLeaked && slot.lastCnLeakStatus === 'cn_leaked') return false
    if (!isUnlimited) {
      const ids = getSlotAssignedAccountIds(slot)
      const alreadyBound = Boolean(options?.forAccountId && ids.includes(options.forAccountId))
      if (!alreadyBound && ids.length >= limit) return false
    }
    return true
  })

  if (candidates.length === 0) return undefined

  candidates.sort((a, b) => {
    const leakedDiff =
      Number(a.lastCnLeakStatus === 'cn_leaked') - Number(b.lastCnLeakStatus === 'cn_leaked')
    if (leakedDiff !== 0) return leakedDiff
    const failedDiff = Number(Boolean(a.lastError)) - Number(Boolean(b.lastError))
    if (failedDiff !== 0) return failedDiff
    if (a.lastError && b.lastError) {
      const triedDiff = (a.lastCheckedAt ?? 0) - (b.lastCheckedAt ?? 0)
      if (triedDiff !== 0) return triedDiff
    }
    const cnDiff = cnLeakRank(a.lastCnLeakStatus) - cnLeakRank(b.lastCnLeakStatus)
    if (cnDiff !== 0) return cnDiff
    const loadDiff = getSlotAssignedAccountIds(a).length - getSlotAssignedAccountIds(b).length
    if (loadDiff !== 0) return loadDiff
    const latA =
      typeof a.lastLatencyMs === 'number' && a.lastLatencyMs > 0
        ? a.lastLatencyMs
        : Number.POSITIVE_INFINITY
    const latB =
      typeof b.lastLatencyMs === 'number' && b.lastLatencyMs > 0
        ? b.lastLatencyMs
        : Number.POSITIVE_INFINITY
    if (latA !== latB) return latA - latB
    return (a.createdAt ?? 0) - (b.createdAt ?? 0)
  })

  return candidates[0]
}

/**
 * Assign non-quarantined, non-error proxy slots to accounts using least-loaded balancing.
 * Supports unlimited sharing (`maxAccountsPerProxy === 0`, default) or explicit cap (`1..3`).
 *
 * Rules:
 * - `quarantined` and `error` slots are NEVER assigned to any account and are never auto-cleared.
 * - Existing valid assignments for live accounts in `accountIds` (or kept via `keep`) are preserved
 *   (up to `maxAccountsPerProxy` when a positive cap is set).
 * - Duplicate assignments for the same account across multiple slots are deduplicated (first wins).
 * - Unassigned accounts are balanced least-loaded-first (0-used slots first, then 1-used, etc.),
 *   preferring verified `clean` (non-CN-leaked) slots over unchecked slots over `cn_leaked` slots.
 *   Slots whose last connection failed are used only when no other slot is left.
 * - Accounts listed in `options.accountPoolIds` never receive a slot outside their own pool.
 * - When `excludeCnLeaked` is true, slots marked `cn_leaked` are not newly assigned.
 * - When `options.poolId` is specified, only slots in that pool are used for new assignments.
 */
export function planPoolAssignment<T extends PoolSlotLike>(
  pool: readonly T[],
  accountIds: readonly string[],
  keep: (accountId: string) => boolean = () => false,
  options?: PoolAssignmentOptions
): PoolAssignmentPlan<T> {
  const limit = clampMaxAccountsPerProxy(
    options?.maxAccountsPerProxy,
    DEFAULT_MAX_ACCOUNTS_PER_PROXY
  )
  const isUnlimited = limit === UNLIMITED_ACCOUNTS_PER_PROXY
  const excludeCnLeaked = Boolean(options?.excludeCnLeaked)
  const targetPoolId = options?.poolId ? normalizeSlotPoolId(options.poolId) : undefined
  const listed = new Set(accountIds)
  const held = new Map<string, T>()

  const next = pool.map((slot): T => {
    const normPoolId = normalizeSlotPoolId(slot.poolId)
    // Quarantined and error slots remain untouched and detached from active assignments.
    if (slot.status === 'quarantined' || slot.status === 'error') {
      return { ...slot, poolId: normPoolId, assignedAccountId: undefined, assignedAccountIds: [] }
    }

    const existingIds = getSlotAssignedAccountIds(slot)
    const keptIds: string[] = []
    for (const accountId of existingIds) {
      if (!isUnlimited && keptIds.length >= limit) break
      if (held.has(accountId)) continue
      if (!listed.has(accountId) && !keep(accountId)) continue
      keptIds.push(accountId)
    }

    const copy = withSlotAssignedAccounts({ ...slot, poolId: normPoolId }, keptIds)
    for (const accountId of keptIds) {
      held.set(accountId, copy)
    }
    return copy
  })

  const eligibleSlots = next.filter(
    (slot) =>
      slot.status !== 'quarantined' &&
      slot.status !== 'error' &&
      (!targetPoolId || normalizeSlotPoolId(slot.poolId) === targetPoolId)
  )

  const pickLeastLoadedSlot = (
    requiredPoolId: string | undefined,
    skipCnLeaked: boolean
  ): T | undefined => {
    let best: T | undefined
    let bestFailed = true
    let bestRank = Number.POSITIVE_INFINITY
    let bestLoad = Number.POSITIVE_INFINITY
    for (const slot of eligibleSlots) {
      if (requiredPoolId && normalizeSlotPoolId(slot.poolId) !== requiredPoolId) continue
      if (skipCnLeaked && slot.lastCnLeakStatus === 'cn_leaked') continue
      const load = slot.assignedAccountIds?.length ?? 0
      if (!isUnlimited && load >= limit) continue
      const failed = Boolean(slot.lastError)
      const rank = cnLeakRank(slot.lastCnLeakStatus)
      const better =
        !best ||
        (failed !== bestFailed
          ? !failed
          : load < bestLoad || (load === bestLoad && rank < bestRank))
      if (better) {
        best = slot
        bestFailed = failed
        bestLoad = load
        bestRank = rank
        if (!bestFailed && bestLoad === 0 && bestRank === 0) break
      }
    }
    return best
  }

  const assigned: Array<{ accountId: string; slot: T }> = []
  const unassignedAccountIds: string[] = []

  for (const accountId of listed) {
    const existing = held.get(accountId)
    if (existing) {
      assigned.push({ accountId, slot: existing })
      continue
    }
    const boundPoolId = options?.accountPoolIds?.get(accountId)
    const skipCnLeaked = excludeCnLeaked && !options?.cnLeakExemptAccountIds?.has(accountId)
    const candidate = pickLeastLoadedSlot(
      boundPoolId ? normalizeSlotPoolId(boundPoolId) : undefined,
      skipCnLeaked
    )
    if (!candidate) {
      unassignedAccountIds.push(accountId)
      continue
    }
    const nextIds = [...(candidate.assignedAccountIds ?? []), accountId]
    candidate.assignedAccountIds = nextIds
    candidate.assignedAccountId = nextIds[0]
    candidate.status = 'assigned'
    held.set(accountId, candidate)
    assigned.push({ accountId, slot: candidate })
  }

  return { pool: next, assigned, unassignedAccountIds }
}

/**
 * Bind a specific slot to a specific account.
 * When `maxAccountsPerProxy` is `0` (default), allows any number of accounts on the same healthy slot.
 * Throws if the slot is missing, quarantined, in error state, or exceeds an explicitly configured positive cap.
 */
export function assignSpecificPoolSlot<T extends PoolSlotLike>(
  pool: readonly T[],
  slotId: string,
  accountId: string,
  options?: PoolAssignmentOptions
): { pool: T[]; slot: T } {
  const limit = clampMaxAccountsPerProxy(
    options?.maxAccountsPerProxy,
    DEFAULT_MAX_ACCOUNTS_PER_PROXY
  )
  const target = pool.find((s) => s.id === slotId)
  if (!target) {
    throw new Error(`Proxy slot not found: ${slotId}`)
  }
  if (target.status === 'quarantined') {
    throw new Error(`Proxy slot ${slotId} is quarantined and cannot be assigned`)
  }
  if (target.status === 'error') {
    throw new Error(`Proxy slot ${slotId} is in error state and cannot be assigned`)
  }

  const targetIds = getSlotAssignedAccountIds(target)
  const alreadyBoundHere = targetIds.includes(accountId)
  if (limit > 0 && !alreadyBoundHere && targetIds.length >= limit) {
    if (limit === 1) {
      throw new Error(
        `Proxy slot ${slotId} is already exclusively locked to account ${targetIds[0]}`
      )
    }
    throw new Error(
      `Proxy slot ${slotId} has reached its account limit (${targetIds.length}/${limit})`
    )
  }

  let boundSlot: T | undefined
  const next = pool.map((slot): T => {
    if (slot.id === slotId) {
      const nextIds = alreadyBoundHere ? targetIds : [...targetIds, accountId]
      boundSlot = withSlotAssignedAccounts(slot, nextIds, 'assigned')
      return boundSlot
    }

    // Release this account from any previous slot without disturbing sibling accounts on that slot.
    const prevIds = getSlotAssignedAccountIds(slot)
    if (prevIds.includes(accountId)) {
      const remaining = prevIds.filter((id) => id !== accountId)
      if (slot.status === 'quarantined' || slot.status === 'error') {
        return { ...slot, assignedAccountId: undefined, assignedAccountIds: [] }
      }
      return withSlotAssignedAccounts(slot, remaining)
    }
    return normalizePoolSlot(slot)
  })

  return { pool: next, slot: boundSlot! }
}

/** Release `accountId` from any slot it currently occupies without affecting sibling accounts. */
export function releasePoolSlot<T extends PoolSlotLike>(
  pool: readonly T[],
  accountId: string
): T[] {
  return pool.map((slot) => {
    const prevIds = getSlotAssignedAccountIds(slot)
    if (!prevIds.includes(accountId)) return slot
    if (slot.status === 'quarantined' || slot.status === 'error') {
      return { ...slot, assignedAccountId: undefined, assignedAccountIds: [] }
    }
    const remaining = prevIds.filter((id) => id !== accountId)
    return withSlotAssignedAccounts(slot, remaining)
  })
}

/**
 * Permanently quarantine a proxy slot (e.g. when an account is flagged/banned).
 * Detaches all assigned accounts and marks status as `'quarantined'` so it can never be reassigned.
 */
export function quarantinePoolSlot<T extends PoolSlotLike>(
  pool: readonly T[],
  slotId: string,
  reason = 'Account flagged or banned',
  now = Date.now()
): { pool: T[]; quarantinedSlot?: T; detachedAccountIds: string[] } {
  let quarantinedSlot: T | undefined
  let detachedAccountIds: string[] = []
  const next = pool.map((slot) => {
    if (slot.id !== slotId) return slot
    detachedAccountIds = getSlotAssignedAccountIds(slot)
    quarantinedSlot = {
      ...slot,
      status: 'quarantined',
      assignedAccountId: undefined,
      assignedAccountIds: [],
      quarantinedAt: now,
      quarantinedReason: reason
    }
    return quarantinedSlot
  })
  return { pool: next, quarantinedSlot, detachedAccountIds }
}

/** Explicitly lift quarantine on a proxy slot (manual operator recovery only). */
export function unquarantinePoolSlot<T extends PoolSlotLike>(
  pool: readonly T[],
  slotId: string
): { pool: T[]; restoredSlot?: T } {
  let restoredSlot: T | undefined
  const next = pool.map((slot) => {
    if (slot.id !== slotId) return slot
    restoredSlot = {
      ...slot,
      status: 'available',
      assignedAccountId: undefined,
      assignedAccountIds: [],
      quarantinedAt: undefined,
      quarantinedReason: undefined
    }
    return restoredSlot
  })
  return { pool: next, restoredSlot }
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
  const normalizedExit = params.exitIp?.trim().toLowerCase()
  if (!normalizedExit) {
    return {
      ok: false,
      reason: 'probe_failed',
      message: 'Exit IP probe returned no IP address'
    }
  }

  const normalizedDirect = params.directExitIp?.trim().toLowerCase()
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
  const sameIpPeers: ExitIpRecord[] = []
  const sameSlotPeers: ExitIpRecord[] = []
  let firstCrossSlotPeer: ExitIpRecord | undefined

  for (const other of params.otherAccounts) {
    if (other.accountId === params.accountId) continue
    const otherIp = other.exitIp?.trim().toLowerCase()
    if (!otherIp || otherIp !== normalizedExit) continue

    sameIpPeers.push(other)
    const isIntentionalSameSlot =
      Boolean(params.proxySlotId) &&
      Boolean(other.proxySlotId) &&
      params.proxySlotId === other.proxySlotId

    if (isIntentionalSameSlot) {
      sameSlotPeers.push(other)
    } else if (!firstCrossSlotPeer) {
      firstCrossSlotPeer = other
    }
  }

  const sharedAccountCount = sameIpPeers.length + 1
  const sharedAccountNames = sameIpPeers.map((p) => p.accountName)

  // Unlimited mode (`limit === 0`): never block multi-account IP sharing; report live count only.
  if (limit === UNLIMITED_ACCOUNTS_PER_PROXY) {
    return {
      ok: true,
      exitIp: params.exitIp,
      directExitIp: params.directExitIp,
      sharedAccountCount,
      sharedAccountNames
    }
  }

  if (firstCrossSlotPeer) {
    return {
      ok: false,
      exitIp: params.exitIp,
      directExitIp: params.directExitIp,
      collidingAccountId: firstCrossSlotPeer.accountId,
      collidingAccountName: firstCrossSlotPeer.accountName,
      sharedAccountCount,
      sharedAccountNames,
      reason: 'collides_with_account',
      message: `Exit IP (${params.exitIp}) collides with account "${firstCrossSlotPeer.accountName}" (${firstCrossSlotPeer.accountId}) on a different proxy slot`
    }
  }

  if (sameSlotPeers.length + 1 > limit) {
    const firstPeer = sameSlotPeers[0]!
    return {
      ok: false,
      exitIp: params.exitIp,
      directExitIp: params.directExitIp,
      collidingAccountId: firstPeer.accountId,
      collidingAccountName: firstPeer.accountName,
      sharedAccountCount,
      sharedAccountNames,
      reason: 'collides_with_account',
      message: `Shared proxy exit IP (${params.exitIp}) exceeds max ${limit} accounts per proxy (already used by ${sameSlotPeers.length} peer account(s))`
    }
  }

  return {
    ok: true,
    exitIp: params.exitIp,
    directExitIp: params.directExitIp,
    sharedAccountCount,
    sharedAccountNames
  }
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

/** Serialize async read-modify-write sections (e.g. JSON stores on disk). */
export function createMutex(): <R>(fn: () => Promise<R> | R) => Promise<R> {
  let tail: Promise<unknown> = Promise.resolve()
  return <R>(fn: () => Promise<R> | R): Promise<R> => {
    const run = tail.then(fn, fn)
    tail = run.catch(() => undefined)
    return run
  }
}
