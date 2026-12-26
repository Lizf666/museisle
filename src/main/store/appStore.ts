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
  CHROME_DESKTOP_VERSIONS,
  buildChromeUserAgentBrands,
  inferDeviceOsFromFingerprint,
  pickDevicePreset,
  resolveTargetDeviceOs,
  syncFingerprintChromeVersion
} from '@shared/deviceProfiles'
import {
  DEFAULT_GEO_COUNTRY,
  FALLBACK_GEO_PROFILE,
  inferRegionCodeFromTimezone,
  lookupGeoProfileForCountry,
  normalizeCountryCode
} from '@shared/geoProfiles'
import {
  DEFAULT_MAX_ACCOUNTS_PER_PROXY,
  DEFAULT_PROXY_POOL_ID,
  DEFAULT_PROXY_POOL_NAME,
  assignSpecificPoolSlot,
  clampMaxAccountsPerProxy,
  createMutex,
  getSlotAssignedAccountIds,
  normalizePoolSlot,
  normalizeSlotPoolId,
  pickBestSlotInPool,
  planPoolAssignment,
  quarantinePoolSlot,
  releasePoolSlot,
  unquarantinePoolSlot
} from '@shared/proxyPool'
import { parseProxyLine, proxyEndpointIdentity } from '@shared/proxyUrl'
import {
  getSiteProviderSpec,
  normalizeAccountVisibilityForProvider,
  providerEnforcesCnLeakBlock,
  resolveAccountProvider
} from '@shared/siteProviders'
import type {
  AppSettings,
  CreateAccountInput,
  CreateProxyPoolInput,
  DeviceOsPreference,
  FingerprintGeoMode,
  FingerprintGeoPatch,
  FingerprintProfile,
  McpSettings,
  MemorySettings,
  MuseAccount,
  OrchestratorConfig,
  OrchestratorMessage,
  ProxyCredentials,
  ProxyPool,
  ProxyScheme,
  ProxySlot,
  Room,
  RoomMessage,
  RoomMode,
  TaskRecord,
  UpdateAccountInput,
  UpdateProxyPoolInput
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

export interface CreateFingerprintOptions {
  deviceOs?: DeviceOsPreference
  hostPlatform?: string
  usedPresetCounts?: ReadonlyMap<string, number>
}

export function createDeterministicFingerprint(
  seedInput?: string,
  overrides?: Partial<FingerprintProfile>,
  options?: CreateFingerprintOptions
): FingerprintProfile {
  const profileSeed = overrides?.profileSeed ?? seedInput ?? randomUUID()
  const digest = createHash('sha256').update(profileSeed).digest()
  const hostPlatform = options?.hostPlatform ?? process.platform
  const targetOs = resolveTargetDeviceOs(
    options?.deviceOs ?? overrides?.deviceOs ?? 'auto',
    hostPlatform
  )
  const preset = pickDevicePreset(profileSeed, targetOs, options?.usedPresetCounts)
  const version = CHROME_DESKTOP_VERSIONS[digest[0]! % CHROME_DESKTOP_VERSIONS.length]!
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
    `Mozilla/5.0 (${preset.uaPlatformToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version} Safari/537.36`

  const { brands, fullVersionList } = buildChromeUserAgentBrands(version)
  const userAgentMetadata = overrides?.userAgentMetadata ?? {
    brands,
    fullVersionList,
    fullVersion: version,
    platform: preset.chPlatform,
    platformVersion: preset.platformVersion,
    architecture: preset.architecture,
    model: '',
    mobile: false,
    bitness: preset.bitness,
    wow64: false
  }

  return {
    profileSeed,
    devicePresetId: overrides?.devicePresetId ?? preset.id,
    deviceLabel: overrides?.deviceLabel ?? preset.label,
    deviceOs: overrides?.deviceOs ?? preset.os,
    userAgent,
    userAgentMetadata,
    geoMode,
    regionCode,
    timezone,
    locale,
    acceptLanguage,
    hardwareConcurrency: overrides?.hardwareConcurrency ?? preset.hardwareConcurrency,
    deviceMemory: overrides?.deviceMemory ?? preset.deviceMemory,
    screen: overrides?.screen ?? { ...preset.screen },
    webgl: overrides?.webgl ?? { ...preset.webgl },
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
        typeof mcp.port === 'number' &&
        Number.isInteger(mcp.port) &&
        mcp.port >= 1024 &&
        mcp.port <= 65535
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
        orchestrator.toolCallMode === 'native_tools' ||
        orchestrator.toolCallMode === 'json_fallback'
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
  private readonly proxyPoolsPath: string
  private readonly roomsPath: string
  private readonly roomMessagesPath: string
  private readonly tasksPath: string
  private readonly orchestratorMessagesPath: string
  private readonly settingsPath: string
  private readonly withLock = createMutex()

  constructor(private readonly dataDir: string) {
    this.accountsPath = join(dataDir, 'accounts.json')
    this.proxyPoolPath = join(dataDir, 'proxy-pool.json')
    this.proxyPoolsPath = join(dataDir, 'proxy-pools.json')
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

  async updateOrchestratorConfig(patch: Partial<OrchestratorConfig>): Promise<OrchestratorConfig> {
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

  /**
   * Synchronize stale persisted Chrome versions (e.g. Electron 35's Chrome 134/135) and GREASE
   * brand metadata to the current Chromium 156 engine without touching OS, preset, GPU, screen,
   * geo, noiseSeed, or session cookies.
   */
  async migrateStaleChromeVersions(): Promise<number> {
    return this.withLock(() => {
      const accounts = this.listAccounts()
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
        writeJsonAtomic(this.accountsPath, next)
      }
      return migrated
    })
  }

  async createAccount(input: CreateAccountInput): Promise<MuseAccount> {
    return this.withLock(() => {
      const accounts = this.listAccounts()
      const now = Date.now()
      const id = randomUUID()
      const rawPoolId = input.proxyPoolId?.trim() || null
      if (rawPoolId && !this.getProxyPool(rawPoolId)) {
        throw new Error(`Proxy pool not found: ${rawPoolId}`)
      }

      const provider = resolveAccountProvider(input.provider)
      const providerSpec = getSiteProviderSpec(provider)
      const enforceCnLeak = providerEnforcesCnLeakBlock(provider)

      let proxySlotId = input.proxySlotId ?? null
      const isolation = this.getSettings().isolation
      if (!proxySlotId && rawPoolId) {
        const picked = pickBestSlotInPool(this.listProxySlots(), rawPoolId, {
          excludeCnLeaked: Boolean(enforceCnLeak && isolation.blockCnLeakedProxy),
          maxAccountsPerProxy: isolation.maxAccountsPerProxy,
          forAccountId: id
        })
        if (picked) {
          proxySlotId = picked.id
        }
      }

      let boundSlotCountry: string | undefined
      if (proxySlotId) {
        const pool = this.listProxySlots()
        const { pool: nextPool, slot } = assignSpecificPoolSlot(pool, proxySlotId, id, {
          maxAccountsPerProxy: isolation.maxAccountsPerProxy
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

      const usedPresetCounts = new Map<string, number>()
      for (const existing of accounts) {
        const fp = existing.fingerprint
        if (!fp) continue
        const pid =
          fp.devicePresetId ||
          pickDevicePreset(fp.profileSeed || fp.userAgent, inferDeviceOsFromFingerprint(fp)).id
        usedPresetCounts.set(pid, (usedPresetCounts.get(pid) ?? 0) + 1)
      }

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
        fingerprint: createDeterministicFingerprint(id, initialFingerprintOverrides, {
          deviceOs: input.deviceOs,
          usedPresetCounts
        }),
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
      const isolation = this.getSettings().isolation

      let nextProxyPoolId: string | null | undefined = prev.proxyPoolId ?? null
      const proxyPoolChanged =
        patch.proxyPoolId !== undefined && patch.proxyPoolId !== nextProxyPoolId
      if (patch.proxyPoolId !== undefined) {
        const trimmedPoolId = patch.proxyPoolId?.trim() || null
        if (trimmedPoolId && !this.getProxyPool(trimmedPoolId)) {
          throw new Error(`Proxy pool not found: ${trimmedPoolId}`)
        }
        nextProxyPoolId = trimmedPoolId
      }

      let desiredSlotId = patch.proxySlotId !== undefined ? patch.proxySlotId : prev.proxySlotId
      // When switching an account to a proxy pool without picking a specific slot in that pool,
      // automatically choose the best healthy slot from the target pool (excluding CN-leaked only for platforms that enforce it).
      if (proxyPoolChanged && nextProxyPoolId && patch.proxySlotId === undefined) {
        const allSlots = this.listProxySlots()
        const currentSlot = desiredSlotId ? allSlots.find((s) => s.id === desiredSlotId) : undefined
        const alreadyInTargetPool =
          currentSlot &&
          normalizeSlotPoolId(currentSlot.poolId) === nextProxyPoolId &&
          currentSlot.status !== 'quarantined' &&
          currentSlot.status !== 'error'
        if (!alreadyInTargetPool) {
          const picked = pickBestSlotInPool(allSlots, nextProxyPoolId, {
            excludeCnLeaked: Boolean(
              isolation.blockCnLeakedProxy && providerEnforcesCnLeakBlock(prev)
            ),
            maxAccountsPerProxy: isolation.maxAccountsPerProxy,
            forAccountId: accountId
          })
          desiredSlotId = picked?.id ?? null
        }
      }

      let nextProxySlotId = prev.proxySlotId
      const proxySlotChanged = desiredSlotId !== prev.proxySlotId
      let boundSlot: ProxySlot | undefined
      if (proxySlotChanged) {
        let pool = this.listProxySlots()
        if (desiredSlotId === null) {
          pool = releasePoolSlot(pool, accountId)
          nextProxySlotId = null
        } else {
          const bound = assignSpecificPoolSlot(pool, desiredSlotId!, accountId, {
            maxAccountsPerProxy: isolation.maxAccountsPerProxy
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

      let baseFingerprint = prev.fingerprint
      if (patch.regenerateDeviceFingerprint) {
        const requestedOs: DeviceOsPreference =
          patch.regenerateDeviceFingerprint === true
            ? inferDeviceOsFromFingerprint(prev.fingerprint)
            : patch.regenerateDeviceFingerprint
        const usedPresetCounts = new Map<string, number>()
        for (const existing of accounts) {
          if (existing.id === accountId) continue
          const fp = existing.fingerprint
          if (!fp) continue
          const pid =
            fp.devicePresetId ||
            pickDevicePreset(fp.profileSeed || fp.userAgent, inferDeviceOsFromFingerprint(fp)).id
          usedPresetCounts.set(pid, (usedPresetCounts.get(pid) ?? 0) + 1)
        }
        // Discourage rolling the exact same device preset the account previously had.
        const prevEffectivePresetId =
          prev.fingerprint.devicePresetId ||
          pickDevicePreset(
            prev.fingerprint.profileSeed || prev.fingerprint.userAgent,
            inferDeviceOsFromFingerprint(prev.fingerprint)
          ).id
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
          {
            deviceOs: requestedOs,
            usedPresetCounts
          }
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

      const nextAutoFailover =
        patch.autoFailoverInPool === undefined
          ? prev.autoFailoverInPool
          : patch.autoFailoverInPool === null
            ? undefined
            : Boolean(patch.autoFailoverInPool)

      const provider = resolveAccountProvider(prev)
      const nextVisibility = normalizeAccountVisibilityForProvider(
        provider,
        patch.visibility ?? prev.visibility
      )

      const updated: MuseAccount = {
        ...prev,
        provider,
        name: patch.name !== undefined ? patch.name.trim() || prev.name : prev.name,
        roleNote: patch.roleNote !== undefined ? patch.roleNote.trim() : prev.roleNote,
        visibility: nextVisibility,
        pinned: patch.pinned ?? prev.pinned,
        proxySlotId: nextProxySlotId,
        proxyPoolId: nextProxyPoolId,
        autoFailoverInPool: nextAutoFailover,
        strictProxyOnly: patch.strictProxyOnly ?? prev.strictProxyOnly,
        fingerprint: nextFingerprint,
        avatar: patch.avatar === undefined ? prev.avatar : (patch.avatar ?? undefined),
        microphoneAccess:
          patch.microphoneAccess === undefined
            ? prev.microphoneAccess
            : (patch.microphoneAccess ?? undefined),
        health: patch.health ?? prev.health,
        lastVerifiedExitIp:
          patch.lastVerifiedExitIp !== undefined
            ? (patch.lastVerifiedExitIp ?? undefined)
            : prev.lastVerifiedExitIp,
        lastVerifiedCountry:
          patch.lastVerifiedCountry !== undefined
            ? (patch.lastVerifiedCountry ?? undefined)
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
  // Proxy Pools (named collections of slots with optional subscription URL & auto-failover)
  // ---------------------------------------------------------------------------

  private readNormalizedProxyPools(): ProxyPool[] {
    const raw = readJsonFile<ProxyPool[]>(this.proxyPoolsPath, [], Array.isArray)
    const now = Date.now()
    const seen = new Set<string>()
    const pools: ProxyPool[] = []

    for (const item of raw) {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id.trim())
        continue
      const id = item.id.trim()
      if (seen.has(id)) continue
      seen.add(id)
      const isDefault = id === DEFAULT_PROXY_POOL_ID
      pools.push({
        id,
        name:
          typeof item.name === 'string' && item.name.trim()
            ? item.name.trim()
            : isDefault
              ? DEFAULT_PROXY_POOL_NAME
              : id,
        note: typeof item.note === 'string' && item.note.trim() ? item.note.trim() : undefined,
        ...(isDefault ? { isDefault: true } : {}),
        autoFailover: Boolean(item.autoFailover),
        subscriptionUrl:
          typeof item.subscriptionUrl === 'string' && item.subscriptionUrl.trim()
            ? item.subscriptionUrl.trim()
            : undefined,
        subscriptionFetchProxy:
          typeof item.subscriptionFetchProxy === 'string' && item.subscriptionFetchProxy.trim()
            ? item.subscriptionFetchProxy.trim()
            : undefined,
        lastSyncedAt: typeof item.lastSyncedAt === 'number' ? item.lastSyncedAt : undefined,
        lastSyncSummary:
          typeof item.lastSyncSummary === 'string' && item.lastSyncSummary.trim()
            ? item.lastSyncSummary.trim()
            : undefined,
        lastSyncError:
          typeof item.lastSyncError === 'string' && item.lastSyncError.trim()
            ? item.lastSyncError.trim()
            : undefined,
        createdAt: typeof item.createdAt === 'number' ? item.createdAt : now,
        updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : now
      })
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

  listProxyPools(): ProxyPool[] {
    return this.readNormalizedProxyPools()
  }

  getProxyPool(poolId: string): ProxyPool | undefined {
    const norm = normalizeSlotPoolId(poolId)
    return this.readNormalizedProxyPools().find((p) => p.id === norm)
  }

  async createProxyPool(input: CreateProxyPoolInput): Promise<ProxyPool> {
    return this.withLock(() => {
      const name = input.name.trim()
      if (!name) {
        throw new Error('代理池名称不能为空')
      }
      const pools = this.readNormalizedProxyPools()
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
      writeJsonAtomic(this.proxyPoolsPath, pools)
      return pool
    })
  }

  async updateProxyPool(
    poolId: string,
    patch: UpdateProxyPoolInput &
      Partial<Pick<ProxyPool, 'lastSyncedAt' | 'lastSyncSummary' | 'lastSyncError'>>
  ): Promise<ProxyPool> {
    return this.withLock(() => {
      const normId = normalizeSlotPoolId(poolId)
      const pools = this.readNormalizedProxyPools()
      const idx = pools.findIndex((p) => p.id === normId)
      if (idx < 0) {
        throw new Error(`Proxy pool not found: ${poolId}`)
      }
      const prev = pools[idx]!
      const nextName = patch.name !== undefined ? patch.name.trim() : prev.name
      if (!nextName) {
        throw new Error('代理池名称不能为空')
      }
      const nextSubUrl =
        patch.subscriptionUrl === undefined
          ? prev.subscriptionUrl
          : patch.subscriptionUrl === null || !patch.subscriptionUrl.trim()
            ? undefined
            : patch.subscriptionUrl.trim()

      const updated: ProxyPool = {
        ...prev,
        name: nextName,
        note: patch.note !== undefined ? patch.note.trim() || undefined : prev.note,
        autoFailover:
          patch.autoFailover !== undefined ? Boolean(patch.autoFailover) : prev.autoFailover,
        subscriptionUrl: nextSubUrl,
        subscriptionFetchProxy:
          patch.subscriptionFetchProxy !== undefined
            ? patch.subscriptionFetchProxy.trim() || undefined
            : prev.subscriptionFetchProxy,
        lastSyncedAt: patch.lastSyncedAt !== undefined ? patch.lastSyncedAt : prev.lastSyncedAt,
        lastSyncSummary:
          patch.lastSyncSummary !== undefined
            ? patch.lastSyncSummary || undefined
            : prev.lastSyncSummary,
        lastSyncError:
          patch.lastSyncError !== undefined ? patch.lastSyncError || undefined : prev.lastSyncError,
        updatedAt: Date.now()
      }
      pools[idx] = updated
      writeJsonAtomic(this.proxyPoolsPath, pools)
      return updated
    })
  }

  async deleteProxyPool(
    poolId: string,
    opts?: { deleteSlots?: boolean }
  ): Promise<{
    pools: ProxyPool[]
    items: ProxySlot[]
    removedSlots: ProxySlot[]
    affectedAccountIds: string[]
  }> {
    return this.withLock(() => {
      const normId = normalizeSlotPoolId(poolId)
      if (normId === DEFAULT_PROXY_POOL_ID) {
        throw new Error('默认代理池不可删除（可重命名或修改配置）')
      }
      const pools = this.readNormalizedProxyPools()
      if (!pools.some((p) => p.id === normId)) {
        throw new Error(`Proxy pool not found: ${poolId}`)
      }
      const slots = this.listProxySlots()
      const nextPools = pools.filter((p) => p.id !== normId)
      writeJsonAtomic(this.proxyPoolsPath, nextPools)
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
      writeJsonAtomic(this.proxyPoolPath, nextSlots)

      const accounts = this.listAccounts()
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
        writeJsonAtomic(this.accountsPath, nextAccounts)
      }

      return {
        pools: nextPools,
        items: nextSlots,
        removedSlots,
        affectedAccountIds: Array.from(affectedAccountSet)
      }
    })
  }

  // ---------------------------------------------------------------------------
  // Proxy Slots
  // ---------------------------------------------------------------------------

  listProxySlots(): ProxySlot[] {
    const validPoolIds = new Set(this.readNormalizedProxyPools().map((p) => p.id))
    return readJsonFile<ProxySlot[]>(this.proxyPoolPath, [], Array.isArray).map((slot) => {
      const normalized = normalizePoolSlot(slot)
      if (!validPoolIds.has(normalized.poolId!)) {
        return { ...normalized, poolId: DEFAULT_PROXY_POOL_ID }
      }
      return normalized
    })
  }

  getProxySlot(slotId: string): ProxySlot | undefined {
    return this.listProxySlots().find((s) => s.id === slotId)
  }

  async moveProxySlotsToPool(
    slotIds: readonly string[],
    targetPoolId: string
  ): Promise<ProxySlot[]> {
    return this.withLock(() => {
      const normTarget = normalizeSlotPoolId(targetPoolId)
      if (!this.getProxyPool(normTarget)) {
        throw new Error(`Proxy pool not found: ${targetPoolId}`)
      }
      const targetSet = new Set(slotIds)
      const next = this.listProxySlots().map((slot) =>
        targetSet.has(slot.id) ? { ...slot, poolId: normTarget } : slot
      )
      writeJsonAtomic(this.proxyPoolPath, next)
      return next
    })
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
    >
  ): Promise<{ added: ProxySlot[]; items: ProxySlot[] }> {
    return this.withLock(() => {
      const validPoolIds = new Set(this.readNormalizedProxyPools().map((p) => p.id))
      const existing = this.listProxySlots()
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
      const {
        pool: nextPool,
        quarantinedSlot,
        detachedAccountIds
      } = quarantinePoolSlot(pool, slotId, reason)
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
    slotId: string,
    opts?: { preservePoolId?: boolean }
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
      const nextPoolId = opts?.preservePoolId
        ? prevAccount.proxyPoolId
        : prevAccount.proxyPoolId &&
            normalizeSlotPoolId(slot.poolId) === normalizeSlotPoolId(prevAccount.proxyPoolId)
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
      writeJsonAtomic(this.accountsPath, accounts)
      return { account: updatedAccount, slot }
    })
  }

  /**
   * Put back the node an account used before an auto-failover that found no working node.
   * Returns `undefined` and changes nothing when that node was removed, quarantined or filled up meanwhile.
   */
  async restoreAccountProxyBinding(
    accountId: string,
    binding: Pick<MuseAccount, 'proxySlotId' | 'proxyPoolId' | 'fingerprint'>
  ): Promise<MuseAccount | undefined> {
    return this.withLock(() => {
      const accounts = this.listAccounts()
      const idx = accounts.findIndex((a) => a.id === accountId)
      if (idx < 0) return undefined
      const slots = this.listProxySlots()
      let nextSlots: ProxySlot[]
      if (binding.proxySlotId) {
        try {
          nextSlots = assignSpecificPoolSlot(slots, binding.proxySlotId, accountId, {
            maxAccountsPerProxy: this.getSettings().isolation.maxAccountsPerProxy
          }).pool
        } catch {
          return undefined
        }
      } else {
        nextSlots = releasePoolSlot(slots, accountId)
      }
      writeJsonAtomic(this.proxyPoolPath, nextSlots)
      const restored: MuseAccount = {
        ...accounts[idx]!,
        proxySlotId: binding.proxySlotId,
        proxyPoolId: binding.proxyPoolId ?? null,
        fingerprint: binding.fingerprint,
        updatedAt: Date.now()
      }
      accounts[idx] = restored
      writeJsonAtomic(this.accountsPath, accounts)
      return restored
    })
  }

  /**
   * Pick and assign the best healthy (non-CN-leaked by default) slot in `poolId` to `accountId`.
   * Used both when launching a pool-bound account with no active slot and during optional auto-failover.
   */
  async assignBestSlotFromPool(
    accountId: string,
    poolId: string,
    opts?: {
      excludeSlotIds?: ReadonlySet<string>
      excludeCnLeaked?: boolean
      preservePoolBinding?: boolean
    }
  ): Promise<{ account: MuseAccount; slot: ProxySlot } | null> {
    return this.withLock(() => {
      const accounts = this.listAccounts()
      const idx = accounts.findIndex((a) => a.id === accountId)
      if (idx < 0) throw new Error(`Account not found: ${accountId}`)

      const normPoolId = normalizeSlotPoolId(poolId)
      const allSlots = this.listProxySlots()
      const isolation = this.getSettings().isolation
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
      writeJsonAtomic(this.proxyPoolPath, nextPool)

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
        proxyPoolId: null,
        updatedAt: Date.now()
      }
      accounts[idx] = updatedAccount
      writeJsonAtomic(this.accountsPath, accounts)
      return updatedAccount
    })
  }

  async autoAssignProxyPool(
    poolId?: string
  ): Promise<{ assignedCount: number; items: ProxySlot[] }> {
    return this.withLock(() => {
      const targetPoolId = poolId ? normalizeSlotPoolId(poolId) : undefined
      if (targetPoolId && !this.getProxyPool(targetPoolId)) {
        throw new Error(`Proxy pool not found: ${poolId}`)
      }
      const accounts = this.listAccounts()
      const activeAccountIds = accounts
        .filter((a) => a.health !== 'quarantined' && a.health !== 'banned')
        .map((a) => a.id)

      const isolation = this.getSettings().isolation
      const cnLeakExemptAccountIds = new Set(
        accounts.filter((a) => !providerEnforcesCnLeakBlock(a)).map((a) => a.id)
      )
      const plan = planPoolAssignment(this.listProxySlots(), activeAccountIds, undefined, {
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
    patch: Partial<
      Pick<Room, 'name' | 'description' | 'mode' | 'memberAccountIds' | 'orchestratorEnabled'>
    >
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
    const msgMap = readJsonFile<Record<string, RoomMessage[]>>(this.roomMessagesPath, {}, isRecord)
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
