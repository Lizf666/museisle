/**
 * Atomic persisted application store for MuseIsle.
 *
 * Manages:
 * - Accounts (`accounts.json`)
 * - Proxy pool (`proxy-pool.json`) with strict 1:1 locking & quarantine
 * - Collaboration rooms (`rooms.json`) & room messages (`room-messages.json`)
 * - Task history (`tasks.json`)
 * - Orchestrator chat history (`orchestrator-messages.json`)
 * - App settings (`settings.json`) with confirmed safe defaults
 */

import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import {
  DEFAULT_GEO_COUNTRY,
  FALLBACK_GEO_PROFILE,
  inferRegionCodeFromTimezone,
  lookupGeoProfileForCountry,
  normalizeCountryCode
} from '@shared/geoProfiles'
import {
  DEFAULT_MAX_ACCOUNTS_PER_PROXY,
  assignSpecificPoolSlot,
  clampMaxAccountsPerProxy,
  createMutex,
  getSlotAssignedAccountIds,
  normalizePoolSlot,
  planPoolAssignment,
  quarantinePoolSlot,
  releasePoolSlot,
  unquarantinePoolSlot
} from '@shared/proxyPool'
import { parseProxyLine, proxyEndpointIdentity } from '@shared/proxyUrl'
import type {
  AppSettings,
  CreateAccountInput,
  FingerprintGeoMode,
  FingerprintGeoPatch,
  FingerprintProfile,
  McpSettings,
  MemorySettings,
  MuseAccount,
  OrchestratorConfig,
  OrchestratorMessage,
  ProxyCredentials,
  ProxyScheme,
  ProxySlot,
  Room,
  RoomMessage,
  RoomMode,
  TaskRecord,
  UpdateAccountInput
} from '@shared/types'
import { sanitizeRoomMembers, stripStandaloneFromRooms } from '../security/visibilityGuard'
import { readJsonFile, writeJsonAtomic } from './jsonFile'

export const DEFAULT_MCP_PORT = 39391

export function createDefaultSettings(): AppSettings {
  return {
    theme: 'light',
    themeDefaultMigratedV2: true,
    unlimitedIpSharingMigratedV1: true,
    locale: 'zh-CN',
    isolation: {
      warmPoolSize: 4,
      maxAccountsPerProxy: DEFAULT_MAX_ACCOUNTS_PER_PROXY,
      staggerMinMs: 3000,
      staggerMaxMs: 12000,
      enforceExitIpCheck: true,
      preLaunchProxyCheck: true,
      relayProxyEnabled: false,
      relayProxyUrl: '',
      checkCnLeakOnProbe: true,
      blockCnLeakedProxy: false,
      chainCoreThroughRelay: false,
      proxyCoreBinaryPath: '',
      bypassHostTun: true,
      bypassTunInterface: '',
      blockDirectIpMatch: false
    },
    memory: {
      manualObserverMode: 'off',
      observerDebounceMs: 15000,
      autoDailySummary: true,
      contextTokenBudget: 2500
    },
    mcp: {
      enabled: false,
      host: '127.0.0.1',
      port: DEFAULT_MCP_PORT,
      routingPolicy: 'both',
      approvalMode: 'prompt_every_write',
      cooldownSec: 15,
      maxTasksPerHour: 30,
      bearerTokenRef: 'mcp.bearerToken'
    },
    orchestrator: {
      baseUrl: 'https://api.openai.com/v1',
      apiKeyRef: 'orchestrator.apiKey',
      model: 'gpt-4o-mini',
      temperature: 0.2,
      maxTokens: 2048,
      requestTimeoutMs: 60000,
      toolCallMode: 'native_tools',
      customUserAgent: 'MuseIsle-Orchestrator/0.1',
      customHeaders: {},
      proxyMode: 'system'
    }
  }
}

const CHROME_VERSIONS = ['134.0.6998.166', '135.0.7049.85', '136.0.7103.93'] as const
const SCREEN_PROFILES: ReadonlyArray<FingerprintProfile['screen']> = [
  { width: 1920, height: 1080, colorDepth: 24, devicePixelRatio: 1 },
  { width: 1920, height: 1080, colorDepth: 24, devicePixelRatio: 1.25 },
  { width: 2560, height: 1440, colorDepth: 24, devicePixelRatio: 1.25 },
  { width: 1440, height: 900, colorDepth: 24, devicePixelRatio: 2 }
]
const CONCURRENCY_BUCKETS = [4, 8, 12, 16] as const
const MEMORY_BUCKETS = [8, 16] as const

