/**
 * Account persistence operations (CRUD, Chrome UA version sync, and anti-chain-ban quarantine).
 *
 * Responsibility: create, update, migrate, delete, and quarantine accounts while keeping proxy pool slots and rooms synchronized
 * Features: multi-platform account CRUD, deterministic fingerprint generation, standalone room stripping, quarantine cascade
 * Depends on: node:crypto, deviceProfiles, proxyPool, siteProviders, visibilityGuard, fingerprintFactory, jsonFile, proxyPoolStore
 */

import { randomUUID } from 'node:crypto'
import { inferDeviceOsFromFingerprint, syncFingerprintChromeVersion } from '@shared/deviceProfiles'
import {
  assignSpecificPoolSlot,
  normalizeSlotPoolId,
  pickBestSlotInPool,
  quarantinePoolSlot,
  releasePoolSlot
} from '@shared/proxyPool'
import {
  getSiteProviderSpec,
  normalizeAccountVisibilityForProvider,
  providerEnforcesCnLeakBlock,
  resolveAccountProvider
} from '@shared/siteProviders'
import type {
  AppSettings,
  CreateAccountInput,
  DeviceOsPreference,
  FingerprintProfile,
  MuseAccount,
  ProxySlot,
  Room,
  UpdateAccountInput
} from '@shared/types'
import { stripStandaloneFromRooms } from '../security/visibilityGuard'
import {
  alignFingerprintToCountry,
  applyFingerprintGeoPatch,
  collectUsedPresetCounts,
  createDeterministicFingerprint,
  resolveEffectivePresetId
} from './fingerprintFactory'
import { readJsonFile, writeJsonAtomic } from './jsonFile'
import { getProxyPoolFromDisk, listProxySlotsFromDisk, type StorePaths } from './proxyPoolStore'

export function listAccountsFromDisk(paths: StorePaths): MuseAccount[] {
  return readJsonFile<MuseAccount[]>(paths.accountsPath, [], Array.isArray)
}

export function migrateStaleChromeVersionsOp(paths: StorePaths): number {
  const accounts = listAccountsFromDisk(paths)
  let migrated = 0
  const now = Date.now()
  const next = accounts.map((account) => {
    const res = syncFingerprintChromeVersion(account.fingerprint)
    if (!res.changed) return account
    migrated += 1
    return {
      ...account,
      fingerprint: res.fingerprint,
      updatedAt: now
    }
  })
  if (migrated > 0) {
    writeJsonAtomic(paths.accountsPath, next)
  }
  return migrated
}

function bindInitialAccountProxy(params: {
  paths: StorePaths
  accountId: string
  rawPoolId: string | null
  requestedSlotId: string | null
  enforceCnLeak: boolean
  isolation: AppSettings['isolation']
}): { proxySlotId: string | null; boundSlotCountry?: string } {
  const { paths, accountId, rawPoolId, enforceCnLeak, isolation } = params
  let proxySlotId = params.requestedSlotId
  if (!proxySlotId && rawPoolId) {
    const picked = pickBestSlotInPool(listProxySlotsFromDisk(paths), rawPoolId, {
      excludeCnLeaked: Boolean(enforceCnLeak && isolation.blockCnLeakedProxy),
      maxAccountsPerProxy: isolation.maxAccountsPerProxy,
      forAccountId: accountId
    })
    if (picked) proxySlotId = picked.id
  }
  if (!proxySlotId) return { proxySlotId: null }

  const pool = listProxySlotsFromDisk(paths)
  const { pool: nextPool, slot } = assignSpecificPoolSlot(pool, proxySlotId, accountId, {
    maxAccountsPerProxy: isolation.maxAccountsPerProxy
  })
  writeJsonAtomic(paths.proxyPoolPath, nextPool)
  return { proxySlotId, boundSlotCountry: slot.lastCountry }
}

