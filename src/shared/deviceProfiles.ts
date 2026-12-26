/**
 * Coherent, realistic macOS & Windows device profile library for per-account fingerprint isolation.
 *
 * Design principles:
 * - Aligns Chrome major version with Electron 45's real Chromium 156 engine (`156.0.8078.x`)
 *   so TLS JA3/JA4, HTTP/2 SETTINGS, and Web API surface match the claimed User-Agent & Client Hints.
 * - Guarantees internal consistency across UA, Client Hints (`platform`, `platformVersion`,
 *   `architecture`, `bitness`), `hardwareConcurrency`, `deviceMemory` (Chrome cap <= 8 GB),
 *   `screen` geometry (including OS menu bar / taskbar `availHeight`), and WebGL vendor/renderer.
 * - Pure TypeScript (safe for both main process and renderer preview UI).
 */

import type {
  DeviceOsFamily,
  DeviceOsPreference,
  FingerprintProfile,
  FingerprintWebglProfile
} from './types'

export interface DevicePreset {
  id: string
  os: DeviceOsFamily
  label: string
  /** Sec-CH-UA-Platform value (`'macOS'` | `'Windows'`). */
  chPlatform: 'macOS' | 'Windows'
  /** Sec-CH-UA-Platform-Version value (e.g. `'15.3.1'` for macOS, `'15.0.0'` for Windows 11). */
  platformVersion: string
  /** Sec-CH-UA-Arch value (`'arm'` | `'x86'`). */
  architecture: 'arm' | 'x86'
  bitness: '64'
  /** User-Agent platform segment inside `Mozilla/5.0 (<token>) ...`. */
  uaPlatformToken: string
  hardwareConcurrency: 4 | 6 | 8 | 10 | 12 | 14 | 16
  deviceMemory: 4 | 8
  screen: {
    width: number
    height: number
    colorDepth: 24
    devicePixelRatio: 1 | 1.25 | 1.5 | 2
    availWidth: number
    availHeight: number
    availTop: number
    availLeft: number
  }
  webgl: FingerprintWebglProfile
}

/**
 * Chrome 156 desktop stable builds matching Electron 45's Chromium 156 engine (`156.0.8078.x`).
 */
export const CHROME_DESKTOP_VERSIONS = [
  '156.0.8078.45',
  '156.0.8078.79',
  '156.0.8078.108',
  '156.0.8078.132',
  '156.0.8078.159',
  '156.0.8078.176',
  '156.0.8078.194',
  '156.0.8078.211'
] as const

export const DEFAULT_CHROME_VERSION = '156.0.8078.159'
export const DEFAULT_CHROME_MAJOR = '156'
/** Chromium 156 native GREASE brand tuple (`156 % 3 === 0` -> `"Not:A-Brand";v="8"`). */
export const DEFAULT_CHROME_GREASE_BRAND = 'Not:A-Brand'
export const DEFAULT_CHROME_GREASE_VERSION = '8'
export const DEFAULT_CHROME_GREASE_FULL_VERSION = '8.0.0.0'

/**
 * Build Chrome 156 `brands` and `fullVersionList` matching real Chromium 156 GREASE order & version.
 */
export function buildChromeUserAgentBrands(fullVersion: string = DEFAULT_CHROME_VERSION): {
  brands: Array<{ brand: string; version: string }>
  fullVersionList: Array<{ brand: string; version: string }>
} {
  const major = fullVersion.split('.')[0] || DEFAULT_CHROME_MAJOR
  return {
    brands: [
      { brand: DEFAULT_CHROME_GREASE_BRAND, version: DEFAULT_CHROME_GREASE_VERSION },
      { brand: 'Chromium', version: major },
      { brand: 'Google Chrome', version: major }
    ],
    fullVersionList: [
      { brand: DEFAULT_CHROME_GREASE_BRAND, version: DEFAULT_CHROME_GREASE_FULL_VERSION },
      { brand: 'Chromium', version: fullVersion },
      { brand: 'Google Chrome', version: fullVersion }
    ]
  }
}

