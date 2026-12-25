/**
 * Pure proxy-pool bookkeeping with configurable per-proxy account cap (1..3),
 * `quarantined` state protection, and exit-IP collision checks.
 */

import type { CnLeakStatus, ExitIpCollisionCheck, ProxySlotStatus } from './types'

export const MIN_ACCOUNTS_PER_PROXY = 1
export const MAX_ACCOUNTS_PER_PROXY = 3
export const DEFAULT_MAX_ACCOUNTS_PER_PROXY = 3

export interface PoolSlotLike {
  id: string
  status: ProxySlotStatus
  assignedAccountId?: string
  assignedAccountIds?: string[]
  lastExitIp?: string
  lastCnLeakStatus?: CnLeakStatus
  quarantinedAt?: number
  quarantinedReason?: string
}

export interface ExitIpRecord {
  accountId: string
  accountName: string
  exitIp?: string
  proxySlotId?: string | null
}

export interface PoolAssignmentOptions {
  /** Maximum accounts permitted per proxy slot (clamped 1..3). Defaults to 1 when omitted. */
  maxAccountsPerProxy?: number
  /** Skip slots already known to be CN-leaked (`lastCnLeakStatus === 'cn_leaked'`) when assigning new accounts. */
  excludeCnLeaked?: boolean
}

export interface PoolAssignmentPlan<T extends PoolSlotLike> {
  pool: T[]
  assigned: Array<{ accountId: string; slot: T }>
  unassignedAccountIds: string[]
}

export function clampMaxAccountsPerProxy(
  value: number | undefined,
  fallback: number = DEFAULT_MAX_ACCOUNTS_PER_PROXY
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return Math.max(MIN_ACCOUNTS_PER_PROXY, Math.min(MAX_ACCOUNTS_PER_PROXY, Math.round(fallback)))
  }
  return Math.max(MIN_ACCOUNTS_PER_PROXY, Math.min(MAX_ACCOUNTS_PER_PROXY, Math.round(value)))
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
  const status: ProxySlotStatus =
    statusOverride ?? (unique.length > 0 ? 'assigned' : 'available')
  return {
    ...slot,
    status,
    assignedAccountId: unique[0],
    assignedAccountIds: unique
  }
}

/** Normalize a proxy slot on read so `assignedAccountIds` and `assignedAccountId` stay in sync. */
export function normalizePoolSlot<T extends PoolSlotLike>(slot: T): T {
  if (slot.status === 'quarantined' || slot.status === 'error') {
    return {
      ...slot,
      assignedAccountId: undefined,
      assignedAccountIds: []
    }
  }
  const ids = getSlotAssignedAccountIds(slot)
  return withSlotAssignedAccounts(slot, ids)
}

/**
 * Assign non-quarantined, non-error proxy slots to accounts using least-loaded balancing,
 * allowing up to `maxAccountsPerProxy` (1..3) accounts per slot.
 *
 * Rules:
 * - `quarantined` and `error` slots are NEVER assigned to any account and are never auto-cleared.
 * - Existing valid assignments for live accounts in `accountIds` (or kept via `keep`) are preserved
 *   up to `maxAccountsPerProxy` per slot.
 * - Duplicate assignments for the same account across multiple slots are deduplicated (first wins).
 * - Unassigned accounts are balanced least-loaded-first (0-used slots first, then 1-used, etc.),
 *   preferring verified `clean` (non-CN-leaked) slots over unchecked slots over `cn_leaked` slots.
 * - When `excludeCnLeaked` is true, slots marked `cn_leaked` are not newly assigned.
 * - If all healthy slots have reached `maxAccountsPerProxy`, remaining accounts stay unassigned.
 */