function buildInitialFingerprintOverrides(
  inputFingerprint: Partial<FingerprintProfile> | undefined,
  boundSlotCountry?: string
): Partial<FingerprintProfile> | undefined {
  const canAutoRegion =
    inputFingerprint?.geoMode !== 'locked' &&
    Boolean(boundSlotCountry) &&
    !inputFingerprint?.timezone &&
    !inputFingerprint?.locale
  if (!canAutoRegion) return inputFingerprint
  return { ...inputFingerprint, regionCode: inputFingerprint?.regionCode ?? boundSlotCountry }
}

export function createAccountOp(params: {
  paths: StorePaths
  isolation: AppSettings['isolation']
  input: CreateAccountInput
}): MuseAccount {
  const { paths, isolation, input } = params
  const accounts = listAccountsFromDisk(paths)
  const now = Date.now()
  const id = randomUUID()
  const rawPoolId = input.proxyPoolId?.trim() || null
  if (rawPoolId && !getProxyPoolFromDisk(paths, rawPoolId)) {
    throw new Error(`Proxy pool not found: ${rawPoolId}`)
  }

  const provider = resolveAccountProvider(input.provider)
  const providerSpec = getSiteProviderSpec(provider)
  const { proxySlotId, boundSlotCountry } = bindInitialAccountProxy({
    paths,
    accountId: id,
    rawPoolId,
    requestedSlotId: input.proxySlotId ?? null,
    enforceCnLeak: providerEnforcesCnLeakBlock(provider),
    isolation
  })

  const usedPresetCounts = collectUsedPresetCounts(accounts)
  const sameProviderCount = accounts.filter(
    (existing) => resolveAccountProvider(existing) === provider
  ).length
  const visibility = normalizeAccountVisibilityForProvider(
    provider,
    input.visibility ?? (providerSpec.supportsTeamMode ? 'team' : 'standalone')
  )

  const account: MuseAccount = {
    id,
    provider,
    name: input.name.trim() || `${providerSpec.defaultAccountPrefix} ${sameProviderCount + 1}`,
    roleNote: input.roleNote?.trim() ?? '',
    visibility,
    pinned: Boolean(input.pinned),
    proxySlotId,
    ...(rawPoolId ? { proxyPoolId: rawPoolId } : {}),
    ...(input.autoFailoverInPool !== undefined
      ? { autoFailoverInPool: Boolean(input.autoFailoverInPool) }
      : {}),
    strictProxyOnly: input.strictProxyOnly ?? true,
    fingerprint: createDeterministicFingerprint(
      id,
      buildInitialFingerprintOverrides(input.fingerprint, boundSlotCountry),
      { deviceOs: input.deviceOs, usedPresetCounts }
    ),
    health: 'active',
    createdAt: now,
    updatedAt: now
  }

  accounts.push(account)
  writeJsonAtomic(paths.accountsPath, accounts)
  return account
}

function resolveTargetPoolId(
  paths: StorePaths,
  prevPoolId: string | null | undefined,
  patchPoolId: string | null | undefined
): { nextProxyPoolId: string | null | undefined; proxyPoolChanged: boolean } {
  const basePoolId = prevPoolId ?? null
  if (patchPoolId === undefined) {
    return { nextProxyPoolId: basePoolId, proxyPoolChanged: false }
  }
  const trimmedPoolId = patchPoolId?.trim() || null
  if (trimmedPoolId && !getProxyPoolFromDisk(paths, trimmedPoolId)) {
    throw new Error(`Proxy pool not found: ${trimmedPoolId}`)
  }
  return { nextProxyPoolId: trimmedPoolId, proxyPoolChanged: patchPoolId !== basePoolId }
}

function isSlotHealthyInPool(slot: ProxySlot | undefined, targetPoolId: string): boolean {
  return Boolean(
    slot &&
    normalizeSlotPoolId(slot.poolId) === targetPoolId &&
    slot.status !== 'quarantined' &&
    slot.status !== 'error'
  )
}