function hashSeedUint32(seed: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

/**
 * Deterministically pick a Chrome 156 stable build string for a given profile seed.
 */
export function pickChromeVersionForSeed(seed: string): string {
  const idx = hashSeedUint32(seed || 'museisle') % CHROME_DESKTOP_VERSIONS.length
  return CHROME_DESKTOP_VERSIONS[idx] ?? DEFAULT_CHROME_VERSION
}

function brandListEquals(
  a: ReadonlyArray<{ brand: string; version: string }> | undefined,
  b: ReadonlyArray<{ brand: string; version: string }>
): boolean {
  if (!a || a.length !== b.length) return false
  for (let i = 0; i < b.length; i += 1) {
    if (a[i]?.brand !== b[i]?.brand || a[i]?.version !== b[i]?.version) {
      return false
    }
  }
  return true
}

/**
 * Gently upgrade stale persisted Chrome versions (e.g. Electron 35's Chrome 134/135) and stale
 * GREASE brand tuples to match the current Chromium 156 engine — mirroring a natural Chrome
 * auto-update on the exact same machine while preserving OS, preset, GPU, screen, geo, noiseSeed,
 * and cookies untouched.
 */
export function syncFingerprintChromeVersion(fp: FingerprintProfile): {
  fingerprint: FingerprintProfile
  changed: boolean
} {
  const uaMatch = /\bChrome\/(\d+)\.(\d+)\.(\d+)\.(\d+)\b/.exec(fp.userAgent)
  if (!uaMatch) {
    return { fingerprint: fp, changed: false }
  }

  const currentMajor = uaMatch[1]!
  const currentFullVersion = `${uaMatch[1]}.${uaMatch[2]}.${uaMatch[3]}.${uaMatch[4]}`
  const targetFullVersion =
    currentMajor === DEFAULT_CHROME_MAJOR
      ? currentFullVersion
      : pickChromeVersionForSeed(fp.profileSeed || fp.userAgent)

  const nextUserAgent =
    currentFullVersion === targetFullVersion
      ? fp.userAgent
      : fp.userAgent.replace(/\bChrome\/\d+\.\d+\.\d+\.\d+\b/, `Chrome/${targetFullVersion}`)

  const { brands, fullVersionList } = buildChromeUserAgentBrands(targetFullVersion)
  const meta = fp.userAgentMetadata

  const changed =
    nextUserAgent !== fp.userAgent ||
    meta.fullVersion !== targetFullVersion ||
    !brandListEquals(meta.brands, brands) ||
    !brandListEquals(meta.fullVersionList, fullVersionList)

  if (!changed) {
    return { fingerprint: fp, changed: false }
  }

  return {
    fingerprint: {
      ...fp,
      userAgent: nextUserAgent,
      userAgentMetadata: {
        ...meta,
        brands,
        fullVersionList,
        fullVersion: targetFullVersion
      }
    },
    changed: true
  }
}

function makeMacPreset(input: {
  id: string
  label: string
  platformVersion: string
  hardwareConcurrency: 8 | 10 | 12 | 14 | 16
  width: number
  height: number
  availTop: number
  dockHeight: number
  chip: string
}): DevicePreset {
  return {
    id: input.id,
    os: 'macos',
    label: input.label,
    chPlatform: 'macOS',
    platformVersion: input.platformVersion,
    architecture: 'arm',
    bitness: '64',
    // Real Chrome on Apple Silicon macOS always uses the frozen `Intel Mac OS X 10_15_7` UA token
    // while reporting `Sec-CH-UA-Arch: "arm"` and real macOS version in Client Hints.
    uaPlatformToken: 'Macintosh; Intel Mac OS X 10_15_7',
    hardwareConcurrency: input.hardwareConcurrency,
    deviceMemory: 8,
    screen: {
      width: input.width,
      height: input.height,
      colorDepth: 24,
      devicePixelRatio: 2,
      availWidth: input.width,
      availHeight: input.height - input.availTop - input.dockHeight,
      availTop: input.availTop,
      availLeft: 0
    },
    webgl: {
      vendor: 'Google Inc. (Apple)',
      renderer: `ANGLE (Apple, ANGLE Metal Renderer: ${input.chip}, Unspecified Version)`
    }
  }
}

function makeWinPreset(input: {
  id: string
  label: string
  platformVersion: '10.0.0' | '15.0.0' | '19.0.0'
  hardwareConcurrency: 4 | 6 | 8 | 12 | 16
  deviceMemory: 4 | 8
  width: number
  height: number
  devicePixelRatio: 1 | 1.25 | 1.5
  taskbarHeight: number
  vendor: string
  renderer: string
}): DevicePreset {
  return {
    id: input.id,
    os: 'windows',
    label: input.label,
    chPlatform: 'Windows',
    platformVersion: input.platformVersion,
    architecture: 'x86',
    bitness: '64',
    uaPlatformToken: 'Windows NT 10.0; Win64; x64',
    hardwareConcurrency: input.hardwareConcurrency,
    deviceMemory: input.deviceMemory,
    screen: {
      width: input.width,
      height: input.height,
      colorDepth: 24,
      devicePixelRatio: input.devicePixelRatio,
      availWidth: input.width,
      availHeight: input.height - input.taskbarHeight,
      availTop: 0,
      availLeft: 0
    },
    webgl: {
      vendor: input.vendor,
      renderer: input.renderer
    }
  }
}

/** 20 internally consistent Apple Silicon macOS device presets (Retina 2x, real Metal WebGL). */
export const MACOS_DEVICE_PRESETS: readonly DevicePreset[] = [
  makeMacPreset({
    id: 'mac-mba13-m1',
    label: 'MacBook Air 13" (M1)',
    platformVersion: '14.7.2',
    hardwareConcurrency: 8,
    width: 1440,
    height: 900,
    availTop: 25,
    dockHeight: 53,
    chip: 'Apple M1'
  }),
  makeMacPreset({
    id: 'mac-mba13-m2',
    label: 'MacBook Air 13" (M2)',
    platformVersion: '15.1.1',
    hardwareConcurrency: 8,
    width: 1470,
    height: 956,
    availTop: 31,
    dockHeight: 53,
    chip: 'Apple M2'
  }),
  makeMacPreset({
    id: 'mac-mba15-m2',
    label: 'MacBook Air 15" (M2)',
    platformVersion: '14.6.1',
    hardwareConcurrency: 8,
    width: 1710,
    height: 1112,
    availTop: 31,
    dockHeight: 55,
    chip: 'Apple M2'
  }),
  makeMacPreset({
    id: 'mac-mba13-m3',
    label: 'MacBook Air 13" (M3)',
    platformVersion: '15.2.0',
    hardwareConcurrency: 8,
    width: 1470,
    height: 956,
    availTop: 31,
    dockHeight: 56,
    chip: 'Apple M3'
  }),
  makeMacPreset({
    id: 'mac-mba15-m3',
    label: 'MacBook Air 15" (M3)',
    platformVersion: '15.3.1',
    hardwareConcurrency: 8,
    width: 1710,
    height: 1112,
    availTop: 31,
    dockHeight: 58,
    chip: 'Apple M3'
  }),
  makeMacPreset({
    id: 'mac-mba13-m4',
    label: 'MacBook Air 13" (M4)',
    platformVersion: '15.3.2',
    hardwareConcurrency: 10,
    width: 1470,
    height: 956,
    availTop: 31,
    dockHeight: 54,
    chip: 'Apple M4'
  }),
  makeMacPreset({
    id: 'mac-mba15-m4',
    label: 'MacBook Air 15" (M4)',
    platformVersion: '15.4.0',
    hardwareConcurrency: 10,
    width: 1710,
    height: 1112,
    availTop: 31,
    dockHeight: 54,
    chip: 'Apple M4'
  }),
  makeMacPreset({
    id: 'mac-mbp14-m1p',
    label: 'MacBook Pro 14" (M1 Pro)',
    platformVersion: '14.7.1',
    hardwareConcurrency: 8,
    width: 1512,
    height: 982,
    availTop: 32,
    dockHeight: 54,
    chip: 'Apple M1 Pro'
  }),
  makeMacPreset({
    id: 'mac-mbp14-m2p',
    label: 'MacBook Pro 14" (M2 Pro)',
    platformVersion: '15.1.1',
    hardwareConcurrency: 10,
    width: 1512,
    height: 982,
    availTop: 32,
    dockHeight: 58,
    chip: 'Apple M2 Pro'
  }),
  makeMacPreset({
    id: 'mac-mbp14-m3',
    label: 'MacBook Pro 14" (M3)',
    platformVersion: '15.2.0',
    hardwareConcurrency: 8,
    width: 1512,
    height: 982,
    availTop: 32,
    dockHeight: 56,
    chip: 'Apple M3'
  }),
  makeMacPreset({
    id: 'mac-mbp14-m3p',
    label: 'MacBook Pro 14" (M3 Pro)',
    platformVersion: '15.3.1',
    hardwareConcurrency: 12,
    width: 1512,
    height: 982,
    availTop: 32,
    dockHeight: 52,
    chip: 'Apple M3 Pro'
  }),
  makeMacPreset({
    id: 'mac-mbp14-m4',
    label: 'MacBook Pro 14" (M4)',
    platformVersion: '15.3.2',
    hardwareConcurrency: 10,
    width: 1512,
    height: 982,
    availTop: 32,
    dockHeight: 55,
    chip: 'Apple M4'
  }),
  makeMacPreset({
    id: 'mac-mbp14-m4p',
    label: 'MacBook Pro 14" (M4 Pro)',
    platformVersion: '15.4.0',
    hardwareConcurrency: 14,
    width: 1800,
    height: 1169,
    availTop: 32,
    dockHeight: 57,
    chip: 'Apple M4 Pro'
  }),
  makeMacPreset({
    id: 'mac-mbp16-m2p',
    label: 'MacBook Pro 16" (M2 Pro)',
    platformVersion: '14.7.2',
    hardwareConcurrency: 12,
    width: 1728,
    height: 1117,
    availTop: 32,
    dockHeight: 55,
    chip: 'Apple M2 Pro'
  }),
  makeMacPreset({
    id: 'mac-mbp16-m3p',
    label: 'MacBook Pro 16" (M3 Pro)',
    platformVersion: '15.2.0',
    hardwareConcurrency: 12,
    width: 1728,
    height: 1117,
    availTop: 32,
    dockHeight: 58,
    chip: 'Apple M3 Pro'
  }),
  makeMacPreset({
    id: 'mac-mbp16-m4p',
    label: 'MacBook Pro 16" (M4 Pro)',
    platformVersion: '15.4.0',
    hardwareConcurrency: 14,
    width: 2056,
    height: 1329,
    availTop: 32,
    dockHeight: 57,
    chip: 'Apple M4 Pro'
  }),
  makeMacPreset({
    id: 'mac-imac24-m3',
    label: 'iMac 24" (M3)',
    platformVersion: '15.0.1',
    hardwareConcurrency: 8,
    width: 2240,
    height: 1260,
    availTop: 25,
    dockHeight: 55,
    chip: 'Apple M3'
  }),
  makeMacPreset({
    id: 'mac-mini-m2-2k',
    label: 'Mac mini (M2 · 2K)',
    platformVersion: '15.3.1',
    hardwareConcurrency: 8,
    width: 2560,
    height: 1440,
    availTop: 25,
    dockHeight: 53,
    chip: 'Apple M2'
  }),
  makeMacPreset({
    id: 'mac-mini-m4-4k',
    label: 'Mac mini (M4 · 4K)',
    platformVersion: '15.4.0',
    hardwareConcurrency: 10,
    width: 1920,
    height: 1080,
    availTop: 25,
    dockHeight: 53,
    chip: 'Apple M4'
  }),
  makeMacPreset({
    id: 'mac-studio-m2m',
    label: 'Mac Studio (M2 Max)',
    platformVersion: '15.2.0',
    hardwareConcurrency: 12,
    width: 2560,
    height: 1440,
    availTop: 25,
    dockHeight: 57,
    chip: 'Apple M2 Max'
  })
] as const

/** 16 internally consistent Windows 10/11 device presets (ANGLE Direct3D11 WebGL). */
export const WINDOWS_DEVICE_PRESETS: readonly DevicePreset[] = [
  makeWinPreset({
    id: 'win-rtx4060-1080',
    label: 'Windows 11 · RTX 4060',
    platformVersion: '15.0.0',
    hardwareConcurrency: 12,
    deviceMemory: 8,
    width: 1920,
    height: 1080,
    devicePixelRatio: 1,
    taskbarHeight: 48,
    vendor: 'Google Inc. (NVIDIA)',
    renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 (0x00002882) Direct3D11 vs_5_0 ps_5_0, D3D11)'
  }),
  makeWinPreset({
    id: 'win-rtx4070-2k',
    label: 'Windows 11 · RTX 4070',
    platformVersion: '19.0.0',
    hardwareConcurrency: 16,
    deviceMemory: 8,
    width: 2560,
    height: 1440,
    devicePixelRatio: 1,
    taskbarHeight: 48,
    vendor: 'Google Inc. (NVIDIA)',
    renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 (0x00002786) Direct3D11 vs_5_0 ps_5_0, D3D11)'
  }),
  makeWinPreset({
    id: 'win-rtx3060-1080',
    label: 'Windows 11 · RTX 3060',
    platformVersion: '15.0.0',
    hardwareConcurrency: 12,
    deviceMemory: 8,
    width: 1920,
    height: 1080,
    devicePixelRatio: 1.25,
    taskbarHeight: 48,
    vendor: 'Google Inc. (NVIDIA)',
    renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 (0x00002504) Direct3D11 vs_5_0 ps_5_0, D3D11)'
  }),
  makeWinPreset({
    id: 'win-rtx3070-2k',
    label: 'Windows 11 · RTX 3070',
    platformVersion: '15.0.0',
    hardwareConcurrency: 16,
    deviceMemory: 8,
    width: 2560,
    height: 1440,
    devicePixelRatio: 1.25,
    taskbarHeight: 48,
    vendor: 'Google Inc. (NVIDIA)',
    renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3070 (0x00002484) Direct3D11 vs_5_0 ps_5_0, D3D11)'
  }),
  makeWinPreset({
    id: 'win-rtx3050m-1080',
    label: 'Windows 11 · RTX 3050 Laptop',
    platformVersion: '15.0.0',
    hardwareConcurrency: 8,
    deviceMemory: 8,
    width: 1920,
    height: 1080,
    devicePixelRatio: 1.25,
    taskbarHeight: 48,
    vendor: 'Google Inc. (NVIDIA)',
    renderer:
      'ANGLE (NVIDIA, NVIDIA GeForce RTX 3050 Laptop GPU (0x000025A2) Direct3D11 vs_5_0 ps_5_0, D3D11)'
  }),
  makeWinPreset({
    id: 'win-rtx4060m-1600',
    label: 'Windows 11 · RTX 4060 Laptop',
    platformVersion: '19.0.0',
    hardwareConcurrency: 16,
    deviceMemory: 8,
    width: 2560,
    height: 1600,
    devicePixelRatio: 1.5,
    taskbarHeight: 48,
    vendor: 'Google Inc. (NVIDIA)',
    renderer:
      'ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Laptop GPU (0x000028A0) Direct3D11 vs_5_0 ps_5_0, D3D11)'
  }),
  makeWinPreset({
    id: 'win-gtx1660s-1080',
    label: 'Windows 10 · GTX 1660 SUPER',
    platformVersion: '10.0.0',
    hardwareConcurrency: 6,
    deviceMemory: 8,
    width: 1920,
    height: 1080,
    devicePixelRatio: 1,
    taskbarHeight: 40,
    vendor: 'Google Inc. (NVIDIA)',
    renderer:
      'ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 SUPER (0x000021C4) Direct3D11 vs_5_0 ps_5_0, D3D11)'
  }),
  makeWinPreset({
    id: 'win-irisxe-1080',
    label: 'Windows 11 · Intel Iris Xe',
    platformVersion: '15.0.0',
    hardwareConcurrency: 8,
    deviceMemory: 8,
    width: 1920,
    height: 1080,
    devicePixelRatio: 1.25,
    taskbarHeight: 48,
    vendor: 'Google Inc. (Intel)',
    renderer:
      'ANGLE (Intel, Intel(R) Iris(R) Xe Graphics (0x000046A6) Direct3D11 vs_5_0 ps_5_0, D3D11)'
  }),
  makeWinPreset({
    id: 'win-irisxe-1536',
    label: 'Windows 11 · Intel Iris Xe (14")',
    platformVersion: '15.0.0',
    hardwareConcurrency: 12,
    deviceMemory: 8,
    width: 1536,
    height: 864,
    devicePixelRatio: 1.25,
    taskbarHeight: 48,
    vendor: 'Google Inc. (Intel)',
    renderer:
      'ANGLE (Intel, Intel(R) Iris(R) Xe Graphics (0x00009A49) Direct3D11 vs_5_0 ps_5_0, D3D11)'
  }),
  makeWinPreset({
    id: 'win-uhd770-1080',
    label: 'Windows 11 · Intel UHD 770',
    platformVersion: '19.0.0',
    hardwareConcurrency: 12,
    deviceMemory: 8,
    width: 1920,
    height: 1080,
    devicePixelRatio: 1,
    taskbarHeight: 48,
    vendor: 'Google Inc. (Intel)',
    renderer:
      'ANGLE (Intel, Intel(R) UHD Graphics 770 (0x00004680) Direct3D11 vs_5_0 ps_5_0, D3D11)'
  }),
  makeWinPreset({
    id: 'win-uhd630-1080',
    label: 'Windows 10 · Intel UHD 630',
    platformVersion: '10.0.0',
    hardwareConcurrency: 8,
    deviceMemory: 8,
    width: 1920,
    height: 1080,
    devicePixelRatio: 1,
    taskbarHeight: 40,
    vendor: 'Google Inc. (Intel)',
    renderer:
      'ANGLE (Intel, Intel(R) UHD Graphics 630 (0x00003E92) Direct3D11 vs_5_0 ps_5_0, D3D11)'
  }),
  makeWinPreset({
    id: 'win-uhd-laptop-1366',
    label: 'Windows 10 · Intel UHD Laptop',
    platformVersion: '10.0.0',
    hardwareConcurrency: 4,
    deviceMemory: 4,
    width: 1366,
    height: 768,
    devicePixelRatio: 1,
    taskbarHeight: 40,
    vendor: 'Google Inc. (Intel)',
    renderer: 'ANGLE (Intel, Intel(R) UHD Graphics (0x00009B41) Direct3D11 vs_5_0 ps_5_0, D3D11)'
  }),
  makeWinPreset({
    id: 'win-rx6600-1080',
    label: 'Windows 11 · Radeon RX 6600',
    platformVersion: '15.0.0',
    hardwareConcurrency: 12,
    deviceMemory: 8,
    width: 1920,
    height: 1080,
    devicePixelRatio: 1,
    taskbarHeight: 48,
    vendor: 'Google Inc. (AMD)',
    renderer: 'ANGLE (AMD, AMD Radeon RX 6600 (0x000073FF) Direct3D11 vs_5_0 ps_5_0, D3D11)'
  }),
  makeWinPreset({
    id: 'win-rx7600-2k',
    label: 'Windows 11 · Radeon RX 7600',
    platformVersion: '19.0.0',
    hardwareConcurrency: 16,
    deviceMemory: 8,
    width: 2560,
    height: 1440,
    devicePixelRatio: 1,
    taskbarHeight: 48,
    vendor: 'Google Inc. (AMD)',
    renderer: 'ANGLE (AMD, AMD Radeon RX 7600 (0x00007480) Direct3D11 vs_5_0 ps_5_0, D3D11)'
  }),
  makeWinPreset({
    id: 'win-radeon-780m',
    label: 'Windows 11 · Radeon 780M',
    platformVersion: '19.0.0',
    hardwareConcurrency: 16,
    deviceMemory: 8,
    width: 1920,
    height: 1200,
    devicePixelRatio: 1.25,
    taskbarHeight: 48,
    vendor: 'Google Inc. (AMD)',
    renderer: 'ANGLE (AMD, AMD Radeon 780M Graphics (0x000015BF) Direct3D11 vs_5_0 ps_5_0, D3D11)'
  }),
  makeWinPreset({
    id: 'win-radeon-vega',
    label: 'Windows 10 · AMD Radeon',
    platformVersion: '10.0.0',
    hardwareConcurrency: 8,
    deviceMemory: 8,
    width: 1920,
    height: 1080,
    devicePixelRatio: 1.25,
    taskbarHeight: 40,
    vendor: 'Google Inc. (AMD)',
    renderer: 'ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)'
  })
] as const

