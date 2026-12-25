/**
 * electron-builder `afterPack` hook:
 * Ensures the target platform & architecture's official MetaCubeX/mihomo binary
 * is bundled inside `<resourcesPath>/resources/bin/<platform>-<arch>/mihomo[.exe]`
 * for every packaged artifact (Windows x64, macOS arm64 & x64, Linux x64).
 */

const { chmodSync, copyFileSync, existsSync, mkdirSync, writeFileSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { gunzipSync } = require('node:zlib')
const {
  MIHOMO_VERSION,
  getAsset,
  verifyAssetSha256,
  extractZipBinary
} = require('./mihomo-assets.cjs')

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
  verifyAssetSha256(raw, asset.sha256, asset.name)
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