function pickAutoSlotForPoolSwitch(params: {
  paths: StorePaths
  prev: MuseAccount
  desiredSlotId: string | null
  targetPoolId: string
  isolation: AppSettings['isolation']
}): string | null {
  const { paths, prev, desiredSlotId, targetPoolId, isolation } = params
  const allSlots = listProxySlotsFromDisk(paths)
  const currentSlot = desiredSlotId ? allSlots.find((s) => s.id === desiredSlotId) : undefined
  if (isSlotHealthyInPool(currentSlot, targetPoolId)) {
    return desiredSlotId
  }
  const picked = pickBestSlotInPool(allSlots, targetPoolId, {
    excludeCnLeaked: Boolean(isolation.blockCnLeakedProxy && providerEnforcesCnLeakBlock(prev)),
    maxAccountsPerProxy: isolation.maxAccountsPerProxy,
    forAccountId: prev.id
  })
  return picked?.id ?? null
}

function resolveUpdatedPoolAndSlot(params: {
  paths: StorePaths
  prev: MuseAccount
  patch: UpdateAccountInput
  isolation: AppSettings['isolation']
}): {
  nextProxyPoolId: string | null | undefined
  nextProxySlotId: string | null
  proxySlotChanged: boolean
  boundSlot?: ProxySlot
} {
  const { paths, prev, patch, isolation } = params
  const { nextProxyPoolId, proxyPoolChanged } = resolveTargetPoolId(
    paths,
    prev.proxyPoolId,
    patch.proxyPoolId
  )
  let desiredSlotId = patch.proxySlotId !== undefined ? patch.proxySlotId : prev.proxySlotId
  // When switching an account to a proxy pool without picking a specific slot in that pool,
  // automatically choose the best healthy slot from the target pool (excluding CN-leaked only for platforms that enforce it).
  if (proxyPoolChanged && nextProxyPoolId && patch.proxySlotId === undefined) {
    desiredSlotId = pickAutoSlotForPoolSwitch({
      paths,
      prev,
      desiredSlotId,
      targetPoolId: nextProxyPoolId,
      isolation
    })
  }

  if (desiredSlotId === prev.proxySlotId) {
    const boundSlot = prev.proxySlotId
      ? listProxySlotsFromDisk(paths).find((s) => s.id === prev.proxySlotId)
      : undefined
    return {
      nextProxyPoolId,
      nextProxySlotId: prev.proxySlotId,
      proxySlotChanged: false,
      boundSlot
    }
  }

  let pool = listProxySlotsFromDisk(paths)
  let nextProxySlotId: string | null = null
  let boundSlot: ProxySlot | undefined
  if (desiredSlotId === null) {
    pool = releasePoolSlot(pool, prev.id)
  } else {
    const bound = assignSpecificPoolSlot(pool, desiredSlotId!, prev.id, {
      maxAccountsPerProxy: isolation.maxAccountsPerProxy
    })
    pool = bound.pool
    nextProxySlotId = bound.slot.id
    boundSlot = bound.slot
  }
  writeJsonAtomic(paths.proxyPoolPath, pool)
  return { nextProxyPoolId, nextProxySlotId, proxySlotChanged: true, boundSlot }
}

