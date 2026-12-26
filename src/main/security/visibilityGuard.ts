/**
 * Hard main-process visibility airgap enforcing `team` vs `standalone` isolation.
 *
 * Five non-negotiable invariants (never delegated to LLM prompts):
 * 1. Orchestrator invisibility: `standalone` accounts are stripped from rosters, counts, and tools.
 * 2. MCP anti-enumeration: probing a `standalone` account ID throws the exact same uniform
 *    `Account not found` error as a nonexistent UUID.
 * 3. Room isolation: `standalone` accounts cannot join rooms and are stripped immediately upon switch.
 * 4. Memory & Diary zero collection: neither Track A nor Track B may read or write `standalone` data.
 * 5. No collaboration script attachment: `canInjectMuseBridge` returns `false` for `standalone`
 *    accounts so neither `museTeamPreload` nor the `museSiteAdapter` DOM observer is attached
 *    (CDP fingerprint emulation still runs for all accounts, and read-only avatar sync runs for Muse).
 */

import { providerSupportsTeamMode } from '@shared/siteProviders'
import type { MuseAccount, Room, TaskRecord } from '@shared/types'

export const UNIFORM_NOT_FOUND_MESSAGE = 'Account not found'

export class AccountNotFoundError extends Error {
  readonly code = 'ACCOUNT_NOT_FOUND' as const

  constructor() {
    // Always use the exact same uniform message so callers cannot distinguish
    // between a nonexistent account ID and a hidden `standalone` account ID.
    super(UNIFORM_NOT_FOUND_MESSAGE)
    this.name = 'AccountNotFoundError'
  }
}

export function isTeamAccount(account: MuseAccount | undefined | null): account is MuseAccount {
  return Boolean(account && providerSupportsTeamMode(account) && account.visibility === 'team')
}

export function isStandaloneAccount(
  account: MuseAccount | undefined | null
): account is MuseAccount {
  return Boolean(account && !isTeamAccount(account))
}

/** Return only `team` accounts (used for Orchestrator, Rooms, Memory, and MCP). */
export function filterTeamAccounts(accounts: readonly MuseAccount[]): MuseAccount[] {
  return accounts.filter((account) => isTeamAccount(account))
}

/** Return only `standalone` accounts (including standalone-only multi-platform isolated accounts). */
export function filterStandaloneAccounts(accounts: readonly MuseAccount[]): MuseAccount[] {
  return accounts.filter((account) => isStandaloneAccount(account))
}

/**
 * Look up an account that MUST be a visible `team` account.
 * Throws uniform `AccountNotFoundError('Account not found')` if the account does not exist
 * OR if its visibility is `'standalone'`, preventing existence probing.
 */
export function assertTeamAccount(
  accounts: readonly MuseAccount[],
  accountId: string
): MuseAccount {
  const account = accounts.find((item) => item.id === accountId)
  if (!isTeamAccount(account)) {
    throw new AccountNotFoundError()
  }
  return account
}

/** Map-backed variant of `assertTeamAccount` for O(1) main-process lookups. */
export function assertTeamAccountFromMap(
  accountsById: ReadonlyMap<string, MuseAccount>,
  accountId: string
): MuseAccount {
  const account = accountsById.get(accountId)
  if (!isTeamAccount(account)) {
    throw new AccountNotFoundError()
  }
  return account
}

/**
 * Gate for attaching `museTeamPreload.ts` / `MuseBridge` to a WebContentsView.
 * Strictly `false` for `standalone` accounts (no collaboration preload or adapter script).
 */
export function canInjectMuseBridge(account: MuseAccount | undefined | null): boolean {
  return isTeamAccount(account)
}

/**
 * Gate for Track A (dispatched tasks) and Track B (manual observer) memory/diary collection.
 * Strictly `false` for `standalone` accounts.
 */
export function canRecordMemory(account: MuseAccount | undefined | null): boolean {
  return isTeamAccount(account)
}

/** Gate for exposing an account via local MCP tools. */
export function canExposeInMcp(account: MuseAccount | undefined | null): boolean {
  return isTeamAccount(account)
}

/**
 * Filter and deduplicate a list of room member IDs so only existing `team` accounts remain.
 */
export function sanitizeRoomMembers(
  memberAccountIds: readonly string[],
  accounts: readonly MuseAccount[]
): string[] {
  const teamIds = new Set(filterTeamAccounts(accounts).map((a) => a.id))
  const seen = new Set<string>()
  const result: string[] = []
  for (const id of memberAccountIds) {
    if (!teamIds.has(id) || seen.has(id)) continue
    seen.add(id)
    result.push(id)
  }
  return result
}

/** Strip any `standalone` or deleted accounts from a single Room. */
export function stripStandaloneFromRoom(
  room: Room,
  accounts: readonly MuseAccount[]
): { room: Room; changed: boolean } {
  const sanitized = sanitizeRoomMembers(room.memberAccountIds, accounts)
  const changed =
    sanitized.length !== room.memberAccountIds.length ||
    sanitized.some((id, idx) => id !== room.memberAccountIds[idx])
  if (!changed) {
    return { room, changed: false }
  }
  return {
    room: {
      ...room,
      memberAccountIds: sanitized,
      updatedAt: Date.now()
    },
    changed: true
  }
}

/** Strip `standalone` accounts across all rooms (e.g. immediately after an account flips visibility). */
export function stripStandaloneFromRooms(
  rooms: readonly Room[],
  accounts: readonly MuseAccount[]
): { rooms: Room[]; changed: boolean } {
  let changed = false
  const next = rooms.map((room) => {
    const res = stripStandaloneFromRoom(room, accounts)
    if (res.changed) changed = true
    return res.room
  })
  return { rooms: next, changed }
}

/** Filter tasks to exclude any task associated with a `standalone` account. */
export function filterTeamTasks(
  tasks: readonly TaskRecord[],
  accounts: readonly MuseAccount[]
): TaskRecord[] {
  const teamIds = new Set(filterTeamAccounts(accounts).map((a) => a.id))
  return tasks.filter((task) => task.accountId === null || teamIds.has(task.accountId))
}

/** Filter arbitrary account ID lists (e.g. memory archives or search hits) to `team` accounts only. */
export function filterTeamAccountIds(
  accountIds: readonly string[],
  accounts: readonly MuseAccount[]
): string[] {
  const teamIds = new Set(filterTeamAccounts(accounts).map((a) => a.id))
  return accountIds.filter((id) => teamIds.has(id))
}
