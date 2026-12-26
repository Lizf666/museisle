/**
 * Per-account frozen fingerprint application via Chrome DevTools Protocol (CDP).
 *
 * Security & Isolation Design:
 * - Applies Timezone, Locale, and User-Agent (+ full Client Hints metadata) at the CDP level
 *   so values are consistent across HTTP requests, JS `Intl`, `Date`, and `navigator.userAgentData`.
 * - Injects a minimal, deterministic micro-perturbation script via
 *   `Page.addScriptToEvaluateOnNewDocument` seeded strictly by `profile.noiseSeed`.
 * - Completely distinct from `MuseBridge`: never references or injects `__museIsleTeamBridge`,
 *   making it safe for BOTH `team` and `standalone` isolated views.
 *
 * Responsibility: assemble fingerprint init/worker scripts and apply CDP emulation overrides cleanly
 * Features: per-account device fingerprint isolation
 * Depends on: deviceProfiles, fingerprintWorkerScript, fingerprintNavigatorScript, fingerprintCanvasAudioScript, fingerprintDeviceScript
 */

import { resolveEffectiveScreenMetrics } from '@shared/deviceProfiles'
import type { FingerprintProfile } from '@shared/types'
import {
  buildFingerprintInitScript,
  buildLanguagesList,
  buildWorkerFingerprintPrelude,
  mapPlatformToNavigatorPlatform
} from './fingerprintScripts'

export { buildFingerprintInitScript, buildLanguagesList, buildWorkerFingerprintPrelude }

export type CdpMessageListener = (
  event: unknown,
  method: string,
  params: Record<string, unknown>,
  sessionId: string
) => void

export type CdpDetachListener = (event: unknown, reason: string) => void

export interface CdpDebuggerLike {
  isAttached(): boolean
  attach(protocolVersion?: string): void
  detach(): void
  sendCommand(
    method: string,
    commandParams?: Record<string, unknown>,
    sessionId?: string
  ): Promise<unknown>
  on?(event: 'message', listener: CdpMessageListener): unknown
  on?(event: 'detach', listener: CdpDetachListener): unknown
  off?(event: 'message', listener: CdpMessageListener): unknown
  off?(event: 'detach', listener: CdpDetachListener): unknown
}

export interface DebuggerHost {
  debugger: CdpDebuggerLike
  isDestroyed?: () => boolean
}

export interface FingerprintApplyResult {
  applied: boolean
  scriptIdentifier?: string
  error?: string
}

const DEFAULT_CDP_COMMAND_TIMEOUT_MS = 5_000
const CHILD_TARGET_MAX_TIMEOUT_MS = 2_000
const WORKER_TARGET_TYPES = new Set(['worker', 'shared_worker', 'service_worker'])
const WORKER_OR_FRAME_TARGET_TYPES = new Set([
  'worker',
  'shared_worker',
  'service_worker',
  'iframe'
])

interface AutoAttachState {
  profile: FingerprintProfile
  source: string
  workerSource: string
  scriptIdentifier?: string
  timeoutMs: number
  listener: CdpMessageListener
  detachListener: CdpDetachListener
}

interface AttachedChildTargetParams {
  dbg: CdpDebuggerLike
  childSessionId: string
  profile: FingerprintProfile
  initScriptSource: string
  workerPreludeSource: string
  targetType: string
  waitingForDebugger: boolean
  timeoutMs: number
}

const autoAttachRegistry = new WeakMap<CdpDebuggerLike, AutoAttachState>()
const scriptIdentifierRegistry = new WeakMap<CdpDebuggerLike, string>()

function cleanupDebuggerRegistry(dbg: CdpDebuggerLike): void {
  const existing = autoAttachRegistry.get(dbg)
  if (existing) {
    try {
      dbg.off?.('message', existing.listener)
    } catch {
      // Ignore listener removal errors during teardown.
    }
    try {
      dbg.off?.('detach', existing.detachListener)
    } catch {
      // Ignore listener removal errors during teardown.
    }
    autoAttachRegistry.delete(dbg)
  }
  scriptIdentifierRegistry.delete(dbg)
}

function buildUserAgentOverrideParams(profile: FingerprintProfile): Record<string, unknown> {
  return {
    userAgent: profile.userAgent,
    acceptLanguage: profile.acceptLanguage,
    platform: mapPlatformToNavigatorPlatform(profile.userAgentMetadata.platform),
    userAgentMetadata: {
      brands: profile.userAgentMetadata.brands,
      fullVersionList: profile.userAgentMetadata.fullVersionList,
      fullVersion: profile.userAgentMetadata.fullVersion,
      platform: profile.userAgentMetadata.platform,
      platformVersion: profile.userAgentMetadata.platformVersion,
      architecture: profile.userAgentMetadata.architecture,
      model: profile.userAgentMetadata.model,
      mobile: profile.userAgentMetadata.mobile,
      bitness: profile.userAgentMetadata.bitness ?? '64',
      wow64: profile.userAgentMetadata.wow64 ?? false
    }
  }
}