function resolveUpdatedAccountFingerprint(params: {
  accounts: readonly MuseAccount[]
  prev: MuseAccount
  patch: UpdateAccountInput
  proxySlotChanged: boolean
  boundSlot?: ProxySlot
}): FingerprintProfile {
  const { accounts, prev, patch, proxySlotChanged, boundSlot } = params
  const candidateCountry =
    patch.lastVerifiedCountry ??
    boundSlot?.lastCountry ??
    (proxySlotChanged ? undefined : prev.lastVerifiedCountry)

  let baseFingerprint = prev.fingerprint
  if (patch.regenerateDeviceFingerprint) {
    const requestedOs: DeviceOsPreference =
      patch.regenerateDeviceFingerprint === true
        ? inferDeviceOsFromFingerprint(prev.fingerprint)
        : patch.regenerateDeviceFingerprint
    const usedPresetCounts = collectUsedPresetCounts(accounts, prev.id)
    // Discourage rolling the exact same device preset the account previously had.
    const prevEffectivePresetId = resolveEffectivePresetId(prev.fingerprint)
    usedPresetCounts.set(
      prevEffectivePresetId,
      (usedPresetCounts.get(prevEffectivePresetId) ?? 0) + 2
    )
    baseFingerprint = createDeterministicFingerprint(
      randomUUID(),
      {
        geoMode: prev.fingerprint.geoMode,
        regionCode: prev.fingerprint.regionCode,
        timezone: prev.fingerprint.timezone,
        locale: prev.fingerprint.locale,
        acceptLanguage: prev.fingerprint.acceptLanguage
      },
      { deviceOs: requestedOs, usedPresetCounts }
    )
  }

  let nextFingerprint = applyFingerprintGeoPatch(
    baseFingerprint,
    patch.fingerprint,
    candidateCountry
  )
  if ((nextFingerprint.geoMode ?? 'auto_proxy') !== 'locked') {
    const autoCountry =
      patch.lastVerifiedCountry ?? (proxySlotChanged ? boundSlot?.lastCountry : undefined)
    if (autoCountry) {
      nextFingerprint = alignFingerprintToCountry(nextFingerprint, autoCountry).fingerprint
    }
  }
  return nextFingerprint
}

function mergeNullableField<T>(
  prevValue: T | undefined,
  patchValue: T | null | undefined
): T | undefined {
  if (patchValue === undefined) return prevValue
  return patchValue ?? undefined
}

function mergeAutoFailoverPatch(
  prevValue: boolean | undefined,
  patchValue: boolean | null | undefined
): boolean | undefined {
  if (patchValue === undefined) return prevValue
  return patchValue === null ? undefined : Boolean(patchValue)
}

function buildUpdatedAccountRecord(params: {
  prev: MuseAccount
  patch: UpdateAccountInput
  nextProxySlotId: string | null
  nextProxyPoolId: string | null | undefined
  nextFingerprint: FingerprintProfile
}): MuseAccount {
  const { prev, patch, nextProxySlotId, nextProxyPoolId, nextFingerprint } = params
  const provider = resolveAccountProvider(prev)
  const nextVisibility = normalizeAccountVisibilityForProvider(
    provider,
    patch.visibility ?? prev.visibility
  )
  return {
    ...prev,
    provider,
    name: patch.name !== undefined ? patch.name.trim() || prev.name : prev.name,
    roleNote: patch.roleNote !== undefined ? patch.roleNote.trim() : prev.roleNote,
    visibility: nextVisibility,
    pinned: patch.pinned ?? prev.pinned,
    proxySlotId: nextProxySlotId,
    proxyPoolId: nextProxyPoolId,
    autoFailoverInPool: mergeAutoFailoverPatch(prev.autoFailoverInPool, patch.autoFailoverInPool),
    strictProxyOnly: patch.strictProxyOnly ?? prev.strictProxyOnly,
    fingerprint: nextFingerprint,
    avatar: mergeNullableField(prev.avatar, patch.avatar),
    microphoneAccess: mergeNullableField(prev.microphoneAccess, patch.microphoneAccess),
    health: patch.health ?? prev.health,
    lastVerifiedExitIp: mergeNullableField(prev.lastVerifiedExitIp, patch.lastVerifiedExitIp),
    lastVerifiedCountry: mergeNullableField(prev.lastVerifiedCountry, patch.lastVerifiedCountry),
    lastLatencyMs: patch.lastLatencyMs !== undefined ? patch.lastLatencyMs : prev.lastLatencyMs,
    lastVerifiedAt: patch.lastVerifiedAt !== undefined ? patch.lastVerifiedAt : prev.lastVerifiedAt,
    quarantinedReason:
      patch.quarantinedReason !== undefined ? patch.quarantinedReason : prev.quarantinedReason,
    updatedAt: Date.now()
  }
}

