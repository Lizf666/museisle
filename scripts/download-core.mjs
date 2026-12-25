#!/usr/bin/env node
/**
 * Download official MetaCubeX/mihomo core binary into `resources/bin/<platform>-<arch>/`
 * for packaging or local development.
 *
 * Usage:
 *   node scripts/download-core.mjs
 *   node scripts/download-core.mjs --platform win32 --arch x64
 *   node scripts/download-core.mjs --platform darwin --arch arm64
 */

import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { gunzipSync, inflateRawSync } from 'node:zlib'

const MIHOMO_VERSION = 'v1.19.36'

function parseArgs(argv) {
  const opts = { platform: process.platform, arch: process.arch }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--platform' && argv[i + 1]) opts.platform = argv[++i]
    else if (argv[i] === '--arch' && argv[i + 1]) opts.arch = argv[++i]
  }
  return opts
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

async function main() {
  const { platform, arch } = parseArgs(process.argv.slice(2))
  const asset = getAsset(platform, arch)
  const outDir = resolve(process.cwd(), 'resources', 'bin', `${platform}-${arch}`)
  const outFile = join(outDir, asset.exe)

  console.log(`[prepare:core] Downloading ${asset.url}`)
  const res = await fetch(asset.url, { redirect: 'follow' })
  if (!res.ok) {
    throw new Error(`Download failed: HTTP ${res.status}`)
  }
  const raw = Buffer.from(await res.arrayBuffer())
  const bin = asset.archive === 'gz' ? gunzipSync(raw) : extractZipBinary(raw)
  mkdirSync(outDir, { recursive: true })
  writeFileSync(outFile, bin)
  if (platform !== 'win32') {
    chmodSync(outFile, 0o755)
  }
  console.log(`[prepare:core] Installed mihomo ${MIHOMO_VERSION} -> ${outFile} (${bin.length} bytes)`)
}

main().catch((err) => {
  console.error('[prepare:core] Failed:', err)
  process.exit(1)
})