export function createDeterministicFingerprint(
  seedInput?: string,
  overrides?: Partial<FingerprintProfile>
): FingerprintProfile {
  const profileSeed = overrides?.profileSeed ?? seedInput ?? randomUUID()
  const digest = createHash('sha256').update(profileSeed).digest()
  const version = CHROME_VERSIONS[digest[0]! % CHROME_VERSIONS.length]!
  const major = version.split('.')[0]!
  const hardwareConcurrency = CONCURRENCY_BUCKETS[digest[1]! % CONCURRENCY_BUCKETS.length]!
  const deviceMemory = MEMORY_BUCKETS[digest[2]! % MEMORY_BUCKETS.length]!
  const screen = SCREEN_PROFILES[digest[3]! % SCREEN_PROFILES.length]!
  const noiseSeed = digest.readUInt32BE(4)
  const geoMode: FingerprintGeoMode = overrides?.geoMode ?? 'auto_proxy'
  const regionPreset = overrides?.regionCode
    ? lookupGeoProfileForCountry(overrides.regionCode)
    : undefined
  const locale = overrides?.locale ?? regionPreset?.locale ?? FALLBACK_GEO_PROFILE.locale
  const timezone = overrides?.timezone ?? regionPreset?.timezone ?? FALLBACK_GEO_PROFILE.timezone
  const acceptLanguage =
    overrides?.acceptLanguage ??
    regionPreset?.acceptLanguage ??
    (locale === 'en-US' ? 'en-US,en;q=0.9' : `${locale},en-US;q=0.8,en;q=0.7`)
  const regionCode =
    normalizeCountryCode(overrides?.regionCode) ??
    regionPreset?.regionCode ??
    inferRegionCodeFromTimezone(timezone) ??
    DEFAULT_GEO_COUNTRY

  const userAgent =
    overrides?.userAgent ??
    `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version} Safari/537.36`

  const notABrandFullVersion = ['24', '0', '0', '0'].join('.')
  const userAgentMetadata = overrides?.userAgentMetadata ?? {
    brands: [
      { brand: 'Chromium', version: major },
      { brand: 'Google Chrome', version: major },
      { brand: 'Not:A-Brand', version: '24' }
    ],
    fullVersionList: [
      { brand: 'Chromium', version },
      { brand: 'Google Chrome', version },
      { brand: 'Not:A-Brand', version: notABrandFullVersion }
    ],
    fullVersion: version,
    platform: 'Windows',
    platformVersion: '15.0.0',
    architecture: 'x86',
    model: '',
    mobile: false,
    bitness: '64',
    wow64: false
  }

  return {
    profileSeed,
    userAgent,
    userAgentMetadata,
    geoMode,
    regionCode,
    timezone,
    locale,
    acceptLanguage,
    hardwareConcurrency: overrides?.hardwareConcurrency ?? hardwareConcurrency,
    deviceMemory: overrides?.deviceMemory ?? deviceMemory,
    screen: overrides?.screen ?? screen,
    noiseSeed: overrides?.noiseSeed ?? noiseSeed,
    createdAt: overrides?.createdAt ?? Date.now()
  }
}

export function alignFingerprintToCountry(
  prev: FingerprintProfile,
  country?: string
): { fingerprint: FingerprintProfile; changed: boolean } {
  const mode: FingerprintGeoMode = prev.geoMode ?? 'auto_proxy'
  if (mode === 'locked') {
    return { fingerprint: prev, changed: false }
  }
  const hit = lookupGeoProfileForCountry(country)
  if (!hit) {
    return { fingerprint: prev, changed: false }
  }
  if (
    prev.geoMode === 'auto_proxy' &&
    prev.regionCode === hit.regionCode &&
    prev.timezone === hit.timezone &&
    prev.locale === hit.locale &&
    prev.acceptLanguage === hit.acceptLanguage
  ) {
    return { fingerprint: prev, changed: false }
  }
  return {
    fingerprint: {
      ...prev,
      geoMode: 'auto_proxy',
      regionCode: hit.regionCode,
      timezone: hit.timezone,
      locale: hit.locale,
      acceptLanguage: hit.acceptLanguage
    },
    changed: true
  }
}

function applyFingerprintGeoPatch(
  prev: FingerprintProfile,
  patch: FingerprintGeoPatch | undefined,
  fallbackCountry?: string
): FingerprintProfile {
  if (!patch) return prev
  const nextMode: FingerprintGeoMode = patch.geoMode ?? prev.geoMode ?? 'auto_proxy'

  if (nextMode === 'locked') {
    const preset = patch.regionCode ? lookupGeoProfileForCountry(patch.regionCode) : undefined
    const timezone = patch.timezone ?? preset?.timezone ?? prev.timezone
    const locale = patch.locale ?? preset?.locale ?? prev.locale
    const acceptLanguage =
      patch.acceptLanguage ??
      preset?.acceptLanguage ??
      (patch.locale
        ? locale === 'en-US'
          ? 'en-US,en;q=0.9'
          : `${locale},en-US;q=0.8,en;q=0.7`
        : prev.acceptLanguage)
    const regionCode =
      normalizeCountryCode(patch.regionCode) ??
      preset?.regionCode ??
      inferRegionCodeFromTimezone(timezone) ??
      prev.regionCode

    return {
      ...prev,
      geoMode: 'locked',
      regionCode,
      timezone,
      locale,
      acceptLanguage
    }
  }

  // auto_proxy mode: align immediately if a known exit country exists; otherwise preserve or apply patch fallback.
  const hit = lookupGeoProfileForCountry(fallbackCountry)
  if (hit) {
    return {
      ...prev,
      geoMode: 'auto_proxy',
      regionCode: hit.regionCode,
      timezone: hit.timezone,
      locale: hit.locale,
      acceptLanguage: hit.acceptLanguage
    }
  }

  const preset = patch.regionCode ? lookupGeoProfileForCountry(patch.regionCode) : undefined
  const timezone = patch.timezone ?? preset?.timezone ?? prev.timezone
  const locale = patch.locale ?? preset?.locale ?? prev.locale
  const acceptLanguage =
    patch.acceptLanguage ??
    preset?.acceptLanguage ??
    (patch.locale
      ? locale === 'en-US'
        ? 'en-US,en;q=0.9'
        : `${locale},en-US;q=0.8,en;q=0.7`
      : prev.acceptLanguage)
  const regionCode =
    normalizeCountryCode(patch.regionCode) ??
    preset?.regionCode ??
    inferRegionCodeFromTimezone(timezone) ??
    prev.regionCode

  return {
    ...prev,
    geoMode: 'auto_proxy',
    regionCode,
    timezone,
    locale,
    acceptLanguage
  }
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw)
}