export function updateAccountOp(params: {
  paths: StorePaths
  isolation: AppSettings['isolation']
  accountId: string
  patch: UpdateAccountInput
}): MuseAccount {
  const { paths, isolation, accountId, patch } = params
  const accounts = listAccountsFromDisk(paths)
  const idx = accounts.findIndex((a) => a.id === accountId)
  if (idx < 0) throw new Error(`Account not found: ${accountId}`)
  const prev = accounts[idx]!

  const { nextProxyPoolId, nextProxySlotId, proxySlotChanged, boundSlot } =
    resolveUpdatedPoolAndSlot({ paths, prev, patch, isolation })
  const nextFingerprint = resolveUpdatedAccountFingerprint({
    accounts,
    prev,
    patch,
    proxySlotChanged,
    boundSlot
  })
  const updated = buildUpdatedAccountRecord({
    prev,
    patch,
    nextProxySlotId,
    nextProxyPoolId,
    nextFingerprint
  })

  accounts[idx] = updated
  writeJsonAtomic(paths.accountsPath, accounts)

  // Hard invariant: flipping an account to `standalone` immediately strips it from all rooms.
  if (prev.visibility === 'team' && updated.visibility === 'standalone') {
    const rooms = readJsonFile<Room[]>(paths.roomsPath, [], Array.isArray)
    const stripped = stripStandaloneFromRooms(rooms, accounts)
    if (stripped.changed) {
      writeJsonAtomic(paths.roomsPath, stripped.rooms)
    }
  }

  return updated
}

export function deleteAccountOp(paths: StorePaths, accountId: string): void {
  const accounts = listAccountsFromDisk(paths)
  const nextAccounts = accounts.filter((a) => a.id !== accountId)
  if (nextAccounts.length === accounts.length) return
  writeJsonAtomic(paths.accountsPath, nextAccounts)

  const pool = releasePoolSlot(listProxySlotsFromDisk(paths), accountId)
  writeJsonAtomic(paths.proxyPoolPath, pool)

  const rooms = readJsonFile<Room[]>(paths.roomsPath, [], Array.isArray)
  const stripped = stripStandaloneFromRooms(rooms, nextAccounts)
  if (stripped.changed) {
    writeJsonAtomic(paths.roomsPath, stripped.rooms)
  }
}

export function quarantineAccountOp(
  paths: StorePaths,
  accountId: string,
  reason = 'Flagged or banned by upstream'
): { account: MuseAccount; proxySlot?: ProxySlot; affectedAccountIds: string[] } {
  const accounts = listAccountsFromDisk(paths)
  const idx = accounts.findIndex((a) => a.id === accountId)
  if (idx < 0) throw new Error(`Account not found: ${accountId}`)
  const prev = accounts[idx]!
  const now = Date.now()

  let quarantinedSlot: ProxySlot | undefined
  const detachedSet = new Set<string>()
  if (prev.proxySlotId) {
    const res = quarantinePoolSlot(listProxySlotsFromDisk(paths), prev.proxySlotId, reason, now)
    quarantinedSlot = res.quarantinedSlot
    for (const id of res.detachedAccountIds) {
      if (id !== accountId) detachedSet.add(id)
    }
    writeJsonAtomic(paths.proxyPoolPath, res.pool)
  }

  const updated: MuseAccount = {
    ...prev,
    health: 'quarantined',
    proxySlotId: null,
    quarantinedReason: reason,
    updatedAt: now
  }
  accounts[idx] = updated

  const affectedAccountIds: string[] = []
  if (prev.proxySlotId) {
    for (let i = 0; i < accounts.length; i += 1) {
      const candidate = accounts[i]!
      if (candidate.id === accountId) continue
      if (candidate.proxySlotId === prev.proxySlotId || detachedSet.has(candidate.id)) {
        accounts[i] = { ...candidate, proxySlotId: null, updatedAt: now }
        affectedAccountIds.push(candidate.id)
      }
    }
  }

  writeJsonAtomic(paths.accountsPath, accounts)
  return { account: updated, proxySlot: quarantinedSlot, affectedAccountIds }
}