export const ALL_DEVICE_PRESETS: readonly DevicePreset[] = [
  ...MACOS_DEVICE_PRESETS,
  ...WINDOWS_DEVICE_PRESETS
]

const PRESET_BY_ID = new Map<string, DevicePreset>(ALL_DEVICE_PRESETS.map((p) => [p.id, p]))

/** Pure-JS deterministic FNV-1a 32-bit hash (safe in both main and renderer bundles). */
export function fnv1a32(input: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

export function getDevicePresetById(id?: string): DevicePreset | undefined {
  return id ? PRESET_BY_ID.get(id) : undefined
}

export function getDevicePresetsForOs(os: DeviceOsFamily): readonly DevicePreset[] {
  return os === 'macos' ? MACOS_DEVICE_PRESETS : WINDOWS_DEVICE_PRESETS
}

export function resolveHostDefaultDeviceOs(hostPlatform?: string): DeviceOsFamily {
  const plat = (hostPlatform ?? '').toLowerCase()
  return plat === 'darwin' || plat.includes('mac') ? 'macos' : 'windows'
}

export function resolveTargetDeviceOs(
  preference?: DeviceOsPreference,
  hostPlatform?: string
): DeviceOsFamily {
  if (preference === 'macos' || preference === 'windows') return preference
  return resolveHostDefaultDeviceOs(hostPlatform)
}

export function inferDeviceOsFromFingerprint(
  fp: Pick<FingerprintProfile, 'deviceOs' | 'userAgent' | 'userAgentMetadata'>
): DeviceOsFamily {
  if (fp.deviceOs === 'macos' || fp.deviceOs === 'windows') return fp.deviceOs
  const metaPlat = fp.userAgentMetadata?.platform?.toLowerCase() ?? ''
  if (metaPlat.includes('mac') || metaPlat.includes('darwin')) return 'macos'
  if (metaPlat.includes('win')) return 'windows'
  const ua = fp.userAgent?.toLowerCase() ?? ''
  if (ua.includes('macintosh') || ua.includes('mac os x')) return 'macos'
  return 'windows'
}

/**
 * Pick a coherent device preset for `os`, preferring presets not yet occupied by existing accounts
 * (or least-used presets once all presets in that OS family are taken) so ~10–20 accounts never collide.
 */
export function pickDevicePreset(
  seedInput: string,
  os: DeviceOsFamily,
  usedPresetCounts?: ReadonlyMap<string, number> | ReadonlySet<string>
): DevicePreset {
  const pool = getDevicePresetsForOs(os)
  const hash = fnv1a32(`${os}:${seedInput}`)

  if (!usedPresetCounts) {
    return pool[hash % pool.length]!
  }

  const countFor = (id: string): number => {
    if (usedPresetCounts instanceof Map) {
      return usedPresetCounts.get(id) ?? 0
    }
    return usedPresetCounts.has(id) ? 1 : 0
  }

  let minCount = Number.POSITIVE_INFINITY
  for (const preset of pool) {
    const c = countFor(preset.id)
    if (c < minCount) minCount = c
  }
  const leastUsed = pool.filter((p) => countFor(p.id) === minCount)
  return leastUsed[hash % leastUsed.length]!
}

/**
 * Chrome's `navigator.deviceMemory` specification caps reported memory at 8 GB (`0.25..8`).
 * Clamp legacy persisted `16` values at runtime so pages never see an unrealistic `16`.
 */
export function clampRealChromeDeviceMemory(memory: number | undefined): 4 | 8 {
  if (typeof memory === 'number' && Number.isFinite(memory) && memory <= 4) {
    return 4
  }
  return 8
}

/**
 * Resolve a guaranteed platform-coherent WebGL vendor/renderer pair for any profile.
 * For legacy accounts created before WebGL presets existed, deterministically derives a
 * GPU matching the account's OS (so legacy Windows profiles on macOS stop leaking Apple GPU!).
 */
export function resolveEffectiveWebglProfile(fp: FingerprintProfile): FingerprintWebglProfile {
  if (fp.webgl?.vendor?.trim() && fp.webgl?.renderer?.trim()) {
    return {
      vendor: fp.webgl.vendor.trim(),
      renderer: fp.webgl.renderer.trim()
    }
  }
  const byPreset = getDevicePresetById(fp.devicePresetId)
  if (byPreset) {
    return byPreset.webgl
  }
  const os = inferDeviceOsFromFingerprint(fp)
  const fallbackPreset = pickDevicePreset(fp.profileSeed || fp.userAgent, os)
  return fallbackPreset.webgl
}

export interface FingerprintWebgpuInfo {
  vendor: string
  architecture: string
  device: string
  description: string
}

/**
 * Derive privacy-normalized Chrome 156 / Dawn `GPUAdapterInfo` fields matching the account's
 * effective OS & WebGL GPU so a Windows profile on macOS never leaks `vendor: "apple"`.
 */
export function resolveEffectiveWebgpuInfo(fp: FingerprintProfile): FingerprintWebgpuInfo {
  const os = inferDeviceOsFromFingerprint(fp)
  const webgl = resolveEffectiveWebglProfile(fp)
  const combined = `${webgl.vendor} ${webgl.renderer}`.toLowerCase()

  if (os === 'macos' || combined.includes('apple')) {
    return {
      vendor: 'apple',
      architecture: 'metal-3',
      device: '',
      description: ''
    }
  }

  if (combined.includes('nvidia') || combined.includes('geforce')) {
    let architecture = 'ampere'
    if (/\brtx\s*40\d\d\b/i.test(combined)) {
      architecture = 'ada'
    } else if (/\bgtx\s*16\d\d\b|\brtx\s*20\d\d\b/i.test(combined)) {
      architecture = 'turing'
    }
    return {
      vendor: 'nvidia',
      architecture,
      device: '',
      description: ''
    }
  }

  if (combined.includes('amd') || combined.includes('radeon')) {
    let architecture = 'gcn-5'
    if (/\brx\s*7\d\d\d\b|\b780m\b|\b760m\b/i.test(combined)) {
      architecture = 'rdna-3'
    } else if (/\brx\s*6\d\d\d\b/i.test(combined)) {
      architecture = 'rdna-2'
    }
    return {
      vendor: 'amd',
      architecture,
      device: '',
      description: ''
    }
  }

  // Intel integrated GPU (Iris Xe / UHD 7xx -> gen-12lp, older UHD 6xx -> gen-9).
  const isGen12 = /\biris\b|\buhd\s+graphics\s+7\d\d\b/i.test(combined)
  return {
    vendor: 'intel',
    architecture: isGen12 ? 'gen-12lp' : 'gen-9',
    device: '',
    description: ''
  }
}

export interface EffectiveScreenMetrics {
  width: number
  height: number
  availWidth: number
  availHeight: number
  availTop: number
  availLeft: number
  colorDepth: 24
  pixelDepth: 24
  devicePixelRatio: 1 | 1.25 | 1.5 | 2
}

function resolvePositiveScreenDim(
  screenVal: number | undefined,
  maxVal: number,
  presetVal: number | undefined,
  fallback: number
): number {
  if (typeof screenVal === 'number' && screenVal > 0) {
    return Math.min(maxVal, screenVal)
  }
  return presetVal ?? fallback
}

function resolveScreenOffset(
  screenVal: number | undefined,
  presetVal: number | undefined,
  fallback: number
): number {
  if (typeof screenVal === 'number') return screenVal
  return presetVal ?? fallback
}

/**
 * Resolve complete `window.screen` geometry, filling realistic macOS menu/dock or Windows
 * taskbar offsets for legacy profiles that only stored `width` / `height`.
 */
export function resolveEffectiveScreenMetrics(fp: FingerprintProfile): EffectiveScreenMetrics {
  const isMac = inferDeviceOsFromFingerprint(fp) === 'macos'
  const preset: Partial<FingerprintProfile['screen']> =
    getDevicePresetById(fp.devicePresetId)?.screen ?? {}
  const scr: Partial<FingerprintProfile['screen']> = fp.screen ?? {}
  const defaultWidth = isMac ? 1512 : 1920
  const defaultHeight = isMac ? 982 : 1080
  const width = scr.width || preset.width || defaultWidth
  const height = scr.height || preset.height || defaultHeight
  const availTop = resolveScreenOffset(scr.availTop, preset.availTop, isMac ? 25 : 0)
  const availLeft = resolveScreenOffset(scr.availLeft, preset.availLeft, 0)
  const defaultChromeReserved = isMac ? availTop + 55 : 44
  const availWidth = resolvePositiveScreenDim(scr.availWidth, width, preset.availWidth, width)
  const availHeight = resolvePositiveScreenDim(
    scr.availHeight,
    height - availTop,
    preset.availHeight,
    Math.max(480, height - defaultChromeReserved)
  )
  const defaultDpr: 1 | 2 = isMac ? 2 : 1
  const devicePixelRatio: 1 | 1.25 | 1.5 | 2 =
    scr.devicePixelRatio ?? preset.devicePixelRatio ?? defaultDpr

  return {
    width,
    height,
    availWidth,
    availHeight,
    availTop,
    availLeft,
    colorDepth: 24,
    pixelDepth: 24,
    devicePixelRatio
  }
}

/** Short display label for the GPU renderer (e.g. `Apple M3 Pro` or `NVIDIA GeForce RTX 4060`). */
export function formatShortWebglRenderer(renderer: string): string {
  const metal = /ANGLE Metal Renderer:\s*([^,)]+)/i.exec(renderer)
  if (metal?.[1]) return metal[1].trim()
  const d3d = /ANGLE\s*\([^,]+,\s*([^(,]+)/i.exec(renderer)
  if (d3d?.[1]) return d3d[1].trim()
  return renderer
}
