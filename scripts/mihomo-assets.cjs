/**
 * Shared MetaCubeX/mihomo release metadata, pinned SHA-256 digests, and safe ZIP extractor
 * used by both `scripts/after-pack.cjs` (electron-builder packaging) and `scripts/download-core.mjs`.
 */

const { createHash } = require('node:crypto')
const { inflateRawSync } = require('node:zlib')

const MIHOMO_VERSION = 'v1.19.36'

/**
 * Official SHA-256 digests published by MetaCubeX/mihomo for `v1.19.36` release archives.
 */
const MIHOMO_ASSET_SHA256 = {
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

function getAsset(platform, arch) {
  const base = `https://github.com/MetaCubeX/mihomo/releases/download/${MIHOMO_VERSION}`
  let name
  let archive
  let exe
  if (platform === 'win32') {
    name =
      arch === 'arm64'
        ? `mihomo-windows-arm64-${MIHOMO_VERSION}.zip`
        : `mihomo-windows-amd64-compatible-${MIHOMO_VERSION}.zip`
    archive = 'zip'
    exe = 'mihomo.exe'
  } else if (platform === 'darwin') {
    name =
      arch === 'arm64'
        ? `mihomo-darwin-arm64-${MIHOMO_VERSION}.gz`
        : `mihomo-darwin-amd64-compatible-${MIHOMO_VERSION}.gz`
    archive = 'gz'
    exe = 'mihomo'
  } else {
    name =
      arch === 'arm64'
        ? `mihomo-linux-arm64-${MIHOMO_VERSION}.gz`
        : `mihomo-linux-amd64-compatible-${MIHOMO_VERSION}.gz`
    archive = 'gz'
    exe = 'mihomo'
  }
  return {
    name,
    url: `${base}/${name}`,
    archive,
    exe,
    sha256: MIHOMO_ASSET_SHA256[name]
  }
}

function verifyAssetSha256(buf, expectedSha256, assetName) {
  if (!expectedSha256) return
  const actual = createHash('sha256').update(buf).digest('hex')
  if (actual !== expectedSha256.toLowerCase()) {
    throw new Error(
      `SHA-256 verification failed for ${assetName}: expected ${expectedSha256}, got ${actual}`
    )
  }
}

function extractZipBinary(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw new Error('Invalid ZIP: buffer too short')
  }
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0 || eocd + 22 > buf.length) {
    throw new Error('Invalid ZIP: EOCD not found')
  }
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
    if (pos + 46 + nameLen + extraLen + commentLen > buf.length) {
      throw new Error('Invalid ZIP central directory entry bounds')
    }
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
    if (dataStart < localOffset + 30 || dataStart + compSize > buf.length) {
      throw new Error('Invalid ZIP entry payload bounds')
    }
    const comp = buf.subarray(dataStart, dataStart + compSize)
    if (method === 0) return Buffer.from(comp)
    if (method === 8) return inflateRawSync(comp)
    throw new Error(`Unsupported zip method: ${method}`)
  }
  throw new Error('No mihomo executable found in zip')
}

module.exports = {
  MIHOMO_VERSION,
  MIHOMO_ASSET_SHA256,
  getAsset,
  verifyAssetSha256,
  extractZipBinary
}
