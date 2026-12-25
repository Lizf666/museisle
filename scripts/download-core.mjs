#!/usr/bin/env node
/**
 * Download official MetaCubeX/mihomo core binary into `resources/bin/<platform>-<arch>/`
 * for packaging or local development, with pinned SHA-256 verification.
 *
 * Usage:
 *   node scripts/download-core.mjs
 *   node scripts/download-core.mjs --platform win32 --arch x64
 *   node scripts/download-core.mjs --platform darwin --arch arm64
 */

import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { gunzipSync } from 'node:zlib'

const require = createRequire(import.meta.url)
const {
  MIHOMO_VERSION,
  getAsset,
  verifyAssetSha256,
  extractZipBinary
} = require('./mihomo-assets.cjs')

function parseArgs(argv) {
  const opts = { platform: process.platform, arch: process.arch }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--platform' && argv[i + 1]) opts.platform = argv[++i]
    else if (argv[i] === '--arch' && argv[i + 1]) opts.arch = argv[++i]
  }
  return opts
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
  verifyAssetSha256(raw, asset.sha256, asset.name)
  const bin = asset.archive === 'gz' ? gunzipSync(raw) : extractZipBinary(raw)
  mkdirSync(outDir, { recursive: true })
  writeFileSync(outFile, bin)
  if (platform !== 'win32') {
    chmodSync(outFile, 0o755)
  }
  console.log(`[prepare:core] Installed mihomo ${MIHOMO_VERSION} -> ${outFile} (${bin.length} bytes, SHA-256 verified)`)
}

main().catch((err) => {
  console.error('[prepare:core] Failed:', err)
  process.exit(1)
})