export function planPoolAssignment<T extends PoolSlotLike>(
  pool: readonly T[],
  accountIds: readonly string[],
  keep: (accountId: string) => boolean = () => false,
  options?: PoolAssignmentOptions
): PoolAssignmentPlan<T> {
  const limit = clampMaxAccountsPerProxy(options?.maxAccountsPerProxy, 1)
  const excludeCnLeaked = Boolean(options?.excludeCnLeaked)
  const listed = new Set(accountIds)
  const held = new Map<string, T>()

  const next = pool.map((slot): T => {
    // Quarantined and error slots remain untouched and detached from active assignments.
    if (slot.status === 'quarantined' || slot.status === 'error') {
      return { ...slot, assignedAccountId: undefined, assignedAccountIds: [] }
    }

    const existingIds = getSlotAssignedAccountIds(slot)
    const keptIds: string[] = []
    for (const accountId of existingIds) {
      if (keptIds.length >= limit) break
      if (held.has(accountId)) continue
      if (!listed.has(accountId) && !keep(accountId)) continue
      keptIds.push(accountId)
    }

    const copy = withSlotAssignedAccounts(slot, keptIds)
    for (const accountId of keptIds) {
      held.set(accountId, copy)
    }
    return copy
  })

  const eligibleSlots = next.filter(
    (slot) =>
      slot.status !== 'quarantined' &&
      slot.status !== 'error' &&
      (!excludeCnLeaked || slot.lastCnLeakStatus !== 'cn_leaked')
  )

  const cnRank = (status?: CnLeakStatus): number => {
    if (status === 'clean') return 0
    if (status === 'cn_leaked') return 2
    return 1
  }

  const pickLeastLoadedSlot = (): T | undefined => {
    let best: T | undefined
    let bestRank = Number.POSITIVE_INFINITY
    let bestLoad = limit
    for (const slot of eligibleSlots) {
      const load = slot.assignedAccountIds?.length ?? 0
      if (load >= limit) continue
      const rank = cnRank(slot.lastCnLeakStatus)
      if (load < bestLoad || (load === bestLoad && rank < bestRank)) {
        best = slot
        bestLoad = load
        bestRank = rank
        if (bestLoad === 0 && bestRank === 0) break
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
    const candidate = pickLeastLoadedSlot()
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
 * Bind a specific slot to a specific account, enforcing the per-slot account limit (1..3).
 * Throws if the slot is missing, quarantined, in error state, or already at capacity.
 */
export function assignSpecificPoolSlot<T extends PoolSlotLike>(
  pool: readonly T[],
  slotId: string,
  accountId: string,
  options?: PoolAssignmentOptions
): { pool: T[]; slot: T } {
  const limit = clampMaxAccountsPerProxy(options?.maxAccountsPerProxy, 1)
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
  if (!alreadyBoundHere && targetIds.length >= limit) {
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
 * 3. Never collides with an account bound to a DIFFERENT proxy slot (`collides_with_account`).
 * 4. If sharing the SAME proxy slot, stays within `maxAccountsPerProxy` (1..3).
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

  const limit = clampMaxAccountsPerProxy(params.maxAccountsPerProxy, 1)
  const sameSlotPeers: ExitIpRecord[] = []

  for (const other of params.otherAccounts) {
    if (other.accountId === params.accountId) continue
    const otherIp = other.exitIp?.trim().toLowerCase()
    if (!otherIp || otherIp !== normalizedExit) continue

    const isIntentionalSameSlot =
      Boolean(params.proxySlotId) &&
      Boolean(other.proxySlotId) &&
      params.proxySlotId === other.proxySlotId

    if (!isIntentionalSameSlot) {
      return {
        ok: false,
        exitIp: params.exitIp,
        directExitIp: params.directExitIp,
        collidingAccountId: other.accountId,
        collidingAccountName: other.accountName,
        reason: 'collides_with_account',
        message: `Exit IP (${params.exitIp}) collides with account "${other.accountName}" (${other.accountId}) on a different proxy slot`
      }
    }

    sameSlotPeers.push(other)
  }

  if (sameSlotPeers.length + 1 > limit) {
    const firstPeer = sameSlotPeers[0]!
    return {
      ok: false,
      exitIp: params.exitIp,
      directExitIp: params.directExitIp,
      collidingAccountId: firstPeer.accountId,
      collidingAccountName: firstPeer.accountName,
      reason: 'collides_with_account',
      message: `Shared proxy exit IP (${params.exitIp}) exceeds max ${limit} accounts per proxy (already used by ${sameSlotPeers.length} peer account(s))`
    }
  }

  return {
    ok: true,
    exitIp: params.exitIp,
    directExitIp: params.directExitIp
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
