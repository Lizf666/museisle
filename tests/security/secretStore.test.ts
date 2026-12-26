import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LocalKeyCipher } from '../../src/main/security/localKeyCipher'
import type { SafeStorageLike } from '../../src/main/security/safeStorageGuard'
import { SecretStore } from '../../src/main/store/secretStore'

const tempDirs: string[] = []

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'museisle-secrets-'))
  tempDirs.push(dir)
  return dir
}

/** Reversible stand-in for the OS keychain that records every access. */
function makeKeychain(options: { denied?: boolean } = {}) {
  const access = vi.fn()
  const keychain: SafeStorageLike = {
    isAsyncEncryptionAvailable: async () => {
      access()
      return !options.denied
    },
    encryptStringAsync: async (value) => Buffer.from(`kc:${value}`, 'utf8'),
    decryptStringAsync: async (value) => {
      const text = value.toString('utf8')
      if (!text.startsWith('kc:')) throw new Error('not a keychain record')
      return { result: text.slice(3) }
    }
  }
  return { keychain, access }
}

function readRecords(dir: string): Record<string, { enc: string; scheme?: string }> {
  return JSON.parse(readFileSync(join(dir, 'secrets.enc.json'), 'utf8'))
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('SecretStore with a local key (macOS)', () => {
  it('saves and reads secrets without touching the keychain', async () => {
    const dir = makeDir()
    const { keychain, access } = makeKeychain()
    const store = new SecretStore({
      dataDir: dir,
      safeStorage: keychain,
      localKey: new LocalKeyCipher(dir)
    })
    await store.setSecret('proxy.a', '节点密码-1')

    const reopened = new SecretStore({
      dataDir: dir,
      safeStorage: keychain,
      localKey: new LocalKeyCipher(dir)
    })
    expect(await reopened.getSecret('proxy.a')).toBe('节点密码-1')
    expect(access).not.toHaveBeenCalled()
    expect(readFileSync(join(dir, 'secrets.enc.json'), 'utf8')).not.toContain('节点密码-1')
    if (process.platform !== 'win32') {
      expect(statSync(join(dir, 'secrets.key.json')).mode & 0o777).toBe(0o600)
    }
  })

  it('moves every old keychain record over on first use, then never asks again', async () => {
    const dir = makeDir()
    const old = new SecretStore({ dataDir: dir, safeStorage: makeKeychain().keychain })
    await old.setSecret('proxy.a', 'pw-a')
    await old.setSecret('proxy.b', 'pw-b')

    const upgraded = new SecretStore({
      dataDir: dir,
      safeStorage: makeKeychain().keychain,
      localKey: new LocalKeyCipher(dir)
    })
    expect(
      await Promise.all([upgraded.getSecret('proxy.a'), upgraded.getSecret('proxy.b')])
    ).toEqual(['pw-a', 'pw-b'])
    expect(Object.values(readRecords(dir)).map((r) => r.scheme)).toEqual(['local', 'local'])

    const { keychain, access } = makeKeychain({ denied: true })
    const nextVersion = new SecretStore({
      dataDir: dir,
      safeStorage: keychain,
      localKey: new LocalKeyCipher(dir)
    })
    expect(await nextVersion.getSecret('proxy.a')).toBe('pw-a')
    expect(await nextVersion.getSecret('proxy.b')).toBe('pw-b')
    expect(access).not.toHaveBeenCalled()
  })

  it('keeps old records when the keychain is denied, and still saves new ones', async () => {
    const dir = makeDir()
    await new SecretStore({ dataDir: dir, safeStorage: makeKeychain().keychain }).setSecret(
      'proxy.a',
      'pw-a'
    )
    const before = readRecords(dir)['proxy.a']

    const store = new SecretStore({
      dataDir: dir,
      safeStorage: makeKeychain({ denied: true }).keychain,
      localKey: new LocalKeyCipher(dir)
    })
    await expect(store.getSecret('proxy.a')).rejects.toThrow('请重新导入该节点')
    await store.setSecret('proxy.b', 'pw-b')
    expect(await store.getSecret('proxy.b')).toBe('pw-b')
    expect(readRecords(dir)['proxy.a']).toEqual(before)
  })

  it('does not lose other records when one old record is damaged', async () => {
    const dir = makeDir()
    await new SecretStore({ dataDir: dir, safeStorage: makeKeychain().keychain }).setSecret(
      'proxy.a',
      'pw-a'
    )
    const records = readRecords(dir)
    const damaged = { enc: Buffer.from('broken').toString('base64'), updatedAt: 1 }
    writeFileSync(
      join(dir, 'secrets.enc.json'),
      JSON.stringify({ 'proxy.bad': damaged, ...records })
    )

    const store = new SecretStore({
      dataDir: dir,
      safeStorage: makeKeychain().keychain,
      localKey: new LocalKeyCipher(dir)
    })
    expect(await store.getSecret('proxy.a')).toBe('pw-a')
    expect(readRecords(dir)['proxy.bad']).toEqual(damaged)
  })

  it('reports an unreadable secret instead of returning garbage when the key file is lost', async () => {
    const dir = makeDir()
    const { keychain } = makeKeychain()
    await new SecretStore({
      dataDir: dir,
      safeStorage: keychain,
      localKey: new LocalKeyCipher(dir)
    }).setSecret('proxy.a', 'pw-a')
    rmSync(join(dir, 'secrets.key.json'))

    const store = new SecretStore({
      dataDir: dir,
      safeStorage: keychain,
      localKey: new LocalKeyCipher(dir)
    })
    await expect(store.getSecret('proxy.a')).rejects.toThrow('无法解密')
    await store.setSecret('proxy.a', 'pw-new')
    expect(await store.getSecret('proxy.a')).toBe('pw-new')
  })
})

describe('SecretStore without a local key (Windows / Linux)', () => {
  it('keeps using safeStorage', async () => {
    const dir = makeDir()
    const { keychain, access } = makeKeychain()
    const store = new SecretStore({ dataDir: dir, safeStorage: keychain })
    await store.setSecret('proxy.a', 'pw-a')
    expect(access).toHaveBeenCalled()
    expect(readRecords(dir)['proxy.a']?.scheme).toBeUndefined()
    expect(
      await new SecretStore({ dataDir: dir, safeStorage: keychain }).getSecret('proxy.a')
    ).toBe('pw-a')
  })
})