function mergeSettings(raw: unknown): AppSettings {
  const defaults = createDefaultSettings()
  if (!isRecord(raw)) return defaults
  const isolation = isRecord(raw.isolation) ? raw.isolation : {}
  const memory = isRecord(raw.memory) ? raw.memory : {}
  const mcp = isRecord(raw.mcp) ? raw.mcp : {}
  const orchestrator = isRecord(raw.orchestrator) ? raw.orchestrator : {}

  const alreadyMigrated = raw.themeDefaultMigratedV2 === true
  const ipSharingMigrated = raw.unlimitedIpSharingMigratedV1 === true
  const rawTheme =
    raw.theme === 'light' || raw.theme === 'dark' || raw.theme === 'system'
      ? raw.theme
      : defaults.theme
  // One-time migration from legacy v1 default ('dark') to Muse light theme ('light').
  const resolvedTheme = !alreadyMigrated && rawTheme === 'dark' ? 'light' : rawTheme

  const resolvedMaxPerProxy = !ipSharingMigrated
    ? defaults.isolation.maxAccountsPerProxy
    : clampMaxAccountsPerProxy(
        typeof isolation.maxAccountsPerProxy === 'number'
          ? isolation.maxAccountsPerProxy
          : undefined,
        defaults.isolation.maxAccountsPerProxy
      )

  return {
    theme: resolvedTheme,
    themeDefaultMigratedV2: true,
    unlimitedIpSharingMigratedV1: true,
    locale: raw.locale === 'en-US' || raw.locale === 'zh-CN' ? raw.locale : defaults.locale,
    isolation: {
      warmPoolSize:
        typeof isolation.warmPoolSize === 'number'
          ? Math.max(1, Math.min(8, Math.round(isolation.warmPoolSize)))
          : defaults.isolation.warmPoolSize,
      maxAccountsPerProxy: resolvedMaxPerProxy,
      staggerMinMs:
        typeof isolation.staggerMinMs === 'number' && isolation.staggerMinMs >= 0
          ? Math.round(isolation.staggerMinMs)
          : defaults.isolation.staggerMinMs,
      staggerMaxMs:
        typeof isolation.staggerMaxMs === 'number' && isolation.staggerMaxMs >= 0
          ? Math.round(isolation.staggerMaxMs)
          : defaults.isolation.staggerMaxMs,
      enforceExitIpCheck:
        typeof isolation.enforceExitIpCheck === 'boolean'
          ? isolation.enforceExitIpCheck
          : defaults.isolation.enforceExitIpCheck,
      preLaunchProxyCheck:
        typeof isolation.preLaunchProxyCheck === 'boolean'
          ? isolation.preLaunchProxyCheck
          : defaults.isolation.preLaunchProxyCheck,
      relayProxyEnabled:
        typeof isolation.relayProxyEnabled === 'boolean'
          ? isolation.relayProxyEnabled
          : Boolean(defaults.isolation.relayProxyEnabled),
      relayProxyUrl:
        typeof isolation.relayProxyUrl === 'string'
          ? isolation.relayProxyUrl.trim()
          : (defaults.isolation.relayProxyUrl ?? ''),
      checkCnLeakOnProbe:
        typeof isolation.checkCnLeakOnProbe === 'boolean'
          ? isolation.checkCnLeakOnProbe
          : Boolean(defaults.isolation.checkCnLeakOnProbe ?? true),
      blockCnLeakedProxy:
        typeof isolation.blockCnLeakedProxy === 'boolean'
          ? isolation.blockCnLeakedProxy
          : Boolean(defaults.isolation.blockCnLeakedProxy),
      chainCoreThroughRelay:
        typeof isolation.chainCoreThroughRelay === 'boolean'
          ? isolation.chainCoreThroughRelay
          : Boolean(defaults.isolation.chainCoreThroughRelay),
      proxyCoreBinaryPath:
        typeof isolation.proxyCoreBinaryPath === 'string'
          ? isolation.proxyCoreBinaryPath.trim()
          : (defaults.isolation.proxyCoreBinaryPath ?? ''),
      bypassHostTun:
        typeof isolation.bypassHostTun === 'boolean'
          ? isolation.bypassHostTun
          : Boolean(defaults.isolation.bypassHostTun ?? true),
      bypassTunInterface:
        typeof isolation.bypassTunInterface === 'string'
          ? isolation.bypassTunInterface.trim()
          : (defaults.isolation.bypassTunInterface ?? ''),
      blockDirectIpMatch:
        typeof isolation.blockDirectIpMatch === 'boolean'
          ? isolation.blockDirectIpMatch
          : Boolean(defaults.isolation.blockDirectIpMatch)
    },
    memory: {
      manualObserverMode:
        memory.manualObserverMode === 'off' ||
        memory.manualObserverMode === 'title_only' ||
        memory.manualObserverMode === 'summary'
          ? memory.manualObserverMode
          : defaults.memory.manualObserverMode,
      observerDebounceMs:
        typeof memory.observerDebounceMs === 'number' && memory.observerDebounceMs >= 1000
          ? Math.round(memory.observerDebounceMs)
          : defaults.memory.observerDebounceMs,
      autoDailySummary:
        typeof memory.autoDailySummary === 'boolean'
          ? memory.autoDailySummary
          : defaults.memory.autoDailySummary,
      contextTokenBudget:
        typeof memory.contextTokenBudget === 'number' && memory.contextTokenBudget >= 500
          ? Math.round(memory.contextTokenBudget)
          : defaults.memory.contextTokenBudget
    },
    mcp: {
      enabled: typeof mcp.enabled === 'boolean' ? mcp.enabled : defaults.mcp.enabled,
      host: '127.0.0.1',
      port:
        typeof mcp.port === 'number' && Number.isInteger(mcp.port) && mcp.port >= 1024 && mcp.port <= 65535
          ? mcp.port
          : defaults.mcp.port,
      routingPolicy:
        mcp.routingPolicy === 'both' ||
        mcp.routingPolicy === 'orchestrator_only' ||
        mcp.routingPolicy === 'direct_only'
          ? mcp.routingPolicy
          : defaults.mcp.routingPolicy,
      approvalMode:
        mcp.approvalMode === 'prompt_every_write' ||
        mcp.approvalMode === 'allow_authorized' ||
        mcp.approvalMode === 'read_only'
          ? mcp.approvalMode
          : defaults.mcp.approvalMode,
      cooldownSec:
        typeof mcp.cooldownSec === 'number' && mcp.cooldownSec >= 0
          ? Math.round(mcp.cooldownSec)
          : defaults.mcp.cooldownSec,
      maxTasksPerHour:
        typeof mcp.maxTasksPerHour === 'number' && mcp.maxTasksPerHour >= 1
          ? Math.round(mcp.maxTasksPerHour)
          : defaults.mcp.maxTasksPerHour,
      bearerTokenRef:
        typeof mcp.bearerTokenRef === 'string' && mcp.bearerTokenRef
          ? mcp.bearerTokenRef
          : defaults.mcp.bearerTokenRef
    },
    orchestrator: {
      baseUrl:
        typeof orchestrator.baseUrl === 'string' && orchestrator.baseUrl.trim()
          ? orchestrator.baseUrl.trim()
          : defaults.orchestrator.baseUrl,
      apiKeyRef:
        typeof orchestrator.apiKeyRef === 'string' && orchestrator.apiKeyRef
          ? orchestrator.apiKeyRef
          : defaults.orchestrator.apiKeyRef,
      model:
        typeof orchestrator.model === 'string' && orchestrator.model.trim()
          ? orchestrator.model.trim()
          : defaults.orchestrator.model,
      temperature:
        typeof orchestrator.temperature === 'number'
          ? Math.max(0, Math.min(2, orchestrator.temperature))
          : defaults.orchestrator.temperature,
      maxTokens:
        typeof orchestrator.maxTokens === 'number' && orchestrator.maxTokens >= 64
          ? Math.round(orchestrator.maxTokens)
          : defaults.orchestrator.maxTokens,
      requestTimeoutMs:
        typeof orchestrator.requestTimeoutMs === 'number' && orchestrator.requestTimeoutMs >= 1000
          ? Math.round(orchestrator.requestTimeoutMs)
          : defaults.orchestrator.requestTimeoutMs,
      toolCallMode:
        orchestrator.toolCallMode === 'native_tools' || orchestrator.toolCallMode === 'json_fallback'
          ? orchestrator.toolCallMode
          : defaults.orchestrator.toolCallMode,
      customUserAgent:
        typeof orchestrator.customUserAgent === 'string'
          ? orchestrator.customUserAgent
          : defaults.orchestrator.customUserAgent,
      customHeaders: isRecord(orchestrator.customHeaders)
        ? Object.fromEntries(
            Object.entries(orchestrator.customHeaders).filter(
              (entry): entry is [string, string] => typeof entry[1] === 'string'
            )
          )
        : {},
      proxyMode:
        orchestrator.proxyMode === 'system' ||
        orchestrator.proxyMode === 'direct' ||
        orchestrator.proxyMode === 'custom'
          ? orchestrator.proxyMode
          : defaults.orchestrator.proxyMode,
      customProxyUrl:
        typeof orchestrator.customProxyUrl === 'string' && orchestrator.customProxyUrl.trim()
          ? orchestrator.customProxyUrl.trim()
          : undefined
    }
  }
}

