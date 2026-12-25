/**
 * electron-builder `afterPack` hook:
 * Ensures the target platform & architecture's official MetaCubeX/mihomo binary
 * is bundled inside `<resourcesPath>/resources/bin/<platform>-<arch>/mihomo[.exe]`
 * for every packaged artifact (Windows x64, macOS arm64 & x64, Linux x64).
 */

const { chmodSync, copyFileSync, existsSync, mkdirSync, writeFileSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { gunzipSync, inflateRawSync } = require('node:zlib')

const MIHOMO_VERSION = 'v1.19.36'

// electron-builder Arch enum values (builder-util/out/arch.d.ts):
// 0 = ia32, 1 = x64, 2 = armv7l, 3 = arm64, 4 = universal
const ARCH_MAP = {
  0: 'ia32',
  1: 'x64',
  2: 'armv7l',
  3: 'arm64',
  4: 'universal'
}

function normalizeArch(rawArch) {
  if (typeof rawArch === 'string') return rawArch
  return ARCH_MAP[rawArch] || 'x64'
}

function getAsset(platform, arch) {
  const base = `https://github.com/MetaCubeX/mihomo/releases/download/${MIHOMO_VERSION}`
  if (platform === 'win32') {
    const name =
      arch === 'arm64'
        ? `mihomo-windows-arm64-${MIHOMO_VERSION}.zip`
        : `mihomo-windows-amd64-compatible-${MIHOMO_VERSION}.zip`
    return { url: `${base}/${name}`, archive: 'zip', exe: 'mihomo.exe' }
  }
  if (platform === 'darwin') {
    const name =
      arch === 'arm64'
        ? `mihomo-darwin-arm64-${MIHOMO_VERSION}.gz`
        : `mihomo-darwin-amd64-compatible-${MIHOMO_VERSION}.gz`
    return { url: `${base}/${name}`, archive: 'gz', exe: 'mihomo' }
  }
  const name =
    arch === 'arm64'
      ? `mihomo-linux-arm64-${MIHOMO_VERSION}.gz`
      : `mihomo-linux-amd64-compatible-${MIHOMO_VERSION}.gz`
  return { url: `${base}/${name}`, archive: 'gz', exe: 'mihomo' }
}

function extractZipBinary(buf) {
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('Invalid ZIP: EOCD not found')
  const count = buf.readUInt16LE(eocd + 10)
  let pos = buf.readUInt32LE(eocd + 16)
  for (let i = 0; i < count; i += 1) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error('Invalid ZIP central directory header')
    }
    const method = buf.readUInt16LE(pos + 10)
    const compSize = buf.readUInt32LE(pos + 20)
    const nameLen = buf.readUInt16LE(pos + 28)
    const extraLen = buf.readUInt16LE(pos + 30)
    const commentLen = buf.readUInt16LE(pos + 32)
    const localOffset = buf.readUInt32LE(pos + 42)
    const name = buf.toString('utf8', pos + 46, pos + 46 + nameLen)
    pos += 46 + nameLen + extraLen + commentLen
    if (name.endsWith('/')) continue
    if (!/mihomo/i.test(name) && count > 1) continue
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error('Invalid ZIP local file header')
    }
    const lNameLen = buf.readUInt16LE(localOffset + 26)
    const lExtraLen = buf.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + lNameLen + lExtraLen
    const comp = buf.subarray(dataStart, dataStart + compSize)
    if (method === 0) return Buffer.from(comp)
    if (method === 8) return inflateRawSync(comp)
    throw new Error(`Unsupported zip method: ${method}`)
  }
  throw new Error('No mihomo executable found in zip')
}

async function downloadWithRetry(url, attempts = 3) {
  let lastErr
  for (let i = 1; i <= attempts; i += 1) {
    try {
      const res = await fetch(url, {
        redirect: 'follow',
        headers: { 'User-Agent': 'MuseIsle-Builder/1.0' },
        signal: AbortSignal.timeout(120_000)
      })
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} for ${url}`)
      }
      return Buffer.from(await res.arrayBuffer())
    } catch (err) {
      lastErr = err
      if (i < attempts) {
        console.warn(`[afterPack] Download attempt ${i} failed, retrying...`, err.message)
        await new Promise((r) => setTimeout(r, 1500 * i))
      }
    }
  }
  throw lastErr
}

async function ensureCachedBinary(projectDir, platform, arch) {
  const asset = getAsset(platform, arch)
  const cacheDir = resolve(projectDir, 'build-cache', 'core', `${platform}-${arch}`)
  const cacheFile = join(cacheDir, asset.exe)
  const localPrepared = resolve(projectDir, 'resources', 'bin', `${platform}-${arch}`, asset.exe)

  if (existsSync(localPrepared)) {
    return { binPath: localPrepared, exe: asset.exe }
  }
  if (existsSync(cacheFile)) {
    return { binPath: cacheFile, exe: asset.exe }
  }

  console.log(`[afterPack] Downloading mihomo ${MIHOMO_VERSION} for ${platform}-${arch}: ${asset.url}`)
  const raw = await downloadWithRetry(asset.url)
  const bin = asset.archive === 'gz' ? gunzipSync(raw) : extractZipBinary(raw)
  mkdirSync(cacheDir, { recursive: true })
  writeFileSync(cacheFile, bin)
  if (platform !== 'win32') {
    chmodSync(cacheFile, 0o755)
  }
  return { binPath: cacheFile, exe: asset.exe }
}

exports.default = async function afterPack(context) {
  const platform = context.electronPlatformName // 'win32' | 'darwin' | 'linux'
  const arch = normalizeArch(context.arch)
  const projectDir = context.packager.projectDir

  const targetArches = arch === 'universal' && platform === 'darwin' ? ['arm64', 'x64'] : [arch]

  const resourcesRoot =
    platform === 'darwin'
      ? join(
          context.appOutDir,
          `${context.packager.appInfo.productFilename}.app`,
          'Contents',
          'Resources'
        )
      : join(context.appOutDir, 'resources')

  for (const targetArch of targetArches) {
    const { binPath, exe } = await ensureCachedBinary(projectDir, platform, targetArch)
    const destDir = join(resourcesRoot, 'resources', 'bin', `${platform}-${targetArch}`)
    const destFile = join(destDir, exe)
    mkdirSync(destDir, { recursive: true })
    copyFileSync(binPath, destFile)
    if (platform !== 'win32') {
      chmodSync(destFile, 0o755)
    }
    console.log(`[afterPack] Bundled mihomo ${MIHOMO_VERSION} -> ${destFile}`)
  }
}
