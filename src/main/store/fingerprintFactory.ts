/**
 * Deterministic browser fingerprint generation and geo-alignment helpers.
 *
 * Responsibility: build deterministic device fingerprints from `profileSeed`, align geo fields to exit countries, and count active device presets
 * Features: per-account device fingerprint isolation, geo-aligned timezone/locale matching
 * Depends on: node:crypto, deviceProfiles, geoProfiles
 */

import { createHash, randomUUID } from 'node:crypto'
import {
  CHROME_DESKTOP_VERSIONS,
  buildChromeUserAgentBrands,
  inferDeviceOsFromFingerprint,
  pickDevicePreset,
  resolveTargetDeviceOs,
  type DevicePreset
} from '@shared/deviceProfiles'
import {
  DEFAULT_GEO_COUNTRY,
  FALLBACK_GEO_PROFILE,
  inferRegionCodeFromTimezone,
  lookupGeoProfileForCountry,
  normalizeCountryCode
} from '@shared/geoProfiles'
import type {
  DeviceOsPreference,
  FingerprintGeoMode,
  FingerprintGeoPatch,
  FingerprintProfile,
  MuseAccount
} from '@shared/types'

export interface CreateFingerprintOptions {
  deviceOs?: DeviceOsPreference
  hostPlatform?: string
  usedPresetCounts?: ReadonlyMap<string, number>
}

function buildAcceptLanguageForLocale(locale: string): string {
  return locale === 'en-US' ? 'en-US,en;q=0.9' : `${locale},en-US;q=0.8,en;q=0.7`
}

function resolveGeoRegionCode<T extends string | undefined>(
  explicitRegion: string | undefined,
  presetRegion: string | undefined,
  timezone: string,
  fallback: T
): string | T {
  return (
    normalizeCountryCode(explicitRegion) ??
    presetRegion ??
    inferRegionCodeFromTimezone(timezone) ??
    fallback
  )
}

function resolveInitialGeoFields(ov: Partial<FingerprintProfile>): {
  geoMode: FingerprintGeoMode
  regionCode: string
  timezone: string
  locale: string
  acceptLanguage: string
} {
  const geoMode: FingerprintGeoMode = ov.geoMode ?? 'auto_proxy'
  const regionPreset = ov.regionCode ? lookupGeoProfileForCountry(ov.regionCode) : undefined
  const locale = ov.locale ?? regionPreset?.locale ?? FALLBACK_GEO_PROFILE.locale
  const timezone = ov.timezone ?? regionPreset?.timezone ?? FALLBACK_GEO_PROFILE.timezone
  const acceptLanguage =
    ov.acceptLanguage ?? regionPreset?.acceptLanguage ?? buildAcceptLanguageForLocale(locale)
  const regionCode = resolveGeoRegionCode(
    ov.regionCode,
    regionPreset?.regionCode,
    timezone,
    DEFAULT_GEO_COUNTRY
  )
  return { geoMode, regionCode, timezone, locale, acceptLanguage }
}

