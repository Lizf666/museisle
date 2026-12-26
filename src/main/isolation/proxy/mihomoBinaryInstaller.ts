/**
 * Mihomo binary discovery, SHA-256 verification, pure-Node ZIP extraction, and installer.
 *
 * Responsibility: resolve bundled/userData/PATH mihomo binaries, probe versions, and install official releases
 * Features: built-in proxy core auto-install, binary integrity verification
 * Depends on: node:child_process, node:crypto, node:fs, node:path, node:zlib, proxyTransport, subscriptionParser
 */

import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { gunzipSync, inflateRawSync } from 'node:zlib'
import type { ProxyCoreStatus } from '@shared/types'
import { SUPPORTED_CORE_PROTOCOLS } from '../subscription/subscriptionParser'
import { safeUnlink } from './mihomoProcessRunner'
import { proxyFetch } from './proxyTransport'

const execFileAsync = promisify(execFile)

export const DEFAULT_MIHOMO_VERSION = 'v1.19.36'
const BINARY_VERSION_TIMEOUT_MS = 5_000
const CORE_DOWNLOAD_TIMEOUT_MS = 90_000

/**
 * Official SHA-256 digests published by MetaCubeX/mihomo for `v1.19.36` release archives.
 * Enforced before extracting or executing any downloaded core binary.
 */
export const MIHOMO_ASSET_SHA256: Readonly<Record<string, string>> = {
  'mihomo-windows-amd64-compatible-v1.19.36.zip':
    'db4f54de11ebc2e8dcfeb1fe5bee722a4cdcafe66c5f79fc652a55ad98911609',
  'mihomo-windows-arm64-v1.19.36.zip':
    '814bfafc43d5d5ddc51b7cf9d8c97f8a083a84b8ba9aab1a002d6ca4a69a96ed',
  'mihomo-darwin-amd64-compatible-v1.19.36.gz':
    '36cd7990fe964a73fc17d0cfa7faf95e29e2d4cdfbd7c810bdb395f3e34c3f63',
  'mihomo-darwin-arm64-v1.19.36.gz':
    '49ef7ee8877093f645c1c3b233af7846411591fca2c02c95e9626ae558536acb',
  'mihomo-linux-amd64-compatible-v1.19.36.gz':
    'fd5dffb1d8b3a9428fc63b42dc31c7620165cb46a76e0fe313eb1d41ef4d0f69',
  'mihomo-linux-arm64-v1.19.36.gz':
    '8ded8c0519e8c10cecdc0e41f1317e798c47947f7337c91a562600ab3ce60925'
}

export interface MihomoAssetDescriptor {
  assetName: string
  archiveType: 'gz' | 'zip'
  downloadUrl: string
  sha256?: string
}

export function getMihomoExecutableName(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'mihomo.exe' : 'mihomo'
}

/**
 * Select the official MetaCubeX/mihomo release asset for the given platform & architecture.
 * Uses `-compatible` on amd64 to guarantee compatibility across older CPUs without AVX2/v3.
 */
export function resolveMihomoReleaseAsset(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  version: string = DEFAULT_MIHOMO_VERSION
): MihomoAssetDescriptor {
  const base = `https://github.com/MetaCubeX/mihomo/releases/download/${version}`
  let assetName: string
  let archiveType: 'gz' | 'zip'
  if (platform === 'win32') {
    assetName =
      arch === 'arm64'
        ? `mihomo-windows-arm64-${version}.zip`
        : `mihomo-windows-amd64-compatible-${version}.zip`
    archiveType = 'zip'
  } else if (platform === 'darwin') {
    assetName =
      arch === 'arm64'
        ? `mihomo-darwin-arm64-${version}.gz`
        : `mihomo-darwin-amd64-compatible-${version}.gz`
    archiveType = 'gz'
  } else {
    assetName =
      arch === 'arm64'
        ? `mihomo-linux-arm64-${version}.gz`
        : `mihomo-linux-amd64-compatible-${version}.gz`
    archiveType = 'gz'
  }
  return {
    assetName,
    archiveType,
    downloadUrl: `${base}/${assetName}`,
    sha256: MIHOMO_ASSET_SHA256[assetName]
  }
}

export function verifyArchiveSha256(
  buf: Buffer,
  expectedSha256: string | undefined,
  label: string
): void {
  if (!expectedSha256) return
  const actual = createHash('sha256').update(buf).digest('hex')
  if (actual !== expectedSha256.toLowerCase()) {
    throw new Error(`核心安装包 SHA-256 校验失败（${label}），疑似下载损坏或被中转篡改`)
  }
}

function findZipEocdOffset(zipBuffer: Buffer): number {
  const minOffset = Math.max(0, zipBuffer.length - 65557)
  for (let i = zipBuffer.length - 22; i >= minOffset; i -= 1) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      return i
    }
  }
  return -1
}

