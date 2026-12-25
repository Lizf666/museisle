import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AppStore, createDefaultSettings } from '../../src/main/store/appStore'

describe('AppStore theme defaults & one-time light theme migration', () => {
  const tempDirs: string[] = []

  function createTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'museisle-store-test-'))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('defaults fresh settings to light theme with migration marker set', () => {
    const defaults = createDefaultSettings()
    expect(defaults.theme).toBe('light')
    expect(defaults.themeDefaultMigratedV2).toBe(true)

    const store = new AppStore(createTempDir())
    const loaded = store.getSettings()
    expect(loaded.theme).toBe('light')
    expect(loaded.themeDefaultMigratedV2).toBe(true)
  })

  it('migrates legacy persisted v1 dark default to light once and respects later manual dark selection', async () => {
    const dir = createTempDir()
    const settingsPath = join(dir, 'settings.json')
    writeFileSync(settingsPath, JSON.stringify({ theme: 'dark', locale: 'zh-CN' }), 'utf8')

    const store = new AppStore(dir)
    // First read migrates legacy v1 'dark' -> 'light' and persists migration flag
    const first = store.getSettings()
    expect(first.theme).toBe('light')
    expect(first.themeDefaultMigratedV2).toBe(true)

    const persistedAfterMigration = JSON.parse(readFileSync(settingsPath, 'utf8')) as {
      theme: string
      themeDefaultMigratedV2?: boolean
    }
    expect(persistedAfterMigration.theme).toBe('light')
    expect(persistedAfterMigration.themeDefaultMigratedV2).toBe(true)

    // User manually switches back to dark later: must stay dark on subsequent reads
    await store.updateSettings({ theme: 'dark' })
    const second = store.getSettings()
    expect(second.theme).toBe('dark')
    expect(second.themeDefaultMigratedV2).toBe(true)
    // Legacy settings without isolation sharing/relay fields hydrate safely with defaults (unlimited = 0)
    expect(second.isolation.maxAccountsPerProxy).toBe(0)
    expect(second.unlimitedIpSharingMigratedV1).toBe(true)
    expect(second.isolation.relayProxyEnabled).toBe(false)
    expect(second.isolation.relayProxyUrl).toBe('')

    // Manual override to explicit cap (e.g. 2) is preserved across future reads
    await store.updateSettings({
      isolation: { ...second.isolation, maxAccountsPerProxy: 2 }
    })
    expect(store.getSettings().isolation.maxAccountsPerProxy).toBe(2)
  })

  it('migrates legacy persisted maxAccountsPerProxy cap to unlimited (0) once', () => {
    const dir = createTempDir()
    const settingsPath = join(dir, 'settings.json')
    writeFileSync(
      settingsPath,
      JSON.stringify({
        theme: 'light',
        themeDefaultMigratedV2: true,
        isolation: { maxAccountsPerProxy: 1 }
      }),
      'utf8'
    )

    const store = new AppStore(dir)
    const loaded = store.getSettings()
    expect(loaded.isolation.maxAccountsPerProxy).toBe(0)
    expect(loaded.unlimitedIpSharingMigratedV1).toBe(true)
  })

  it('allows unlimited accounts per proxy by default, enforces explicit cap when configured, and cascades quarantine', async () => {
    const store = new AppStore(createTempDir())
    const { added } = await store.addProxySlots([
      { label: 'JP-1', creds: { scheme: 'http', host: 'jp.proxy.test', port: 8080 } }
    ])
    const slot = added[0]
    expect(slot).toBeDefined()

    // Default (0 = unlimited) allows 4+ accounts on the same static proxy
    const a1 = await store.createAccount({ name: 'Muse 1', proxySlotId: slot!.id })
    const a2 = await store.createAccount({ name: 'Muse 2', proxySlotId: slot!.id })
    const a3 = await store.createAccount({ name: 'Muse 3', proxySlotId: slot!.id })
    const a4 = await store.createAccount({ name: 'Muse 4', proxySlotId: slot!.id })

    expect(a1.proxySlotId).toBe(slot!.id)
    expect(a2.proxySlotId).toBe(slot!.id)
    expect(a3.proxySlotId).toBe(slot!.id)
    expect(a4.proxySlotId).toBe(slot!.id)

    // When user explicitly configures a cap (3), further bindings on that slot are blocked
    const cur = store.getSettings()
    await store.updateSettings({ isolation: { ...cur.isolation, maxAccountsPerProxy: 3 } })
    await expect(
      store.createAccount({ name: 'Muse 5', proxySlotId: slot!.id })
    ).rejects.toThrow(/account limit \(4\/3\)/i)

    // Quarantining Muse 1 quarantines the shared slot and detaches all peer accounts
    const q = await store.quarantineAccount(a1.id, 'Checkpoint')
    expect(q.proxySlot?.status).toBe('quarantined')
    expect(q.affectedAccountIds.sort()).toEqual([a2.id, a3.id, a4.id].sort())
    expect(store.getAccount(a1.id)?.health).toBe('quarantined')
    expect(store.getAccount(a2.id)?.proxySlotId).toBeNull()
    expect(store.getAccount(a3.id)?.proxySlotId).toBeNull()
    expect(store.getAccount(a4.id)?.proxySlotId).toBeNull()
  })
})