function buildDefaultUserAgentMetadata(
  preset: DevicePreset,
  version: string
): FingerprintProfile['userAgentMetadata'] {
  const { brands, fullVersionList } = buildChromeUserAgentBrands(version)
  return {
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
}

function buildDeviceHardwareFields(
  ov: Partial<FingerprintProfile>,
  preset: DevicePreset,
  noiseSeed: number
): Pick<
  FingerprintProfile,
  | 'devicePresetId'
  | 'deviceLabel'
  | 'deviceOs'
  | 'hardwareConcurrency'
  | 'deviceMemory'
  | 'screen'
  | 'webgl'
  | 'noiseSeed'
  | 'createdAt'
> {
  return {
    devicePresetId: ov.devicePresetId ?? preset.id,
    deviceLabel: ov.deviceLabel ?? preset.label,
    deviceOs: ov.deviceOs ?? preset.os,
    hardwareConcurrency: ov.hardwareConcurrency ?? preset.hardwareConcurrency,
    deviceMemory: ov.deviceMemory ?? preset.deviceMemory,
    screen: ov.screen ?? { ...preset.screen },
    webgl: ov.webgl ?? { ...preset.webgl },
    noiseSeed: ov.noiseSeed ?? noiseSeed,
    createdAt: ov.createdAt ?? Date.now()
  }
}

export function createDeterministicFingerprint(
  seedInput?: string,
  overrides?: Partial<FingerprintProfile>,
  options?: CreateFingerprintOptions
): FingerprintProfile {
  const ov = overrides ?? {}
  const opts = options ?? {}
  const profileSeed = ov.profileSeed ?? seedInput ?? randomUUID()
  const digest = createHash('sha256').update(profileSeed).digest()
  const hostPlatform = opts.hostPlatform ?? process.platform
  const targetOs = resolveTargetDeviceOs(opts.deviceOs ?? ov.deviceOs ?? 'auto', hostPlatform)
  const preset = pickDevicePreset(profileSeed, targetOs, opts.usedPresetCounts)
  const version = CHROME_DESKTOP_VERSIONS[digest[0]! % CHROME_DESKTOP_VERSIONS.length]!
  const noiseSeed = digest.readUInt32BE(4)

  const userAgent =
    ov.userAgent ??
    `Mozilla/5.0 (${preset.uaPlatformToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version} Safari/537.36`

  return {
    profileSeed,
    userAgent,
    userAgentMetadata: ov.userAgentMetadata ?? buildDefaultUserAgentMetadata(preset, version),
    ...resolveInitialGeoFields(ov),
    ...buildDeviceHardwareFields(ov, preset, noiseSeed)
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

function resolvePatchedGeoFields(
  prev: FingerprintProfile,
  patch: FingerprintGeoPatch,
  geoMode: FingerprintGeoMode
): FingerprintProfile {
  const preset = patch.regionCode ? lookupGeoProfileForCountry(patch.regionCode) : undefined
  const timezone = patch.timezone ?? preset?.timezone ?? prev.timezone
  const locale = patch.locale ?? preset?.locale ?? prev.locale
  const fallbackAcceptLanguage = patch.locale
    ? buildAcceptLanguageForLocale(locale)
    : prev.acceptLanguage
  const acceptLanguage = patch.acceptLanguage ?? preset?.acceptLanguage ?? fallbackAcceptLanguage
  const regionCode = resolveGeoRegionCode(
    patch.regionCode,
    preset?.regionCode,
    timezone,
    prev.regionCode
  )

  return {
    ...prev,
    geoMode,
    regionCode,
    timezone,
    locale,
    acceptLanguage
  }
}

export function applyFingerprintGeoPatch(
  prev: FingerprintProfile,
  patch: FingerprintGeoPatch | undefined,
  fallbackCountry?: string
): FingerprintProfile {
  if (!patch) return prev
  const nextMode: FingerprintGeoMode = patch.geoMode ?? prev.geoMode ?? 'auto_proxy'
  if (nextMode === 'locked') {
    return resolvePatchedGeoFields(prev, patch, 'locked')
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
  return resolvePatchedGeoFields(prev, patch, 'auto_proxy')
}

export function resolveEffectivePresetId(fp: FingerprintProfile): string {
  return (
    fp.devicePresetId ||
    pickDevicePreset(fp.profileSeed || fp.userAgent, inferDeviceOsFromFingerprint(fp)).id
  )
}

export function collectUsedPresetCounts(
  accounts: readonly MuseAccount[],
  excludeAccountId?: string
): Map<string, number> {
  const usedPresetCounts = new Map<string, number>()
  for (const existing of accounts) {
    if (excludeAccountId && existing.id === excludeAccountId) continue
    const fp = existing.fingerprint
    if (!fp) continue
    const pid = resolveEffectivePresetId(fp)
    usedPresetCounts.set(pid, (usedPresetCounts.get(pid) ?? 0) + 1)
  }
  return usedPresetCounts
}