function readZipEntryPayload(
  zipBuffer: Buffer,
  localHeaderOffset: number,
  compressedSize: number,
  method: number
): Buffer {
  if (
    localHeaderOffset + 30 > zipBuffer.length ||
    zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50
  ) {
    throw new Error('Invalid ZIP local file header')
  }
  const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26)
  const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28)
  const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
  if (dataStart < localHeaderOffset + 30 || dataStart + compressedSize > zipBuffer.length) {
    throw new Error('Invalid ZIP entry payload bounds')
  }
  const compressed = zipBuffer.subarray(dataStart, dataStart + compressedSize)
  if (method === 0) return Buffer.from(compressed)
  if (method === 8) return inflateRawSync(compressed)
  throw new Error(`Unsupported ZIP compression method: ${method}`)
}

/**
 * Minimal pure-Node ZIP single-binary extractor (supports Store method 0 and Deflate method 8)
 * so Windows `.zip` releases unpack reliably without spawning PowerShell or external unzip tools.
 */
export function extractBinaryFromZip(zipBuffer: Buffer): Buffer {
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length < 22) {
    throw new Error('Invalid ZIP archive: buffer too short')
  }
  const eocdOffset = findZipEocdOffset(zipBuffer)
  if (eocdOffset < 0 || eocdOffset + 22 > zipBuffer.length) {
    throw new Error('Invalid ZIP archive: EOCD header not found')
  }

  const cdCount = zipBuffer.readUInt16LE(eocdOffset + 10)
  let cdPos = zipBuffer.readUInt32LE(eocdOffset + 16)

  for (let entryIdx = 0; entryIdx < cdCount; entryIdx += 1) {
    if (cdPos + 46 > zipBuffer.length || zipBuffer.readUInt32LE(cdPos) !== 0x02014b50) {
      throw new Error('Invalid ZIP central directory header')
    }
    const method = zipBuffer.readUInt16LE(cdPos + 10)
    const compressedSize = zipBuffer.readUInt32LE(cdPos + 20)
    const fileNameLen = zipBuffer.readUInt16LE(cdPos + 28)
    const extraLen = zipBuffer.readUInt16LE(cdPos + 30)
    const commentLen = zipBuffer.readUInt16LE(cdPos + 32)
    const localHeaderOffset = zipBuffer.readUInt32LE(cdPos + 42)
    const nextPos = cdPos + 46 + fileNameLen + extraLen + commentLen
    if (nextPos > zipBuffer.length) {
      throw new Error('Invalid ZIP central directory entry bounds')
    }
    const fileName = zipBuffer.toString('utf8', cdPos + 46, cdPos + 46 + fileNameLen)
    cdPos = nextPos

    if (fileName.endsWith('/')) continue
    if (!/mihomo/i.test(fileName) && cdCount > 1) continue
    return readZipEntryPayload(zipBuffer, localHeaderOffset, compressedSize, method)
  }

  throw new Error('No mihomo executable found inside ZIP archive')
}

