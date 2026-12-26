/**
 * Application settings defaults, schema coercion, and one-time migrations.
 *
 * Responsibility: provide confirmed safe defaults and sanitize persisted `settings.json` records
 * Features: safe settings persistence, legacy theme & IP-sharing migrations
 * Depends on: proxyPool, types
 */

import { DEFAULT_MAX_ACCOUNTS_PER_PROXY, clampMaxAccountsPerProxy } from '@shared/proxyPool'
import type { AppSettings, McpSettings, MemorySettings, OrchestratorConfig } from '@shared/types'

export const DEFAULT_MCP_PORT = 39391

export function isRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw)
}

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

function pickBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function pickTrimmedString(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value.trim() : fallback
}

function pickNonEmptyTrimmed(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback
}

function pickNonEmptyString(value: unknown, fallback: string): string {
  return typeof value === 'string' && value ? value : fallback
}

function pickRoundedMin(value: unknown, min: number, fallback: number): number {
  return typeof value === 'number' && value >= min ? Math.round(value) : fallback
}

function pickUnion<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback
}

function mergeIsolationSettings(
  raw: Record<string, unknown>,
  defaults: AppSettings['isolation'],
  ipSharingMigrated: boolean
): AppSettings['isolation'] {
  const maxAccountsPerProxy = !ipSharingMigrated
    ? defaults.maxAccountsPerProxy
    : clampMaxAccountsPerProxy(
        typeof raw.maxAccountsPerProxy === 'number' ? raw.maxAccountsPerProxy : undefined,
        defaults.maxAccountsPerProxy
      )
  const warmPoolSize =
    typeof raw.warmPoolSize === 'number'
      ? Math.max(1, Math.min(8, Math.round(raw.warmPoolSize)))
      : defaults.warmPoolSize

  return {
    warmPoolSize,
    maxAccountsPerProxy,
    staggerMinMs: pickRoundedMin(raw.staggerMinMs, 0, defaults.staggerMinMs),
    staggerMaxMs: pickRoundedMin(raw.staggerMaxMs, 0, defaults.staggerMaxMs),
    enforceExitIpCheck: pickBoolean(raw.enforceExitIpCheck, defaults.enforceExitIpCheck),
    preLaunchProxyCheck: pickBoolean(raw.preLaunchProxyCheck, defaults.preLaunchProxyCheck),
    relayProxyEnabled: pickBoolean(raw.relayProxyEnabled, Boolean(defaults.relayProxyEnabled)),
    relayProxyUrl: pickTrimmedString(raw.relayProxyUrl, defaults.relayProxyUrl ?? ''),
    checkCnLeakOnProbe: pickBoolean(
      raw.checkCnLeakOnProbe,
      Boolean(defaults.checkCnLeakOnProbe ?? true)
    ),
    blockCnLeakedProxy: pickBoolean(raw.blockCnLeakedProxy, Boolean(defaults.blockCnLeakedProxy)),
    chainCoreThroughRelay: pickBoolean(
      raw.chainCoreThroughRelay,
      Boolean(defaults.chainCoreThroughRelay)
    ),
    proxyCoreBinaryPath: pickTrimmedString(
      raw.proxyCoreBinaryPath,
      defaults.proxyCoreBinaryPath ?? ''
    ),
    bypassHostTun: pickBoolean(raw.bypassHostTun, Boolean(defaults.bypassHostTun ?? true)),
    bypassTunInterface: pickTrimmedString(
      raw.bypassTunInterface,
      defaults.bypassTunInterface ?? ''
    ),
    blockDirectIpMatch: pickBoolean(raw.blockDirectIpMatch, Boolean(defaults.blockDirectIpMatch))
  }
}

function mergeMemorySettings(
  raw: Record<string, unknown>,
  defaults: MemorySettings
): MemorySettings {
  return {
    manualObserverMode: pickUnion(
      raw.manualObserverMode,
      ['off', 'title_only', 'summary'] as const,
      defaults.manualObserverMode
    ),
    observerDebounceMs: pickRoundedMin(raw.observerDebounceMs, 1000, defaults.observerDebounceMs),
    autoDailySummary: pickBoolean(raw.autoDailySummary, defaults.autoDailySummary),
    contextTokenBudget: pickRoundedMin(raw.contextTokenBudget, 500, defaults.contextTokenBudget)
  }
}