export class AppStore {
  private readonly accountsPath: string
  private readonly proxyPoolPath: string
  private readonly roomsPath: string
  private readonly roomMessagesPath: string
  private readonly tasksPath: string
  private readonly orchestratorMessagesPath: string
  private readonly settingsPath: string
  private readonly withLock = createMutex()

  constructor(private readonly dataDir: string) {
    this.accountsPath = join(dataDir, 'accounts.json')
    this.proxyPoolPath = join(dataDir, 'proxy-pool.json')
    this.roomsPath = join(dataDir, 'rooms.json')
    this.roomMessagesPath = join(dataDir, 'room-messages.json')
    this.tasksPath = join(dataDir, 'tasks.json')
    this.orchestratorMessagesPath = join(dataDir, 'orchestrator-messages.json')
    this.settingsPath = join(dataDir, 'settings.json')
  }

  getDataDir(): string {
    return this.dataDir
  }

  // ---------------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------------

  getSettings(): AppSettings {
    const raw = readJsonFile<unknown>(this.settingsPath, null, isRecord)
    const merged = mergeSettings(raw)
    if (
      isRecord(raw) &&
      (raw.themeDefaultMigratedV2 !== true || raw.unlimitedIpSharingMigratedV1 !== true)
    ) {
      try {
        writeJsonAtomic(this.settingsPath, merged)
      } catch {
        // Ignore best-effort migration persistence failure on read-only paths.
      }
    }
    return merged
  }

