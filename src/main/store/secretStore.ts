/**
 * Encrypted secret store with atomic JSON persistence. Never falls back to plaintext storage.
 *
 * - Windows / Linux: Electron `safeStorage` (the Linux `basic_text` backend is rejected).
 * - macOS: a local key file (see `LocalKeyCipher`). Records written by older versions through the Keychain
 *   are re-encrypted together the first time one of them is needed, so macOS asks at most once more.
 */

import { join } from 'node:path'
import { createMutex } from '@shared/proxyPool'
import type { LocalKeyCipher } from '../security/localKeyCipher'
import {
  decryptWithSafeStorage,
  encryptWithSafeStorage,
  type SafeStorageLike
} from '../security/safeStorageGuard'
import { readJsonFile, writeJsonAtomic } from './jsonFile'

interface StoredSecretRecord {
  enc: string
  /** Set when `enc` was written with the local key file. Missing for `safeStorage` records. */
  scheme?: 'local'
  updatedAt: number
}

type SecretStoreFile = Record<string, StoredSecretRecord>

export class SecretUnreadableError extends Error {
  constructor(key: string, detail?: string) {
    super(
      `已保存的凭据无法解密，请重新导入该节点或重新填写密钥（${key}${detail ? `：${detail}` : ''}）`
    )
    this.name = 'SecretUnreadableError'
  }
}

function isSecretStoreFile(raw: unknown): raw is SecretStoreFile {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw)
}

export interface SecretStoreOptions {
  dataDir: string
  fileName?: string
  safeStorage: SafeStorageLike
  /** When set, secrets are encrypted with this key instead of `safeStorage`. */
  localKey?: LocalKeyCipher
}

export class SecretStore {
  private readonly filePath: string
  private readonly ss: SafeStorageLike
  private readonly localKey?: LocalKeyCipher
  private readonly withLock = createMutex()
  private readonly cache = new Map<string, { enc: string; value: string }>()

  constructor(options: SecretStoreOptions) {
    this.filePath = join(options.dataDir, options.fileName ?? 'secrets.enc.json')
    this.ss = options.safeStorage
    this.localKey = options.localKey
  }

  private async encryptRecord(plaintext: string): Promise<StoredSecretRecord> {
    if (this.localKey) {
      const enc = this.localKey.encrypt(plaintext).toString('base64')
      return { enc, scheme: 'local', updatedAt: Date.now() }
    }
    const encrypted = await encryptWithSafeStorage(this.ss, plaintext)
    return { enc: encrypted.toString('base64'), updatedAt: Date.now() }
  }

  private async decryptRecord(record: StoredSecretRecord): Promise<string> {
    const payload = Buffer.from(record.enc, 'base64')
    if (record.scheme !== 'local') return decryptWithSafeStorage(this.ss, payload)
    if (!this.localKey) throw new Error('该凭据由 macOS 版加密，无法在此系统读取')
    return this.localKey.decrypt(payload)
  }

  /** Move every remaining `safeStorage` record to the local key. Records that cannot be read are left as they are. */
  private async migrateToLocalKey(): Promise<void> {
    await this.withLock(async () => {
      const store = this.readAll()
      let migrated = 0
      for (const [key, record] of Object.entries(store)) {
        if (!record?.enc || record.scheme === 'local') continue
        try {
          const value = await this.decryptRecord(record)
          const next = await this.encryptRecord(value)
          store[key] = { ...next, updatedAt: record.updatedAt }
          this.cache.set(key, { enc: next.enc, value })
          migrated += 1
        } catch {
          // Unreadable record: keep it so the user can still recover it with an older version.
        }
      }
      if (migrated > 0) this.writeAll(store)
    })
  }

  private readAll(): SecretStoreFile {
    return readJsonFile<SecretStoreFile>(this.filePath, {}, isSecretStoreFile)
  }

  private writeAll(store: SecretStoreFile): void {
    writeJsonAtomic(this.filePath, store, 0o600)
  }

  hasSecret(key: string): boolean {
    const store = this.readAll()
    return Boolean(store[key]?.enc)
  }

  listKeys(): string[] {
    return Object.keys(this.readAll())
  }

  async getSecret(key: string): Promise<string | null> {
    const record = this.readAll()[key]
    if (!record?.enc) {
      this.cache.delete(key)
      return null
    }
    const cached = this.cache.get(key)
    if (cached && cached.enc === record.enc) {
      return cached.value
    }
    try {
      const plaintext = await this.decryptRecord(record)
      this.cache.set(key, { enc: record.enc, value: plaintext })
      if (this.localKey && record.scheme !== 'local') {
        await this.migrateToLocalKey().catch((err) => {
          console.warn('[MuseIsle] Could not move saved credentials to the local key:', err)
        })
      }
      return plaintext
    } catch (err) {
      throw new SecretUnreadableError(key, err instanceof Error ? err.message : String(err))
    }
  }

  async setSecret(key: string, plaintext: string): Promise<void> {
    await this.withLock(async () => {
      const record = await this.encryptRecord(plaintext)
      const store = this.readAll()
      store[key] = record
      this.writeAll(store)
      this.cache.set(key, { enc: record.enc, value: plaintext })
    })
  }

  async deleteSecret(key: string): Promise<void> {
    await this.withLock(async () => {
      const store = this.readAll()
      if (key in store) {
        delete store[key]
        this.writeAll(store)
      }
      this.cache.delete(key)
    })
  }

  async getJsonSecret<T>(key: string): Promise<T | null> {
    const raw = await this.getSecret(key)
    if (raw === null) return null
    try {
      return JSON.parse(raw) as T
    } catch (err) {
      throw new SecretUnreadableError(key, err instanceof Error ? err.message : String(err))
    }
  }

  async setJsonSecret(key: string, value: unknown): Promise<void> {
    await this.setSecret(key, JSON.stringify(value))
  }
}