function mergeMcpSettings(raw: Record<string, unknown>, defaults: McpSettings): McpSettings {
  const validPort =
    typeof raw.port === 'number' &&
    Number.isInteger(raw.port) &&
    raw.port >= 1024 &&
    raw.port <= 65535
  return {
    enabled: pickBoolean(raw.enabled, defaults.enabled),
    host: '127.0.0.1',
    port: validPort ? (raw.port as number) : defaults.port,
    routingPolicy: pickUnion(
      raw.routingPolicy,
      ['both', 'orchestrator_only', 'direct_only'] as const,
      defaults.routingPolicy
    ),
    approvalMode: pickUnion(
      raw.approvalMode,
      ['prompt_every_write', 'allow_authorized', 'read_only'] as const,
      defaults.approvalMode
    ),
    cooldownSec: pickRoundedMin(raw.cooldownSec, 0, defaults.cooldownSec),
    maxTasksPerHour: pickRoundedMin(raw.maxTasksPerHour, 1, defaults.maxTasksPerHour),
    bearerTokenRef: pickNonEmptyString(raw.bearerTokenRef, defaults.bearerTokenRef)
  }
}

function mergeOrchestratorSettings(
  raw: Record<string, unknown>,
  defaults: OrchestratorConfig
): OrchestratorConfig {
  const customHeaders = isRecord(raw.customHeaders)
    ? Object.fromEntries(
        Object.entries(raw.customHeaders).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string'
        )
      )
    : {}
  const customProxyUrl =
    typeof raw.customProxyUrl === 'string' && raw.customProxyUrl.trim()
      ? raw.customProxyUrl.trim()
      : undefined
  return {
    baseUrl: pickNonEmptyTrimmed(raw.baseUrl, defaults.baseUrl),
    apiKeyRef: pickNonEmptyString(raw.apiKeyRef, defaults.apiKeyRef),
    model: pickNonEmptyTrimmed(raw.model, defaults.model),
    temperature:
      typeof raw.temperature === 'number'
        ? Math.max(0, Math.min(2, raw.temperature))
        : defaults.temperature,
    maxTokens: pickRoundedMin(raw.maxTokens, 64, defaults.maxTokens),
    requestTimeoutMs: pickRoundedMin(raw.requestTimeoutMs, 1000, defaults.requestTimeoutMs),
    toolCallMode: pickUnion(
      raw.toolCallMode,
      ['native_tools', 'json_fallback'] as const,
      defaults.toolCallMode
    ),
    customUserAgent:
      typeof raw.customUserAgent === 'string' ? raw.customUserAgent : defaults.customUserAgent,
    customHeaders,
    proxyMode: pickUnion(
      raw.proxyMode,
      ['system', 'direct', 'custom'] as const,
      defaults.proxyMode
    ),
    customProxyUrl
  }
}

export function mergeSettings(raw: unknown): AppSettings {
  const defaults = createDefaultSettings()
  if (!isRecord(raw)) return defaults
  const isolation = isRecord(raw.isolation) ? raw.isolation : {}
  const memory = isRecord(raw.memory) ? raw.memory : {}
  const mcp = isRecord(raw.mcp) ? raw.mcp : {}
  const orchestrator = isRecord(raw.orchestrator) ? raw.orchestrator : {}

  const alreadyMigrated = raw.themeDefaultMigratedV2 === true
  const ipSharingMigrated = raw.unlimitedIpSharingMigratedV1 === true
  const rawTheme = pickUnion(raw.theme, ['light', 'dark', 'system'] as const, defaults.theme)
  // One-time migration from legacy v1 default ('dark') to Muse light theme ('light').
  const resolvedTheme = !alreadyMigrated && rawTheme === 'dark' ? 'light' : rawTheme

  return {
    theme: resolvedTheme,
    themeDefaultMigratedV2: true,
    unlimitedIpSharingMigratedV1: true,
    locale: pickUnion(raw.locale, ['en-US', 'zh-CN'] as const, defaults.locale),
    isolation: mergeIsolationSettings(isolation, defaults.isolation, ipSharingMigrated),
    memory: mergeMemorySettings(memory, defaults.memory),
    mcp: mergeMcpSettings(mcp, defaults.mcp),
    orchestrator: mergeOrchestratorSettings(orchestrator, defaults.orchestrator)
  }
}