  async updateSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
    return this.withLock(() => {
      const current = this.getSettings()
      const merged = mergeSettings({
        ...current,
        ...patch,
        isolation: { ...current.isolation, ...(patch.isolation ?? {}) },
        memory: { ...current.memory, ...(patch.memory ?? {}) },
        mcp: { ...current.mcp, ...(patch.mcp ?? {}), host: '127.0.0.1' },
        orchestrator: { ...current.orchestrator, ...(patch.orchestrator ?? {}) }
      })
      if (merged.isolation.staggerMaxMs < merged.isolation.staggerMinMs) {
        merged.isolation.staggerMaxMs = merged.isolation.staggerMinMs
      }
      writeJsonAtomic(this.settingsPath, merged)
      return merged
    })
  }

  getOrchestratorConfig(): OrchestratorConfig {
    return this.getSettings().orchestrator
  }

  async updateOrchestratorConfig(
    patch: Partial<OrchestratorConfig>
  ): Promise<OrchestratorConfig> {
    const next = await this.updateSettings({
      orchestrator: {
        ...this.getOrchestratorConfig(),
        ...patch
      }
    })
    return next.orchestrator
  }

  getMemorySettings(): MemorySettings {
    return this.getSettings().memory
  }

  async updateMemorySettings(patch: Partial<MemorySettings>): Promise<MemorySettings> {
    const next = await this.updateSettings({
      memory: {
        ...this.getMemorySettings(),
        ...patch
      }
    })
    return next.memory
  }

  getMcpSettings(): McpSettings {
    return this.getSettings().mcp
  }

  async updateMcpSettings(patch: Partial<McpSettings>): Promise<McpSettings> {
    const next = await this.updateSettings({
      mcp: {
        ...this.getMcpSettings(),
        ...patch,
        host: '127.0.0.1'
      }
    })
    return next.mcp
  }

  // ---------------------------------------------------------------------------
  // Accounts
  // ---------------------------------------------------------------------------

  listAccounts(): MuseAccount[] {
    return readJsonFile<MuseAccount[]>(this.accountsPath, [], Array.isArray)
  }

  getAccount(accountId: string): MuseAccount | undefined {
    return this.listAccounts().find((a) => a.id === accountId)
  }

  async createAccount(input: CreateAccountInput): Promise<MuseAccount> {
    return this.withLock(() => {
      const accounts = this.listAccounts()
      const now = Date.now()
      const id = randomUUID()
      const proxySlotId = input.proxySlotId ?? null

      let boundSlotCountry: string | undefined
      if (proxySlotId) {
        const pool = this.listProxySlots()
        const maxAccountsPerProxy = this.getSettings().isolation.maxAccountsPerProxy
        const { pool: nextPool, slot } = assignSpecificPoolSlot(pool, proxySlotId, id, {
          maxAccountsPerProxy
        })
        boundSlotCountry = slot.lastCountry
        writeJsonAtomic(this.proxyPoolPath, nextPool)
      }

      const initialFingerprintOverrides: Partial<FingerprintProfile> | undefined =
        input.fingerprint?.geoMode !== 'locked' &&
        boundSlotCountry &&
        !input.fingerprint?.timezone &&
        !input.fingerprint?.locale
          ? { ...input.fingerprint, regionCode: input.fingerprint?.regionCode ?? boundSlotCountry }
          : input.fingerprint

      const account: MuseAccount = {
        id,
        name: input.name.trim() || `Muse ${accounts.length + 1}`,
        roleNote: input.roleNote?.trim() ?? '',
        visibility: input.visibility ?? 'team',
        pinned: Boolean(input.pinned),
        proxySlotId,
        strictProxyOnly: input.strictProxyOnly ?? true,
        fingerprint: createDeterministicFingerprint(id, initialFingerprintOverrides),
        health: 'active',
        createdAt: now,
        updatedAt: now
      }

      accounts.push(account)
      writeJsonAtomic(this.accountsPath, accounts)
      return account
    })
  }

  async updateAccount(accountId: string, patch: UpdateAccountInput): Promise<MuseAccount> {
    return this.withLock(() => {
      const accounts = this.listAccounts()
      const idx = accounts.findIndex((a) => a.id === accountId)
      if (idx < 0) {
        throw new Error(`Account not found: ${accountId}`)
      }
      const prev = accounts[idx]!

      let nextProxySlotId = prev.proxySlotId
      const proxySlotChanged =
        patch.proxySlotId !== undefined && patch.proxySlotId !== prev.proxySlotId
      let boundSlot: ProxySlot | undefined
      if (proxySlotChanged) {
        let pool = this.listProxySlots()
        if (patch.proxySlotId === null) {
          pool = releasePoolSlot(pool, accountId)
          nextProxySlotId = null
        } else {
          const maxAccountsPerProxy = this.getSettings().isolation.maxAccountsPerProxy
          const bound = assignSpecificPoolSlot(pool, patch.proxySlotId!, accountId, {
            maxAccountsPerProxy
          })
          pool = bound.pool
          nextProxySlotId = bound.slot.id
          boundSlot = bound.slot
        }
        writeJsonAtomic(this.proxyPoolPath, pool)
      } else if (nextProxySlotId) {
        boundSlot = this.listProxySlots().find((s) => s.id === nextProxySlotId)
      }

      const candidateCountry =
        patch.lastVerifiedCountry ??
        boundSlot?.lastCountry ??
        (proxySlotChanged ? undefined : prev.lastVerifiedCountry)

      let nextFingerprint = applyFingerprintGeoPatch(
        prev.fingerprint,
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

      const updated: MuseAccount = {
        ...prev,
        name: patch.name !== undefined ? patch.name.trim() || prev.name : prev.name,
        roleNote: patch.roleNote !== undefined ? patch.roleNote.trim() : prev.roleNote,
        visibility: patch.visibility ?? prev.visibility,
        pinned: patch.pinned ?? prev.pinned,
        proxySlotId: nextProxySlotId,
        strictProxyOnly: patch.strictProxyOnly ?? prev.strictProxyOnly,
        fingerprint: nextFingerprint,
        avatar: patch.avatar === undefined ? prev.avatar : (patch.avatar ?? undefined),
        health: patch.health ?? prev.health,
        lastVerifiedExitIp:
          patch.lastVerifiedExitIp !== undefined ? patch.lastVerifiedExitIp : prev.lastVerifiedExitIp,
        lastVerifiedCountry:
          patch.lastVerifiedCountry !== undefined
            ? patch.lastVerifiedCountry
            : prev.lastVerifiedCountry,
        lastLatencyMs: patch.lastLatencyMs !== undefined ? patch.lastLatencyMs : prev.lastLatencyMs,
        lastVerifiedAt:
          patch.lastVerifiedAt !== undefined ? patch.lastVerifiedAt : prev.lastVerifiedAt,
        quarantinedReason:
          patch.quarantinedReason !== undefined ? patch.quarantinedReason : prev.quarantinedReason,
        updatedAt: Date.now()
      }

      accounts[idx] = updated
      writeJsonAtomic(this.accountsPath, accounts)

      // Hard invariant: flipping an account to `standalone` immediately strips it from all rooms.
      if (prev.visibility === 'team' && updated.visibility === 'standalone') {
        const rooms = this.listRooms()
        const stripped = stripStandaloneFromRooms(rooms, accounts)
        if (stripped.changed) {
          writeJsonAtomic(this.roomsPath, stripped.rooms)
        }
      }

      return updated
    })
  }

  async deleteAccount(accountId: string): Promise<void> {
    await this.withLock(() => {
      const accounts = this.listAccounts()
      const nextAccounts = accounts.filter((a) => a.id !== accountId)
      if (nextAccounts.length === accounts.length) return
      writeJsonAtomic(this.accountsPath, nextAccounts)

      const pool = releasePoolSlot(this.listProxySlots(), accountId)
      writeJsonAtomic(this.proxyPoolPath, pool)

      const rooms = this.listRooms()
      const stripped = stripStandaloneFromRooms(rooms, nextAccounts)
      if (stripped.changed) {
        writeJsonAtomic(this.roomsPath, stripped.rooms)
      }
    })
  }

  async quarantineAccount(
    accountId: string,
    reason = 'Flagged or banned by upstream'
  ): Promise<{ account: MuseAccount; proxySlot?: ProxySlot; affectedAccountIds: string[] }> {
    return this.withLock(() => {
      const accounts = this.listAccounts()
      const idx = accounts.findIndex((a) => a.id === accountId)
      if (idx < 0) throw new Error(`Account not found: ${accountId}`)
      const prev = accounts[idx]!
      const now = Date.now()

      let quarantinedSlot: ProxySlot | undefined
      const detachedSet = new Set<string>()
      if (prev.proxySlotId) {
        const res = quarantinePoolSlot(this.listProxySlots(), prev.proxySlotId, reason, now)
        quarantinedSlot = res.quarantinedSlot
        for (const id of res.detachedAccountIds) {
          if (id !== accountId) detachedSet.add(id)
        }
        writeJsonAtomic(this.proxyPoolPath, res.pool)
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
            accounts[i] = {
              ...candidate,
              proxySlotId: null,
              updatedAt: now
            }
            affectedAccountIds.push(candidate.id)
          }
        }
      }

      writeJsonAtomic(this.accountsPath, accounts)
      return { account: updated, proxySlot: quarantinedSlot, affectedAccountIds }
    })
  }

  // ---------------------------------------------------------------------------
  // Proxy Pool
  // ---------------------------------------------------------------------------

  listProxySlots(): ProxySlot[] {
    return readJsonFile<ProxySlot[]>(this.proxyPoolPath, [], Array.isArray).map((slot) =>
      normalizePoolSlot(slot)
    )
  }

  getProxySlot(slotId: string): ProxySlot | undefined {
    return this.listProxySlots().find((s) => s.id === slotId)
  }

  async addProxySlots(
    entries: Array<
      {
        creds: ProxyCredentials
        secretRef?: string
        label?: string
      } & Partial<
        Pick<
          ProxySlot,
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
    >
  ): Promise<{ added: ProxySlot[]; items: ProxySlot[] }> {
    return this.withLock(() => {
      const existing = this.listProxySlots()
      const seen = new Set(
        existing.map((slot) => slot.nodeFingerprint || proxyEndpointIdentity(slot))
      )
      const added: ProxySlot[] = []
      const now = Date.now()

      for (const entry of entries) {
        const identity = entry.nodeFingerprint || proxyEndpointIdentity(entry.creds)
        if (seen.has(identity)) continue
        seen.add(identity)
        const slot: ProxySlot = {
          id: `px_${randomUUID().slice(0, 12)}`,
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

      writeJsonAtomic(this.proxyPoolPath, existing)
      return { added, items: existing }
    })
  }

  parseImportLines(rawText: string, defaultScheme: ProxyScheme = 'socks5h'): ProxyCredentials[] {
    const parsed: ProxyCredentials[] = []
    for (const line of rawText.split(/\r?\n/)) {
      const creds = parseProxyLine(line, defaultScheme)
      if (creds) parsed.push(creds)
    }
    return parsed
  }

  async updateProxySlot(
    slotId: string,
    patch: Partial<
      Pick<
        ProxySlot,
        | 'label'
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
  ): Promise<ProxySlot | undefined> {
    return this.withLock(() => {
      const pool = this.listProxySlots()
      const idx = pool.findIndex((s) => s.id === slotId)
      if (idx < 0) return undefined
      const updated: ProxySlot = { ...pool[idx]!, ...patch }
      pool[idx] = updated
      writeJsonAtomic(this.proxyPoolPath, pool)
      return updated
    })
  }

  async removeProxySlot(slotId: string): Promise<ProxySlot[]> {
    return this.withLock(() => {
      const pool = this.listProxySlots()
      const target = pool.find((s) => s.id === slotId)
      const nextPool = pool.filter((s) => s.id !== slotId)
      writeJsonAtomic(this.proxyPoolPath, nextPool)

      const boundIds = new Set(target ? getSlotAssignedAccountIds(target) : [])
      const currentAccounts = this.listAccounts()
      let accountsChanged = false
      const now = Date.now()
      const nextAccounts = currentAccounts.map((a) => {
        if (a.proxySlotId === slotId || boundIds.has(a.id)) {
          if (a.proxySlotId !== null) {
            accountsChanged = true
            return { ...a, proxySlotId: null, updatedAt: now }
          }
        }
        return a
      })
      if (accountsChanged) {
        writeJsonAtomic(this.accountsPath, nextAccounts)
      }
      return nextPool
    })
  }

  async quarantineProxySlot(slotId: string, reason?: string): Promise<ProxySlot> {
    return this.withLock(() => {
      const pool = this.listProxySlots()
      const { pool: nextPool, quarantinedSlot, detachedAccountIds } = quarantinePoolSlot(
        pool,
        slotId,
        reason
      )
      if (!quarantinedSlot) throw new Error(`Proxy slot not found: ${slotId}`)
      writeJsonAtomic(this.proxyPoolPath, nextPool)

      const detachedSet = new Set(detachedAccountIds)
      const currentAccounts = this.listAccounts()
      let accountsChanged = false
      const now = Date.now()
      const nextAccounts = currentAccounts.map((a) => {
        if (a.proxySlotId === slotId || detachedSet.has(a.id)) {
          if (a.proxySlotId !== null) {
            accountsChanged = true
            return { ...a, proxySlotId: null, updatedAt: now }
          }
        }
        return a
      })
      if (accountsChanged) {
        writeJsonAtomic(this.accountsPath, nextAccounts)
      }
      return quarantinedSlot
    })
  }

  async unquarantineProxySlot(slotId: string): Promise<ProxySlot> {
    return this.withLock(() => {
      const { pool: nextPool, restoredSlot } = unquarantinePoolSlot(this.listProxySlots(), slotId)
      if (!restoredSlot) throw new Error(`Proxy slot not found: ${slotId}`)
      writeJsonAtomic(this.proxyPoolPath, nextPool)
      return restoredSlot
    })
  }

  async assignProxySlot(
    accountId: string,
    slotId: string
  ): Promise<{ account: MuseAccount; slot: ProxySlot }> {
    return this.withLock(() => {
      const accounts = this.listAccounts()
      const idx = accounts.findIndex((a) => a.id === accountId)
      if (idx < 0) throw new Error(`Account not found: ${accountId}`)

      const maxAccountsPerProxy = this.getSettings().isolation.maxAccountsPerProxy
      const { pool: nextPool, slot } = assignSpecificPoolSlot(
        this.listProxySlots(),
        slotId,
        accountId,
        { maxAccountsPerProxy }
      )
      writeJsonAtomic(this.proxyPoolPath, nextPool)

      const prevAccount = accounts[idx]!
      const aligned = alignFingerprintToCountry(prevAccount.fingerprint, slot.lastCountry)
      const updatedAccount: MuseAccount = {
        ...prevAccount,
        proxySlotId: slot.id,
        fingerprint: aligned.fingerprint,
        updatedAt: Date.now()
      }
      accounts[idx] = updatedAccount
      writeJsonAtomic(this.accountsPath, accounts)
      return { account: updatedAccount, slot }
    })
  }

  async releaseAccountProxy(accountId: string): Promise<MuseAccount> {
    return this.withLock(() => {
      const accounts = this.listAccounts()
      const idx = accounts.findIndex((a) => a.id === accountId)
      if (idx < 0) throw new Error(`Account not found: ${accountId}`)

      const nextPool = releasePoolSlot(this.listProxySlots(), accountId)
      writeJsonAtomic(this.proxyPoolPath, nextPool)

      const updatedAccount: MuseAccount = {
        ...accounts[idx]!,
        proxySlotId: null,
        updatedAt: Date.now()
      }
      accounts[idx] = updatedAccount
      writeJsonAtomic(this.accountsPath, accounts)
      return updatedAccount
    })
  }

  async autoAssignProxyPool(): Promise<{ assignedCount: number; items: ProxySlot[] }> {
    return this.withLock(() => {
      const accounts = this.listAccounts()
      const activeAccountIds = accounts
        .filter((a) => a.health !== 'quarantined' && a.health !== 'banned')
        .map((a) => a.id)

      const isolation = this.getSettings().isolation
      const plan = planPoolAssignment(this.listProxySlots(), activeAccountIds, undefined, {
        maxAccountsPerProxy: isolation.maxAccountsPerProxy,
        excludeCnLeaked: Boolean(isolation.blockCnLeakedProxy)
      })
      writeJsonAtomic(this.proxyPoolPath, plan.pool)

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
      writeJsonAtomic(this.accountsPath, nextAccounts)
      return { assignedCount: plan.assigned.length, items: plan.pool }
    })
  }

  // ---------------------------------------------------------------------------
  // Rooms & Room Messages (strictly team-only members)
  // ---------------------------------------------------------------------------

  listRooms(): Room[] {
    const rooms = readJsonFile<Room[]>(this.roomsPath, [], Array.isArray)
    const accounts = this.listAccounts()
    return stripStandaloneFromRooms(rooms, accounts).rooms
  }

  getRoom(roomId: string): Room | undefined {
    return this.listRooms().find((r) => r.id === roomId)
  }

  async createRoom(input: {
    name: string
    description?: string
    mode?: RoomMode
    memberAccountIds: string[]
    orchestratorEnabled?: boolean
  }): Promise<Room> {
    return this.withLock(() => {
      const accounts = this.listAccounts()
      const members = sanitizeRoomMembers(input.memberAccountIds, accounts)
      const now = Date.now()
      const room: Room = {
        id: `room_${randomUUID().slice(0, 12)}`,
        name: input.name.trim() || 'New Collaboration Room',
        description: input.description?.trim(),
        mode: input.mode ?? 'orchestrator_led',
        memberAccountIds: members,
        orchestratorEnabled: input.orchestratorEnabled ?? true,
        createdAt: now,
        updatedAt: now
      }
      const rooms = readJsonFile<Room[]>(this.roomsPath, [], Array.isArray)
      rooms.push(room)
      writeJsonAtomic(this.roomsPath, rooms)
      return room
    })
  }

  async updateRoom(
    roomId: string,
    patch: Partial<Pick<Room, 'name' | 'description' | 'mode' | 'memberAccountIds' | 'orchestratorEnabled'>>
  ): Promise<Room> {
    return this.withLock(() => {
      const rooms = readJsonFile<Room[]>(this.roomsPath, [], Array.isArray)
      const idx = rooms.findIndex((r) => r.id === roomId)
      if (idx < 0) throw new Error(`Room not found: ${roomId}`)
      const prev = rooms[idx]!
      const accounts = this.listAccounts()
      const nextMembers =
        patch.memberAccountIds !== undefined
          ? sanitizeRoomMembers(patch.memberAccountIds, accounts)
          : sanitizeRoomMembers(prev.memberAccountIds, accounts)
      const updated: Room = {
        ...prev,
        name: patch.name !== undefined ? patch.name.trim() || prev.name : prev.name,
        description: patch.description !== undefined ? patch.description.trim() : prev.description,
        mode: patch.mode ?? prev.mode,
        memberAccountIds: nextMembers,
        orchestratorEnabled: patch.orchestratorEnabled ?? prev.orchestratorEnabled,
        updatedAt: Date.now()
      }
      rooms[idx] = updated
      writeJsonAtomic(this.roomsPath, rooms)
      return updated
    })
  }

  async deleteRoom(roomId: string): Promise<void> {
    await this.withLock(() => {
      const rooms = readJsonFile<Room[]>(this.roomsPath, [], Array.isArray)
      writeJsonAtomic(
        this.roomsPath,
        rooms.filter((r) => r.id !== roomId)
      )
      const msgMap = readJsonFile<Record<string, RoomMessage[]>>(
        this.roomMessagesPath,
        {},
        isRecord
      )
      if (roomId in msgMap) {
        delete msgMap[roomId]
        writeJsonAtomic(this.roomMessagesPath, msgMap)
      }
    })
  }

  listRoomMessages(roomId: string): RoomMessage[] {
    const msgMap = readJsonFile<Record<string, RoomMessage[]>>(
      this.roomMessagesPath,
      {},
      isRecord
    )
    return Array.isArray(msgMap[roomId]) ? msgMap[roomId]! : []
  }

  async appendRoomMessage(message: RoomMessage): Promise<RoomMessage> {
    return this.withLock(() => {
      const msgMap = readJsonFile<Record<string, RoomMessage[]>>(
        this.roomMessagesPath,
        {},
        isRecord
      )
      const list = Array.isArray(msgMap[message.roomId]) ? msgMap[message.roomId]! : []
      list.push(message)
      msgMap[message.roomId] = list.slice(-500)
      writeJsonAtomic(this.roomMessagesPath, msgMap)
      return message
    })
  }

  // ---------------------------------------------------------------------------
  // Tasks
  // ---------------------------------------------------------------------------

  listTasks(): TaskRecord[] {
    return readJsonFile<TaskRecord[]>(this.tasksPath, [], Array.isArray)
  }

  getTask(taskId: string): TaskRecord | undefined {
    return this.listTasks().find((t) => t.id === taskId)
  }

  async upsertTask(task: TaskRecord): Promise<TaskRecord> {
    return this.withLock(() => {
      const tasks = this.listTasks()
      const idx = tasks.findIndex((t) => t.id === task.id)
      if (idx >= 0) {
        tasks[idx] = task
      } else {
        tasks.unshift(task)
      }
      writeJsonAtomic(this.tasksPath, tasks.slice(0, 1000))
      return task
    })
  }

  // ---------------------------------------------------------------------------
  // Orchestrator Messages
  // ---------------------------------------------------------------------------

  listOrchestratorMessages(sessionId = 'default'): OrchestratorMessage[] {
    const msgMap = readJsonFile<Record<string, OrchestratorMessage[]>>(
      this.orchestratorMessagesPath,
      {},
      isRecord
    )
    return Array.isArray(msgMap[sessionId]) ? msgMap[sessionId]! : []
  }

  async appendOrchestratorMessage(message: OrchestratorMessage): Promise<OrchestratorMessage> {
    return this.withLock(() => {
      const msgMap = readJsonFile<Record<string, OrchestratorMessage[]>>(
        this.orchestratorMessagesPath,
        {},
        isRecord
      )
      const list = Array.isArray(msgMap[message.sessionId]) ? msgMap[message.sessionId]! : []
      list.push(message)
      msgMap[message.sessionId] = list.slice(-500)
      writeJsonAtomic(this.orchestratorMessagesPath, msgMap)
      return message
    })
  }

  async clearOrchestratorMessages(sessionId = 'default'): Promise<void> {
    await this.withLock(() => {
      const msgMap = readJsonFile<Record<string, OrchestratorMessage[]>>(
        this.orchestratorMessagesPath,
        {},
        isRecord
      )
      msgMap[sessionId] = []
      writeJsonAtomic(this.orchestratorMessagesPath, msgMap)
    })
  }
}
