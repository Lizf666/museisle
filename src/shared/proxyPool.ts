/**
 * Pure proxy-pool bookkeeping with configurable per-proxy account cap (`0` = unlimited, or `1..3`),
 * `quarantined` state protection, least-loaded slot selection, and async mutex helper.
 *
 * Responsibility: normalize slots, pick optimal pool nodes, plan pool assignments, manage quarantine
 * Features: multi-proxy pools, auto-failover candidate ranking, quarantine protection
 * Depends on: types (domain contracts)
 */

import type { CnLeakStatus, ProxySlotStatus } from './types'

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

function positiveLatencyOrInfinity(ms: number | undefined): number {
  return typeof ms === 'number' && ms > 0 ? ms : Number.POSITIVE_INFINITY
}

function compareCandidateSlots(a: PoolSlotLike, b: PoolSlotLike): number {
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

  // Compare before subtracting: two untested nodes would give `Infinity - Infinity = NaN`.
  const latA = positiveLatencyOrInfinity(a.lastLatencyMs)
  const latB = positiveLatencyOrInfinity(b.lastLatencyMs)
  if (latA !== latB) return latA - latB

  return (a.createdAt ?? 0) - (b.createdAt ?? 0)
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
  candidates.sort(compareCandidateSlots)
  return candidates[0]
}

function isSlotBetterThanBest(
  candidate: { failed: boolean; load: number; rank: number },
  best: { failed: boolean; load: number; rank: number } | undefined
): boolean {
  if (!best) return true
  if (candidate.failed !== best.failed) return !candidate.failed
  return candidate.load < best.load || (candidate.load === best.load && candidate.rank < best.rank)
}

function pickLeastLoadedEligibleSlot<T extends PoolSlotLike>(params: {
  eligibleSlots: readonly T[]
  requiredPoolId: string | undefined
  skipCnLeaked: boolean
  isUnlimited: boolean
  limit: number
}): T | undefined {
  const { eligibleSlots, requiredPoolId, skipCnLeaked, isUnlimited, limit } = params
  let best: { slot: T; failed: boolean; load: number; rank: number } | undefined

  for (const slot of eligibleSlots) {
    if (requiredPoolId && normalizeSlotPoolId(slot.poolId) !== requiredPoolId) continue
    if (skipCnLeaked && slot.lastCnLeakStatus === 'cn_leaked') continue
    const load = slot.assignedAccountIds?.length ?? 0
    if (!isUnlimited && load >= limit) continue

    const candidate = {
      failed: Boolean(slot.lastError),
      load,
      rank: cnLeakRank(slot.lastCnLeakStatus)
    }
    if (isSlotBetterThanBest(candidate, best)) {
      best = { slot, ...candidate }
      if (!best.failed && best.load === 0 && best.rank === 0) break
    }
  }
  return best?.slot
}

function normalizeExistingAssignments<T extends PoolSlotLike>(params: {
  pool: readonly T[]
  listed: ReadonlySet<string>
  keep: (accountId: string) => boolean
  isUnlimited: boolean
  limit: number
}): { next: T[]; held: Map<string, T> } {
  const { pool, listed, keep, isUnlimited, limit } = params
  const held = new Map<string, T>()

  const next = pool.map((slot): T => {
    const normPoolId = normalizeSlotPoolId(slot.poolId)
    if (slot.status === 'quarantined' || slot.status === 'error') {
      return { ...slot, poolId: normPoolId, assignedAccountId: undefined, assignedAccountIds: [] }
    }

    const keptIds: string[] = []
    for (const accountId of getSlotAssignedAccountIds(slot)) {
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

  return { next, held }
}

function bindAccountOnSlot<T extends PoolSlotLike>(
  candidate: T,
  accountId: string,
  held: Map<string, T>
): void {
  const nextIds = [...(candidate.assignedAccountIds ?? []), accountId]
  candidate.assignedAccountIds = nextIds
  candidate.assignedAccountId = nextIds[0]
  candidate.status = 'assigned'
  held.set(accountId, candidate)
}

/**
 * Assign non-quarantined, non-error proxy slots to accounts using least-loaded balancing.
 * Supports unlimited sharing (`maxAccountsPerProxy === 0`, default) or explicit cap (`1..3`).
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
  const accountPoolIds = options?.accountPoolIds
  const exemptIds = options?.cnLeakExemptAccountIds
  const listed = new Set(accountIds)
  const { next, held } = normalizeExistingAssignments({ pool, listed, keep, isUnlimited, limit })

  const eligibleSlots = next.filter(
    (slot) =>
      slot.status !== 'quarantined' &&
      slot.status !== 'error' &&
      (!targetPoolId || normalizeSlotPoolId(slot.poolId) === targetPoolId)
  )

  const assigned: Array<{ accountId: string; slot: T }> = []
  const unassignedAccountIds: string[] = []

  for (const accountId of listed) {
    const existing = held.get(accountId)
    if (existing) {
      assigned.push({ accountId, slot: existing })
      continue
    }
    const boundPoolId = accountPoolIds?.get(accountId)
    const candidate = pickLeastLoadedEligibleSlot({
      eligibleSlots,
      requiredPoolId: boundPoolId ? normalizeSlotPoolId(boundPoolId) : undefined,
      skipCnLeaked: excludeCnLeaked && !exemptIds?.has(accountId),
      isUnlimited,
      limit
    })
    if (!candidate) {
      unassignedAccountIds.push(accountId)
      continue
    }
    bindAccountOnSlot(candidate, accountId, held)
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

/** Serialize async read-modify-write sections (e.g. JSON stores on disk). */
export function createMutex(): <R>(fn: () => Promise<R> | R) => Promise<R> {
  let tail: Promise<unknown> = Promise.resolve()
  return <R>(fn: () => Promise<R> | R): Promise<R> => {
    const run = tail.then(fn, fn)
    tail = run.catch(() => undefined)
    return run
  }
}
