/**
 * Encrypted secret store backed by Electron `safeStorage` and atomic JSON persistence.
 * Never falls back to plaintext storage; rejects Linux `basic_text` backend.
 */

import { join } from 'node:path'
import { createMutex } from '@shared/proxyPool'
import {
  decryptWithSafeStorage,
  encryptWithSafeStorage,
  type SafeStorageLike
} from '../security/safeStorageGuard'
import { readJsonFile, writeJsonAtomic } from './jsonFile'

interface StoredSecretRecord {
  enc: string
  updatedAt: number
}

type SecretStoreFile = Record<string, StoredSecretRecord>

export class SecretUnreadableError extends Error {
  constructor(key: string, detail?: string) {
    super(
      `Encrypted secret "${key}" cannot be decrypted${detail ? `: ${detail}` : ''}. ` +
        'Unlock your OS keychain or re-save the credential.'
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
}

export class SecretStore {
  private readonly filePath: string
  private readonly ss: SafeStorageLike
  private readonly withLock = createMutex()
  private readonly cache = new Map<string, { enc: string; value: string }>()

  constructor(options: SecretStoreOptions) {
    this.filePath = join(options.dataDir, options.fileName ?? 'secrets.enc.json')
    this.ss = options.safeStorage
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
      const plaintext = await decryptWithSafeStorage(this.ss, Buffer.from(record.enc, 'base64'))
      this.cache.set(key, { enc: record.enc, value: plaintext })
      return plaintext
    } catch (err) {
      throw new SecretUnreadableError(key, err instanceof Error ? err.message : String(err))
    }
  }

  async setSecret(key: string, plaintext: string): Promise<void> {
    await this.withLock(async () => {
      const encrypted = await encryptWithSafeStorage(this.ss, plaintext)
      const enc = encrypted.toString('base64')
      const store = this.readAll()
      store[key] = { enc, updatedAt: Date.now() }
      this.writeAll(store)
      this.cache.set(key, { enc, value: plaintext })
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