function buildDeviceMetricsOverrideParams(profile: FingerprintProfile): Record<string, unknown> {
  const screen = resolveEffectiveScreenMetrics(profile)
  return {
    // width=0, height=0 disables viewport override so the WebContentsView keeps resizing naturally
    // while Chromium's CSS media queries (device-width/device-height/resolution) and DPR match the profile.
    width: 0,
    height: 0,
    deviceScaleFactor: screen.devicePixelRatio,
    mobile: false,
    screenWidth: screen.width,
    screenHeight: screen.height,
    positionX: screen.availLeft,
    positionY: screen.availTop
  }
}

async function sendCdpCommandWithTimeout(
  dbg: CdpDebuggerLike,
  method: string,
  commandParams?: Record<string, unknown>,
  timeoutMs = DEFAULT_CDP_COMMAND_TIMEOUT_MS,
  sessionId?: string
): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const callPromise =
      sessionId !== undefined
        ? dbg.sendCommand(method, commandParams ?? {}, sessionId)
        : commandParams !== undefined
          ? dbg.sendCommand(method, commandParams)
          : dbg.sendCommand(method)
    return await Promise.race([
      callPromise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`CDP command timed out after ${timeoutMs}ms: ${method}`))
        }, timeoutMs)
      })
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function handleAttachedChildTarget(params: AttachedChildTargetParams): Promise<void> {
  const {
    dbg,
    childSessionId,
    profile,
    initScriptSource,
    workerPreludeSource,
    targetType,
    waitingForDebugger,
    timeoutMs
  } = params
  const childTimeoutMs = Math.min(timeoutMs, CHILD_TARGET_MAX_TIMEOUT_MS)
  try {
    if (WORKER_OR_FRAME_TARGET_TYPES.has(targetType)) {
      const uaOverrideParams = buildUserAgentOverrideParams(profile)
      const tasks: Promise<unknown>[] = [
        sendCdpCommandWithTimeout(
          dbg,
          'Emulation.setTimezoneOverride',
          { timezoneId: profile.timezone },
          childTimeoutMs,
          childSessionId
        ),
        sendCdpCommandWithTimeout(
          dbg,
          'Emulation.setLocaleOverride',
          { locale: profile.locale },
          childTimeoutMs,
          childSessionId
        ),
        sendCdpCommandWithTimeout(
          dbg,
          'Network.setUserAgentOverride',
          uaOverrideParams,
          childTimeoutMs,
          childSessionId
        ),
        sendCdpCommandWithTimeout(
          dbg,
          'Emulation.setUserAgentOverride',
          uaOverrideParams,
          childTimeoutMs,
          childSessionId
        )
      ]
      if (WORKER_TARGET_TYPES.has(targetType)) {
        // Inject worker hardware/platform/WebGL/WebGPU/OffscreenCanvas overrides natively via CDP BEFORE
        // the worker script executes, without calling Runtime.enable or hijacking window.Worker.
        tasks.push(
          sendCdpCommandWithTimeout(
            dbg,
            'Runtime.evaluate',
            { expression: workerPreludeSource, silent: true },
            childTimeoutMs,
            childSessionId
          )
        )
      }
      if (targetType === 'iframe') {
        tasks.push(
          sendCdpCommandWithTimeout(
            dbg,
            'Page.addScriptToEvaluateOnNewDocument',
            { source: initScriptSource },
            childTimeoutMs,
            childSessionId
          ),
          sendCdpCommandWithTimeout(
            dbg,
            'Target.setAutoAttach',
            { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
            childTimeoutMs,
            childSessionId
          )
        )
      }
      await Promise.allSettled(tasks)
    }
  } finally {
    // Always resume paused child targets; NEVER call Runtime.enable (preserves anti-CDP stealth).
    if (waitingForDebugger) {
      await sendCdpCommandWithTimeout(
        dbg,
        'Runtime.runIfWaitingForDebugger',
        {},
        childTimeoutMs,
        childSessionId
      ).catch(() => undefined)
    }
  }
}

function registerAutoAttachListener(params: {
  dbg: CdpDebuggerLike
  profile: FingerprintProfile
  source: string
  workerSource: string
  timeoutMs: number
}): AutoAttachState | undefined {
  const { dbg, profile, source, workerSource, timeoutMs } = params
  if (typeof dbg.on !== 'function') return undefined

  const existing = autoAttachRegistry.get(dbg)
  if (existing) {
    existing.profile = profile
    existing.source = source
    existing.workerSource = workerSource
    existing.timeoutMs = timeoutMs
    return existing
  }

  const state: AutoAttachState = {
    profile,
    source,
    workerSource,
    timeoutMs,
    listener: (_event, method, msgParams) => {
      if (method !== 'Target.attachedToTarget') return
      const childSessionId = typeof msgParams?.sessionId === 'string' ? msgParams.sessionId : ''
      if (!childSessionId) return
      const targetInfo = (msgParams?.targetInfo ?? {}) as { type?: string }
      void handleAttachedChildTarget({
        dbg,
        childSessionId,
        profile: state.profile,
        initScriptSource: state.source,
        workerPreludeSource: state.workerSource,
        targetType: typeof targetInfo.type === 'string' ? targetInfo.type : '',
        waitingForDebugger: Boolean(msgParams?.waitingForDebugger),
        timeoutMs: state.timeoutMs
      })
    },
    detachListener: () => {
      cleanupDebuggerRegistry(dbg)
    }
  }
  autoAttachRegistry.set(dbg, state)
  dbg.on('message', state.listener)
  dbg.on('detach', state.detachListener)
  return state
}

async function pipelinePrimaryCdpOverrides(params: {
  dbg: CdpDebuggerLike
  profile: FingerprintProfile
  source: string
  prevScriptId?: string
  timeoutMs: number
}): Promise<{ identifier?: string } | undefined> {
  const { dbg, profile, source, prevScriptId, timeoutMs } = params
  // Pipeline all CDP commands in strict FIFO order within a single IPC turn so newly created
  // OAuth popups receive timezone, locale, screen/DPR, UA, and init script before navigation completes.
  const pageEnableTask = sendCdpCommandWithTimeout(dbg, 'Page.enable', undefined, timeoutMs).catch(
    () => undefined
  )
  const tzTask = sendCdpCommandWithTimeout(
    dbg,
    'Emulation.setTimezoneOverride',
    { timezoneId: profile.timezone },
    timeoutMs
  )
  const localeTask = sendCdpCommandWithTimeout(
    dbg,
    'Emulation.setLocaleOverride',
    { locale: profile.locale },
    timeoutMs
  ).catch(() => {
    // Older Chromium builds may ignore duplicate locale overrides on the same target.
  })
  const metricsTask = sendCdpCommandWithTimeout(
    dbg,
    'Emulation.setDeviceMetricsOverride',
    buildDeviceMetricsOverrideParams(profile),
    timeoutMs
  ).catch(() => undefined)
  const uaTask = sendCdpCommandWithTimeout(
    dbg,
    'Network.setUserAgentOverride',
    buildUserAgentOverrideParams(profile),
    timeoutMs
  )
  const removePrevTask = prevScriptId
    ? (() => {
        scriptIdentifierRegistry.delete(dbg)
        return sendCdpCommandWithTimeout(
          dbg,
          'Page.removeScriptToEvaluateOnNewDocument',
          { identifier: prevScriptId },
          timeoutMs
        ).catch(() => undefined)
      })()
    : Promise.resolve()
  const addScriptTask = sendCdpCommandWithTimeout(
    dbg,
    'Page.addScriptToEvaluateOnNewDocument',
    { source },
    timeoutMs
  )
  const autoAttachTask =
    typeof dbg.on === 'function'
      ? sendCdpCommandWithTimeout(
          dbg,
          'Target.setAutoAttach',
          { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
          timeoutMs
        ).catch(() => undefined)
      : Promise.resolve()

  const [, , , , , , addResRaw] = await Promise.all([
    pageEnableTask,
    tzTask,
    localeTask,
    metricsTask,
    uaTask,
    removePrevTask,
    addScriptTask,
    autoAttachTask
  ])
  return addResRaw as { identifier?: string } | undefined
}

/**
 * Attach CDP debugger (if needed) and apply the account's frozen `FingerprintProfile`.
 */
export async function applyFingerprintViaCdp(
  host: DebuggerHost,
  profile: FingerprintProfile,
  options?: { commandTimeoutMs?: number }
): Promise<FingerprintApplyResult> {
  if (host.isDestroyed?.()) {
    return { applied: false, error: 'WebContents already destroyed' }
  }

  const dbg = host.debugger
  const timeoutMs = options?.commandTimeoutMs ?? DEFAULT_CDP_COMMAND_TIMEOUT_MS
  try {
    if (!dbg.isAttached()) {
      cleanupDebuggerRegistry(dbg)
      dbg.attach('1.3')
    }

    const source = buildFingerprintInitScript(profile)
    const workerSource = buildWorkerFingerprintPrelude(profile)
    const prevScriptId = scriptIdentifierRegistry.get(dbg)
    const autoAttachState = registerAutoAttachListener({
      dbg,
      profile,
      source,
      workerSource,
      timeoutMs
    })

    const addRes = await pipelinePrimaryCdpOverrides({
      dbg,
      profile,
      source,
      prevScriptId,
      timeoutMs
    })

    if (addRes?.identifier) {
      scriptIdentifierRegistry.set(dbg, addRes.identifier)
      if (autoAttachState) autoAttachState.scriptIdentifier = addRes.identifier
    }

    return { applied: true, scriptIdentifier: addRes?.identifier }
  } catch (err) {
    return { applied: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export function detachFingerprintDebugger(host: DebuggerHost): void {
  try {
    cleanupDebuggerRegistry(host.debugger)
    if (!host.isDestroyed?.() && host.debugger.isAttached()) {
      host.debugger.detach()
    }
  } catch {
    // Ignore detach errors during teardown.
  }
}
