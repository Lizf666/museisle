/**
 * Fingerprint script assemblers (document init script and Worker/ServiceWorker prelude).
 *
 * Responsibility: assemble deterministic, Proxy-free JS init/worker scripts from frozen FingerprintProfiles
 * Features: per-account device fingerprint isolation
 * Depends on: deviceProfiles, fingerprintWorkerScript, fingerprintNavigatorScript, fingerprintCanvasAudioScript, fingerprintDeviceScript
 */

import {
  clampRealChromeDeviceMemory,
  inferDeviceOsFromFingerprint,
  resolveEffectiveScreenMetrics,
  resolveEffectiveWebglProfile,
  resolveEffectiveWebgpuInfo
} from '@shared/deviceProfiles'
import type { FingerprintProfile } from '@shared/types'
import { FINGERPRINT_CANVAS_AUDIO_SCRIPT } from './fingerprintCanvasAudioScript'
import { FINGERPRINT_DEVICE_GPU_SPEECH_SCRIPT } from './fingerprintDeviceScript'
import { FINGERPRINT_NAVIGATOR_SCREEN_SCRIPT } from './fingerprintNavigatorScript'
import { buildWorkerPreludeScript } from './fingerprintWorkerScript'

export function mapPlatformToNavigatorPlatform(platform: string): string {
  const lower = platform.toLowerCase()
  if (lower.includes('win')) return 'Win32'
  if (lower.includes('mac') || lower.includes('darwin')) return 'MacIntel'
  if (lower.includes('linux')) return 'Linux x86_64'
  return 'Win32'
}

export function buildLanguagesList(locale: string, acceptLanguage: string): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  const push = (tag: string): void => {
    const trimmed = tag.trim()
    if (!trimmed) return
    const key = trimmed.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    result.push(trimmed)
  }

  push(locale)
  for (const part of acceptLanguage.split(',')) {
    const tag = part.split(';')[0]?.trim()
    if (tag) push(tag)
  }
  const baseLang = locale.split('-')[0]
  if (baseLang) push(baseLang)
  return result.length > 0 ? result : ['en-US', 'en']
}

/**
 * Build a self-contained Worker/ServiceWorker/SharedWorker fingerprint prelude evaluated
 * via CDP `Runtime.evaluate` on paused worker targets (without calling `Runtime.enable`
 * and without hijacking `window.Worker` or `URL.createObjectURL`).
 */
export function buildWorkerFingerprintPrelude(profile: FingerprintProfile): string {
  const webgl = resolveEffectiveWebglProfile(profile)
  const webgpu = resolveEffectiveWebgpuInfo(profile)
  const languages = buildLanguagesList(profile.locale, profile.acceptLanguage)
  const deviceMemory = clampRealChromeDeviceMemory(profile.deviceMemory)
  return buildWorkerPreludeScript({
    seed: profile.noiseSeed >>> 0,
    platform: mapPlatformToNavigatorPlatform(profile.userAgentMetadata.platform),
    hardwareConcurrency: profile.hardwareConcurrency,
    deviceMemory,
    locale: profile.locale,
    languages,
    webgl,
    webgpu
  })
}

/**
 * Build a minimal, deterministic, Proxy-free init script for
 * `Page.addScriptToEvaluateOnNewDocument`.
 *
 * Strictly avoids noisy JS Proxy traps, never hijacks `window.Worker` / `URL.createObjectURL`,
 * and NEVER touches `__museIsleTeamBridge`.
 */
export function buildFingerprintInitScript(profile: FingerprintProfile): string {
  const os = inferDeviceOsFromFingerprint(profile)
  const screen = resolveEffectiveScreenMetrics(profile)
  const webgl = resolveEffectiveWebglProfile(profile)
  const webgpu = resolveEffectiveWebgpuInfo(profile)
  const languages = buildLanguagesList(profile.locale, profile.acceptLanguage)
  const deviceMemory = clampRealChromeDeviceMemory(profile.deviceMemory)
  const config = {
    seed: profile.noiseSeed >>> 0,
    os,
    hardwareConcurrency: profile.hardwareConcurrency,
    deviceMemory,
    locale: profile.locale,
    languages,
    screen,
    webgl,
    webgpu
  }

  return (
    `(() => {\n  const cfg = ${JSON.stringify(config)};` +
    FINGERPRINT_NAVIGATOR_SCREEN_SCRIPT +
    FINGERPRINT_CANVAS_AUDIO_SCRIPT +
    FINGERPRINT_DEVICE_GPU_SPEECH_SCRIPT
  )
}