export function searchExecutableOnPath(exeName: string): string | undefined {
  const pathEnv = process.env.PATH ?? ''
  for (const dir of pathEnv.split(delimiter)) {
    const trimmed = dir.trim()
    if (!trimmed) continue
    const candidate = join(trimmed, exeName)
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

export function compareSemverTag(a: string, b: string): number {
  const parse = (raw: string): number[] =>
    raw
      .trim()
      .replace(/^v/i, '')
      .split(/[-+]/)[0]!
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0)
  const pa = parse(a)
  const pb = parse(b)
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

export function findBundledMihomoBinary(
  resourceDirs: readonly string[],
  exeName: string
): string | undefined {
  for (const resDir of resourceDirs) {
    const candidates = [
      join(resDir, 'bin', `${process.platform}-${process.arch}`, exeName),
      join(resDir, 'bin', exeName),
      join(resDir, exeName)
    ]
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate
    }
  }
  return undefined
}

function readSidecarVersion(binaryPath: string): string | undefined {
  try {
    const text = readFileSync(`${binaryPath}.version`, 'utf8').trim()
    return text || undefined
  } catch {
    return undefined
  }
}

export function resolveMihomoBinary(params: {
  binDir: string
  resourceDirs: readonly string[]
  customBinaryPath?: string
}): { binaryPath: string; source: NonNullable<ProxyCoreStatus['source']> } | null {
  const exeName = getMihomoExecutableName()
  const custom = params.customBinaryPath?.trim()
  if (custom && existsSync(custom)) {
    return { binaryPath: custom, source: 'custom' }
  }

  const bundled = findBundledMihomoBinary(params.resourceDirs, exeName)
  const userDataBin = join(params.binDir, exeName)
  if (existsSync(userDataBin)) {
    const userDataVersion = readSidecarVersion(userDataBin)
    // Prefer userData over bundled so "force re-download core" takes effect immediately,
    // while allowing newer app releases to supersede stale older userData binaries.
    const userDataStale =
      Boolean(bundled) &&
      Boolean(userDataVersion) &&
      compareSemverTag(userDataVersion!, DEFAULT_MIHOMO_VERSION) < 0
    if (!userDataStale) {
      return { binaryPath: userDataBin, source: 'userData' }
    }
  }

  if (bundled) {
    return { binaryPath: bundled, source: 'bundled' }
  }

  const onPath = searchExecutableOnPath(exeName)
  return onPath ? { binaryPath: onPath, source: 'path' } : null
}

export async function readMihomoBinaryVersion(
  binaryPath: string,
  cache?: { binaryPath: string; stamp: string; version: string }
): Promise<{
  version?: string
  nextCache?: { binaryPath: string; stamp: string; version: string }
}> {
  let stamp = ''
  try {
    const st = statSync(binaryPath)
    stamp = `${st.size}:${Math.trunc(st.mtimeMs)}`
  } catch {
    return {}
  }
  if (cache && cache.binaryPath === binaryPath && cache.stamp === stamp) {
    return { version: cache.version, nextCache: cache }
  }
  try {
    const { stdout, stderr } = await execFileAsync(binaryPath, ['-v'], {
      timeout: BINARY_VERSION_TIMEOUT_MS
    })
    const output = `${stdout}\n${stderr}`
    const match = /v\d+\.\d+\.\d+[^\s]*/i.exec(output)
    const version = match?.[0] ?? output.trim().split(/\r?\n/)[0]?.slice(0, 64)
    return version ? { version, nextCache: { binaryPath, stamp, version } } : { nextCache: cache }
  } catch {
    return { nextCache: cache }
  }
}

export async function downloadAndInstallMihomoBinary(params: {
  binDir: string
  forceDownload: boolean
  relayProxyUrl?: string
  beforeWindowsReplace: () => Promise<void>
  readStatus: () => Promise<ProxyCoreStatus>
  readDirectVersion: (targetPath: string) => Promise<string | undefined>
  clearVersionCache: () => void
}): Promise<ProxyCoreStatus> {
  const asset = resolveMihomoReleaseAsset()
  const exeName = getMihomoExecutableName()
  const targetPath = join(params.binDir, exeName)
  const tempPath = join(params.binDir, `${exeName}.${randomUUID().slice(0, 8)}.tmp`)

  try {
    const response = await proxyFetch(params.relayProxyUrl, asset.downloadUrl, {
      method: 'GET',
      redirect: 'follow',
      headers: { 'User-Agent': 'MuseIsle-CoreInstaller/1.0' },
      signal: AbortSignal.timeout(CORE_DOWNLOAD_TIMEOUT_MS)
    })
    if (!response.ok) {
      throw new Error(`下载 mihomo 核心失败 (HTTP ${response.status})：${asset.downloadUrl}`)
    }
    const rawBuf = Buffer.from(await response.arrayBuffer())
    verifyArchiveSha256(rawBuf, asset.sha256, asset.assetName)
    const binaryBuf = asset.archiveType === 'gz' ? gunzipSync(rawBuf) : extractBinaryFromZip(rawBuf)

    mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 })
    writeFileSync(tempPath, binaryBuf)
    if (process.platform !== 'win32') {
      chmodSync(tempPath, 0o755)
    }
    if (params.forceDownload && process.platform === 'win32') {
      await params.beforeWindowsReplace().catch(() => undefined)
    }
    renameSync(tempPath, targetPath)
    try {
      writeFileSync(`${targetPath}.version`, `${DEFAULT_MIHOMO_VERSION}\n`, { mode: 0o600 })
    } catch {
      // Non-fatal sidecar metadata write.
    }
    params.clearVersionCache()

    const status = await params.readStatus()
    if (status.available) return status

    const directVersion = await params.readDirectVersion(targetPath)
    if (directVersion) {
      return {
        available: true,
        engine: 'mihomo',
        binaryPath: targetPath,
        version: directVersion,
        source: 'userData',
        supportedProtocols: [...SUPPORTED_CORE_PROTOCOLS]
      }
    }
    throw new Error(status.error ?? '下载的核心无法运行')
  } catch (err) {
    safeUnlink(tempPath)
    return {
      available: false,
      engine: 'mihomo',
      supportedProtocols: [...SUPPORTED_CORE_PROTOCOLS],
      error: err instanceof Error ? err.message : String(err)
    }
  }
}
