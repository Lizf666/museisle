/**
 * AES-256-GCM encryption with a random key kept in the app's own data folder.
 *
 * Used on macOS instead of `safeStorage`: MuseIsle has no Apple Developer ID, so macOS treats every new
 * version as a different app and asks for the login password again before it hands out the Keychain key.
 *
 * Trade-off: this keeps credentials out of plaintext files, but a program that can read the whole data
 * folder can also read the key. Account cookies in the same folder have the same exposure.
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { readJsonFile, writeJsonAtomic } from '../store/jsonFile'

const KEY_BYTES = 32
const IV_BYTES = 12
const TAG_BYTES = 16

interface LocalKeyFile {
  key: string
  createdAt: number
}

function isLocalKeyFile(raw: unknown): raw is LocalKeyFile {
  if (!raw || typeof raw !== 'object') return false
  const key = (raw as Partial<LocalKeyFile>).key
  return typeof key === 'string' && Buffer.from(key, 'base64').length === KEY_BYTES
}

export class LocalKeyCipher {
  private readonly keyPath: string
  private key: Buffer | null = null

  constructor(dataDir: string, fileName = 'secrets.key.json') {
    this.keyPath = join(dataDir, fileName)
  }

  private loadKey(): Buffer | null {
    if (!this.key) {
      const file = readJsonFile<LocalKeyFile | null>(this.keyPath, null, isLocalKeyFile)
      this.key = file ? Buffer.from(file.key, 'base64') : null
    }
    return this.key
  }

  private loadOrCreateKey(): Buffer {
    const existing = this.loadKey()
    if (existing) return existing
    const key = randomBytes(KEY_BYTES)
    writeJsonAtomic(this.keyPath, { key: key.toString('base64'), createdAt: Date.now() }, 0o600)
    this.key = key
    return key
  }

  encrypt(plaintext: string): Buffer {
    const iv = randomBytes(IV_BYTES)
    const cipher = createCipheriv('aes-256-gcm', this.loadOrCreateKey(), iv)
    const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), body])
  }

  decrypt(payload: Buffer): string {
    const key = this.loadKey()
    if (!key) throw new Error('本机密钥文件不存在')
    const decipher = createDecipheriv('aes-256-gcm', key, payload.subarray(0, IV_BYTES), {
      authTagLength: TAG_BYTES
    })
    decipher.setAuthTag(payload.subarray(IV_BYTES, IV_BYTES + TAG_BYTES))
    return Buffer.concat([
      decipher.update(payload.subarray(IV_BYTES + TAG_BYTES)),
      decipher.final()
    ]).toString('utf8')
  }
}
