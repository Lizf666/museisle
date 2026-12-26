import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IsolationAlertEvent } from '../../src/shared/ipc'
import { DEFAULT_PROXY_POOL_ID, normalizeSlotPoolId } from '../../src/shared/proxyPool'
import { BLOCKING_PROXY_RULE } from '../../src/shared/proxyUrl'
import { LocalProxyBridgeManager } from '../../src/main/isolation/localProxyBridge'
import type { ProxyCoreManager } from '../../src/main/isolation/proxyCoreManager'
import type { WebContentsViewLike } from '../../src/main/isolation/runtimeProvider'
import { SubscriptionService } from '../../src/main/isolation/subscription/subscriptionService'
import { ElectronIsolatedRuntime } from '../../src/main/isolation/viewManager'
import { AppStore } from '../../src/main/store/appStore'
import { SecretStore } from '../../src/main/store/secretStore'

const BOUNDS = { x: 0, y: 0, width: 800, height: 600 }
const tempDirs: string[] = []

function makeTempDir(prefix = 'museisle-pools-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeMemorySecretStore(dir: string): SecretStore {
  return new SecretStore({
    dataDir: dir,
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (plain) => Buffer.from(`enc:${plain}`, 'utf8'),
      decryptString: (buf) => buf.toString('utf8').replace(/^enc:/, '')
    }
  })
}

function createMockElectronDeps() {
  const proxyRulesByPartition = new Map<string, string[]>()
  const loadedUrls: string[] = []

  return {
    proxyRulesByPartition,
    loadedUrls,
    deps: {
      fromPartition: (partition: string) =>
        ({
          webRequest: { onBeforeSendHeaders: () => undefined },
          setProxy: async (cfg: { proxyRules?: string; mode?: string }) => {
            const list = proxyRulesByPartition.get(partition) ?? []
            list.push(cfg.proxyRules ?? cfg.mode ?? '')
            proxyRulesByPartition.set(partition, list)
          },
          closeAllConnections: async () => undefined,
          clearStorageData: async () => undefined,
          clearCache: async () => undefined
        }) as never,
      createView: () => {
        let destroyed = false
        return {
          setBounds: () => undefined,
          setVisible: () => undefined,
          webContents: {
            id: loadedUrls.length + 1,
            isDestroyed: () => destroyed,
            close: () => {
              destroyed = true
            },
            loadURL: async (url: string) => {
              loadedUrls.push(url)
            },
            reload: () => undefined,
            getURL: () => loadedUrls.at(-1) ?? '',
            getTitle: () => 'Muse',
            setUserAgent: () => undefined,
            openDevTools: () => undefined,
            executeJavaScript: async () => undefined,
            send: () => undefined,
            setWindowOpenHandler: () => undefined,
            on: () => undefined
          }
        } as unknown as WebContentsViewLike
      }
    }
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('AppStore multi-proxy-pool CRUD, per-pool dedup, move & scoped auto-assign', () => {
  it('always provides an undeletable default pool and persists plain subscriptionUrl in proxy-pools.json', async () => {
    const dir = makeTempDir()
    const store = new AppStore(dir)

    const initialPools = store.listProxyPools()
    expect(initialPools).toHaveLength(1)
    expect(initialPools[0]?.id).toBe(DEFAULT_PROXY_POOL_ID)
    expect(initialPools[0]?.isDefault).toBe(true)
    expect(initialPools[0]?.autoFailover).toBe(false)

    await expect(store.deleteProxyPool(DEFAULT_PROXY_POOL_ID)).rejects.toThrow()

    const jpPool = await store.createProxyPool({
      name: 'JP 专线池',
      note: '主力号专用',
      subscriptionUrl: 'https://sub.example.invalid/jp.yaml',
      autoFailover: false
    })
    expect(jpPool.subscriptionUrl).toBe('https://sub.example.invalid/jp.yaml')
    expect(jpPool.autoFailover).toBe(false)

    // Verify subscriptionUrl is stored directly in local proxy-pools.json (editable without Keychain).
    const rawJson = readFileSync(join(dir, 'proxy-pools.json'), 'utf8')
    expect(rawJson).toContain('https://sub.example.invalid/jp.yaml')

    // User can edit the subscription URL and toggle autoFailover anytime.
    const updated = await store.updateProxyPool(jpPool.id, {
      subscriptionUrl: 'https://sub.example.invalid/jp-v2.yaml',
      autoFailover: true
    })
    expect(updated.subscriptionUrl).toBe('https://sub.example.invalid/jp-v2.yaml')
    expect(updated.autoFailover).toBe(true)

    // Clearing subscriptionUrl removes it cleanly.
    const cleared = await store.updateProxyPool(jpPool.id, { subscriptionUrl: null })
    expect(cleared.subscriptionUrl).toBeUndefined()
  })

  it('deduplicates slots per pool, moves slots between pools, and handles safe vs destructive pool deletion', async () => {
    const dir = makeTempDir()
    const store = new AppStore(dir)
    const poolA = await store.createProxyPool({ name: '池 A' })
    const poolB = await store.createProxyPool({ name: '池 B' })

    // Same endpoint in two different pools is allowed; duplicate within the same pool is skipped.
    const res1 = await store.addProxySlots([
      {
        poolId: poolA.id,
        creds: { scheme: 'socks5h', host: '203.0.113.1', port: 1080 },
        label: 'A-1'
      },
      {
        poolId: poolA.id,
        creds: { scheme: 'socks5h', host: '203.0.113.1', port: 1080 },
        label: 'A-dup'
      },
      {
        poolId: poolB.id,
        creds: { scheme: 'socks5h', host: '203.0.113.1', port: 1080 },
        label: 'B-1'
      },
      {
        poolId: poolB.id,
        creds: { scheme: 'socks5h', host: '203.0.113.2', port: 1080 },
        label: 'B-2'
      }
    ])
    expect(res1.added).toHaveLength(3)
    const slotA1 = res1.added[0]!
    const slotB1 = res1.added[1]!
    const slotB2 = res1.added[2]!

    // Move B-2 into poolA.
    await store.moveProxySlotsToPool([slotB2.id], poolA.id)
    expect(normalizeSlotPoolId(store.getProxySlot(slotB2.id)?.poolId)).toBe(poolA.id)

    // Bind an account to poolA (auto-picks slot in poolA).
    const accA = await store.createAccount({ name: 'Muse-A', proxyPoolId: poolA.id })
    expect(accA.proxyPoolId).toBe(poolA.id)
    expect([slotA1.id, slotB2.id]).toContain(accA.proxySlotId)

    // Safe delete poolA: moves slots back to pool_default and keeps account attached.
    const delA = await store.deleteProxyPool(poolA.id, { deleteSlots: false })
    expect(delA.removedSlots).toHaveLength(0)
    expect(normalizeSlotPoolId(store.getProxySlot(slotA1.id)?.poolId)).toBe(DEFAULT_PROXY_POOL_ID)
    expect(normalizeSlotPoolId(store.getProxySlot(slotB2.id)?.poolId)).toBe(DEFAULT_PROXY_POOL_ID)
    expect(store.getAccount(accA.id)?.proxyPoolId).toBe(DEFAULT_PROXY_POOL_ID)
    expect(store.getAccount(accA.id)?.proxySlotId).toBe(accA.proxySlotId)

    // Destructive delete poolB: removes B-1 and detaches bound account.
    const accB = await store.createAccount({ name: 'Muse-B', proxySlotId: slotB1.id })
    const delB = await store.deleteProxyPool(poolB.id, { deleteSlots: true })
    expect(delB.removedSlots.map((s) => s.id)).toEqual([slotB1.id])
    expect(delB.affectedAccountIds).toContain(accB.id)
    expect(store.getProxySlot(slotB1.id)).toBeUndefined()
    expect(store.getAccount(accB.id)?.proxySlotId).toBeNull()
  })

  it('scopes autoAssignProxyPool(poolId) strictly to the chosen pool and skips CN-leaked nodes', async () => {
    const dir = makeTempDir()
    const store = new AppStore(dir)
    await store.updateSettings({
      isolation: { ...store.getSettings().isolation, blockCnLeakedProxy: true }
    })

    const poolJp = await store.createProxyPool({ name: 'JP 池' })
    await store.addProxySlots([
      {
        poolId: DEFAULT_PROXY_POOL_ID,
        creds: { scheme: 'http', host: '203.0.113.10', port: 8080 },
        label: 'Default-Clean',
        lastCnLeakStatus: 'clean'
      },
      {
        poolId: poolJp.id,
        creds: { scheme: 'http', host: '203.0.113.20', port: 8080 },
        label: 'JP-Leaked',
        lastCnLeakStatus: 'cn_leaked'
      },
      {
        poolId: poolJp.id,
        creds: { scheme: 'http', host: '203.0.113.21', port: 8080 },
        label: 'JP-Clean',
        lastCnLeakStatus: 'clean'
      }
    ])

    const acc = await store.createAccount({ name: 'Unbound-1', proxySlotId: null })
    const res = await store.autoAssignProxyPool(poolJp.id)
    expect(res.assignedCount).toBe(1)

    const assignedSlot = store.getProxySlot(store.getAccount(acc.id)!.proxySlotId!)
    expect(assignedSlot?.label).toBe('JP-Clean')
    expect(normalizeSlotPoolId(assignedSlot?.poolId)).toBe(poolJp.id)
  })
})

describe('SubscriptionService multi-pool import & one-click pool sync', () => {
  it('binds subscription URL to a new pool on import and syncs updates without detaching active accounts', async () => {
    const dir = makeTempDir()
    const appStore = new AppStore(dir)
    const secretStore = makeMemorySecretStore(dir)
    const fakeCore = {
      stopSlotTunnel: vi.fn(async () => undefined),
      withTempListeners: vi.fn()
    } as unknown as ProxyCoreManager

    let remoteYaml = `
proxies:
  - name: JP-Alpha
    type: socks5
    server: 203.0.113.50
    port: 1080
    username: u1
    password: p1
  - name: JP-Beta
    type: socks5
    server: 203.0.113.51
    port: 1080
    username: u2
    password: p2
`
    const subUrl = 'https://mock-sub.example.invalid/feed.yaml'
    const fetchImpl = async (_proxyUrl: string | undefined, url: string) => {
      if (url === subUrl) {
        return new Response(remoteYaml, { status: 200 })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    }

    const service = new SubscriptionService({
      appStore,
      secretStore,
      coreManager: fakeCore,
      fetchImpl
    })
    const preview = await service.preview({ url: subUrl })
    expect(preview.supportedCount).toBe(2)

    const imported = await service.importSelected({
      sessionId: preview.sessionId,
      newPoolName: '订阅专用池',
      saveSubscriptionToPool: true,
      autoFailover: true
    })
    expect(imported.added).toBe(2)

    const createdPool = appStore.getProxyPool(imported.poolId)
    expect(createdPool?.name).toBe('订阅专用池')
    expect(createdPool?.subscriptionUrl).toBe(subUrl)
    expect(createdPool?.autoFailover).toBe(true)

    // Bind an account to JP-Alpha so we verify in-place update & non-pruning of bound nodes.
    const alphaSlot = appStore.listProxySlots().find((s) => s.label === 'JP-Alpha')!
    const betaSlot = appStore.listProxySlots().find((s) => s.label === 'JP-Beta')!
    const acc = await appStore.createAccount({ name: 'BoundMuse', proxySlotId: alphaSlot.id })

    // Remote subscription updates JP-Alpha's password/name, removes unbound JP-Beta, and adds JP-Gamma.
    remoteYaml = `
proxies:
  - name: JP-Alpha-Renamed
    type: socks5
    server: 203.0.113.50
    port: 1080
    username: u1
    password: p1-rotated
  - name: JP-Gamma
    type: socks5
    server: 203.0.113.52
    port: 1080
    username: u3
    password: p3
`

    const syncRes = await service.syncPoolSubscription(imported.poolId, {
      pruneUnboundRemoved: true,
      probeAfterSync: false
    })
    expect(syncRes.added).toBe(1)
    expect(syncRes.updated).toBe(1)
    expect(syncRes.removed).toBe(1)
    expect(syncRes.totalInPool).toBe(2)

    // Bound JP-Alpha stays assigned to the account with updated label and rotated password.
    const refreshedAlpha = appStore.getProxySlot(alphaSlot.id)!
    expect(refreshedAlpha.label).toBe('JP-Alpha-Renamed')
    expect(await secretStore.getSecret(refreshedAlpha.secretRef!)).toBe('p1-rotated')
    expect(appStore.getAccount(acc.id)?.proxySlotId).toBe(alphaSlot.id)

    // Unbound JP-Beta was pruned and its secret deleted; JP-Gamma was added.
    expect(appStore.getProxySlot(betaSlot.id)).toBeUndefined()
    expect(await secretStore.getSecret(betaSlot.secretRef!)).toBeNull()
    expect(appStore.listProxySlots().some((s) => s.label === 'JP-Gamma')).toBe(true)
    expect(appStore.getProxyPool(imported.poolId)?.lastSyncedAt).toBeTypeOf('number')
    expect(appStore.getProxyPool(imported.poolId)?.lastSyncSummary).toContain('新增 1')
  })
})

describe('ElectronIsolatedRuntime pool binding & optional non-CN auto-failover', () => {
  async function setupFailoverRuntime(opts: {
    poolAutoFailover: boolean
    accountAutoFailoverOverride?: boolean
    bindByPoolOnly?: boolean
    egressByHost: Record<
      string,
      {
        ok: boolean
        cnLeakStatus?: 'clean' | 'cn_leaked'
        igCountryCode?: string
        country?: string
        error?: string
      }
    >
  }) {
    const dir = makeTempDir('museisle-failover-test-')
    const store = new AppStore(dir)
    await store.updateSettings({
      isolation: {
        ...store.getSettings().isolation,
        preLaunchProxyCheck: true,
        blockCnLeakedProxy: true
      }
    })

    const targetPool = await store.createProxyPool({
      name: '主力池',
      autoFailover: opts.poolAutoFailover
    })
    const otherPool = await store.createProxyPool({ name: '其他池', autoFailover: true })

    const { added } = await store.addProxySlots([
      {
        poolId: targetPool.id,
        creds: { scheme: 'http', host: '198.51.100.1', port: 8080 },
        label: 'Node-1'
      },
      {
        poolId: targetPool.id,
        creds: { scheme: 'http', host: '198.51.100.2', port: 8080 },
        label: 'Node-2'
      },
      {
        poolId: targetPool.id,
        creds: { scheme: 'http', host: '198.51.100.3', port: 8080 },
        label: 'Node-3'
      },
      {
        poolId: otherPool.id,
        creds: { scheme: 'http', host: '198.51.100.9', port: 8080 },
        label: 'Other-Clean'
      }
    ])
    const [slot1, slot2, slot3] = added as [(typeof added)[0], (typeof added)[0], (typeof added)[0]]

    const account = await store.createAccount({
      name: 'FailoverMuse',
      strictProxyOnly: true,
      ...(opts.bindByPoolOnly
        ? { proxyPoolId: targetPool.id, proxySlotId: null }
        : { proxySlotId: slot1.id }),
      ...(opts.accountAutoFailoverOverride !== undefined
        ? { autoFailoverInPool: opts.accountAutoFailoverOverride }
        : {})
    })

    const mockElectron = createMockElectronDeps()
    const bridgeManager = new LocalProxyBridgeManager()
    vi.spyOn(bridgeManager, 'start').mockResolvedValue('http://127.0.0.1:51234')
    vi.spyOn(bridgeManager, 'stop').mockResolvedValue()

    const alerts: IsolationAlertEvent[] = []
    const probedHosts: string[] = []
    const runtime = new ElectronIsolatedRuntime({
      store,
      bridgeManager,
      electronDeps: mockElectron.deps,
      resolveProxyUrl: async (_acc, slot) =>
        slot ? `http://${slot.host}:${slot.port}` : undefined,
      verifyEgress: async ({ proxyUrl }) => {
        const host = proxyUrl ? new URL(proxyUrl).hostname : ''
        probedHosts.push(host)
        const rule = opts.egressByHost[host] ?? { ok: false, error: 'unreachable' }
        if (!rule.ok || rule.cnLeakStatus === 'cn_leaked') {
          return {
            ok: false,
            cnLeakBlocked: rule.cnLeakStatus === 'cn_leaked',
            probe: {
              ok: rule.ok,
              exitIp: host,
              country: rule.country ?? 'JP',
              cnLeakStatus: rule.cnLeakStatus,
              igCountryCode: rule.igCountryCode,
              checkedAt: Date.now()
            },
            collision: { ok: false, reason: 'probe_failed' },
            error:
              rule.cnLeakStatus === 'cn_leaked'
                ? '节点已送中 (IG: CN)'
                : (rule.error ?? 'probe failed')
          }
        }
        return {
          ok: true,
          probe: {
            ok: true,
            exitIp: host,
            country: rule.country ?? 'JP',
            cnLeakStatus: rule.cnLeakStatus ?? 'clean',
            igCountryCode: rule.igCountryCode ?? 'JP',
            latencyMs: 42,
            checkedAt: Date.now()
          },
          collision: { ok: true }
        }
      },
      onIsolationAlert: (alert) => alerts.push(alert)
    })

    return {
      store,
      runtime,
      account,
      targetPool,
      slot1,
      slot2,
      slot3,
      alerts,
      probedHosts,
      mockElectron
    }
  }

  it('stays strictly Fail-Closed without switching slots when autoFailover is OFF (default)', async () => {
    const ctx = await setupFailoverRuntime({
      poolAutoFailover: false,
      egressByHost: {
        '198.51.100.1': { ok: true, cnLeakStatus: 'cn_leaked', igCountryCode: 'CN' },
        '198.51.100.2': { ok: true, cnLeakStatus: 'clean', igCountryCode: 'JP' },
        '198.51.100.3': { ok: true, cnLeakStatus: 'clean', igCountryCode: 'JP' }
      }
    })

    const snap = await ctx.runtime.activateAccount(ctx.account.id, BOUNDS)
    expect(snap.liveState).toBe('blocked')
    expect(snap.network.proxyStatus).toBe('blocked_fail_closed')
    expect(ctx.probedHosts).toEqual(['198.51.100.1'])
    expect(ctx.store.getAccount(ctx.account.id)?.proxySlotId).toBe(ctx.slot1.id)
    expect(ctx.alerts.some((a) => a.code === 'cn_leak_blocked')).toBe(true)
    expect(ctx.alerts.some((a) => a.code === 'proxy_failover_switched')).toBe(false)
  })

  it('skips dead & CN-leaked nodes and automatically switches to the next clean node in the same pool when autoFailover is ON', async () => {
    const ctx = await setupFailoverRuntime({
      poolAutoFailover: true,
      egressByHost: {
        '198.51.100.1': { ok: false, error: 'timeout' },
        '198.51.100.2': { ok: true, cnLeakStatus: 'cn_leaked', igCountryCode: 'CN' },
        '198.51.100.3': { ok: true, cnLeakStatus: 'clean', igCountryCode: 'JP', country: 'JP' }
      }
    })

    const snap = await ctx.runtime.activateAccount(ctx.account.id, BOUNDS)
    expect(snap.network.proxyStatus).toBe('connected')
    expect(snap.network.proxySlotId).toBe(ctx.slot3.id)
    expect(snap.network.proxyPoolId).toBe(ctx.targetPool.id)
    expect(snap.network.proxyPoolName).toBe('主力池')
    expect(snap.network.verifiedExitIp).toBe('198.51.100.3')
    expect(ctx.probedHosts).toEqual(['198.51.100.1', '198.51.100.2', '198.51.100.3'])
    // CN-leaked result from slot2 was persisted so future picks skip it immediately.
    expect(ctx.store.getProxySlot(ctx.slot2.id)?.lastCnLeakStatus).toBe('cn_leaked')
    expect(ctx.alerts.some((a) => a.code === 'proxy_failover_switched')).toBe(true)
  })

  it('never crosses into another pool and remains strictly Fail-Closed when all nodes in the pool fail or leak CN', async () => {
    const ctx = await setupFailoverRuntime({
      poolAutoFailover: true,
      egressByHost: {
        '198.51.100.1': { ok: false, error: 'dead 1' },
        '198.51.100.2': { ok: true, cnLeakStatus: 'cn_leaked', igCountryCode: 'CN' },
        '198.51.100.3': { ok: false, error: 'dead 3' },
        '198.51.100.9': { ok: true, cnLeakStatus: 'clean', igCountryCode: 'US' } // belongs to otherPool!
      }
    })

    const snap = await ctx.runtime.activateAccount(ctx.account.id, BOUNDS)
    expect(snap.liveState).toBe('blocked')
    expect(snap.network.proxyStatus).toBe('blocked_fail_closed')
    expect(ctx.probedHosts).not.toContain('198.51.100.9')
    const rules = ctx.mockElectron.proxyRulesByPartition.get(`persist:muse-${ctx.account.id}`) ?? []
    expect(rules.at(-1)).toBe(BLOCKING_PROXY_RULE)
  })

  it('respects per-account autoFailoverInPool override (both enabling on OFF pool and disabling on ON pool)', async () => {
    // Pool OFF, account override ON -> switches to clean Node-2.
    const ctxOn = await setupFailoverRuntime({
      poolAutoFailover: false,
      accountAutoFailoverOverride: true,
      egressByHost: {
        '198.51.100.1': { ok: false, error: 'down' },
        '198.51.100.2': { ok: true, cnLeakStatus: 'clean', igCountryCode: 'JP' }
      }
    })
    const snapOn = await ctxOn.runtime.activateAccount(ctxOn.account.id, BOUNDS)
    expect(snapOn.network.proxyStatus).toBe('connected')
    expect(snapOn.network.proxySlotId).toBe(ctxOn.slot2.id)

    // Pool ON, account override OFF -> stays strictly Fail-Closed on Node-1.
    const ctxOff = await setupFailoverRuntime({
      poolAutoFailover: true,
      accountAutoFailoverOverride: false,
      egressByHost: {
        '198.51.100.1': { ok: false, error: 'down' },
        '198.51.100.2': { ok: true, cnLeakStatus: 'clean', igCountryCode: 'JP' }
      }
    })
    const snapOff = await ctxOff.runtime.activateAccount(ctxOff.account.id, BOUNDS)
    expect(snapOff.liveState).toBe('blocked')
    expect(snapOff.network.proxySlotId).toBe(ctxOff.slot1.id)
  })

  it('recovers from a mid-session core tunnel crash onto the next clean node when autoFailover is ON', async () => {
    const dir = makeTempDir('museisle-crash-failover-')
    const store = new AppStore(dir)
    const secretStore = makeMemorySecretStore(dir)
    await store.updateSettings({
      isolation: {
        ...store.getSettings().isolation,
        preLaunchProxyCheck: true,
        blockCnLeakedProxy: true
      }
    })

    const pool = await store.createProxyPool({ name: '核心池', autoFailover: true })
    const { added } = await store.addProxySlots([
      {
        poolId: pool.id,
        creds: { scheme: 'socks5h', host: '203.0.113.80', port: 443, password: 'core' },
        label: 'Core-1',
        protocol: 'vless',
        coreManaged: true,
        secretRef: 'proxy.core1'
      },
      {
        poolId: pool.id,
        creds: { scheme: 'socks5h', host: '203.0.113.81', port: 443, password: 'core' },
        label: 'Core-2',
        protocol: 'vless',
        coreManaged: true,
        secretRef: 'proxy.core2'
      }
    ])
    await secretStore.setSecret(
      'proxy.core1',
      JSON.stringify({ coreNode: { name: 'c1', type: 'vless', server: '203.0.113.80', port: 443 } })
    )
    await secretStore.setSecret(
      'proxy.core2',
      JSON.stringify({ coreNode: { name: 'c2', type: 'vless', server: '203.0.113.81', port: 443 } })
    )
    const [slot1, slot2] = added as [(typeof added)[0], (typeof added)[0]]

    const acc = await store.createAccount({ name: 'CoreMuse', proxySlotId: slot1.id })

    let crashCallback: ((slotId: string, err: Error) => void) | undefined
    const fakeCore = {
      resolveCoreBinary: () => ({ binaryPath: '/mock/mihomo', source: 'bundled' }),
      ensureSlotTunnel: vi.fn(
        async (
          slotId: string,
          _node: unknown,
          opts?: { onTunnelError?: (id: string, err: Error) => void }
        ) => {
          if (opts?.onTunnelError) crashCallback = opts.onTunnelError
          return {
            localUrl: slotId === slot1.id ? 'http://127.0.0.1:41001' : 'http://127.0.0.1:41002'
          }
        }
      ),
      getSlotTunnelRoute: () => undefined,
      stopSlotTunnel: vi.fn(async () => undefined),
      closeAll: vi.fn(async () => undefined)
    } as unknown as ProxyCoreManager

    const mockElectron = createMockElectronDeps()
    const bridgeManager = new LocalProxyBridgeManager()
    vi.spyOn(bridgeManager, 'start').mockResolvedValue('http://127.0.0.1:52001')
    vi.spyOn(bridgeManager, 'stop').mockResolvedValue()

    const alerts: IsolationAlertEvent[] = []
    const runtime = new ElectronIsolatedRuntime({
      store,
      secretStore,
      coreManager: fakeCore,
      bridgeManager,
      electronDeps: mockElectron.deps,
      verifyEgress: async ({ proxyUrl }) => ({
        ok: true,
        probe: {
          ok: true,
          exitIp: proxyUrl?.endsWith('41001') ? '203.0.113.80' : '203.0.113.81',
          country: 'JP',
          cnLeakStatus: 'clean',
          igCountryCode: 'JP',
          latencyMs: 35,
          checkedAt: Date.now()
        },
        collision: { ok: true }
      }),
      onIsolationAlert: (alert) => alerts.push(alert)
    })

    const initial = await runtime.activateAccount(acc.id, BOUNDS)
    expect(initial.network.proxyStatus).toBe('connected')
    expect(initial.network.proxySlotId).toBe(slot1.id)
    expect(crashCallback).toBeDefined()

    // Trigger core tunnel crash on slot1.
    crashCallback!(slot1.id, new Error('mihomo process exited unexpectedly'))
    await vi.waitFor(() => {
      expect(runtime.getAccountRuntimeSnapshot(acc.id).network.proxySlotId).toBe(slot2.id)
      expect(runtime.getAccountRuntimeSnapshot(acc.id).network.proxyStatus).toBe('connected')
    })

    // Immediate Fail-Closed fired first, followed by automatic failover recovery to slot2.
    expect(alerts.some((a) => a.code === 'proxy_fail_closed')).toBe(true)
    expect(alerts.some((a) => a.code === 'proxy_failover_switched')).toBe(true)
  })

  it('auto-picks the best non-CN slot from the bound pool on launch when an account was bound to an empty pool first', async () => {
    const dir = makeTempDir('museisle-lazy-pool-')
    const store = new AppStore(dir)
    const pool = await store.createProxyPool({ name: '延迟填充池' })
    const acc = await store.createAccount({
      name: 'LazyPoolMuse',
      proxyPoolId: pool.id,
      strictProxyOnly: true
    })
    expect(acc.proxyPoolId).toBe(pool.id)
    expect(acc.proxySlotId).toBeNull()

    // Slots arrive later (e.g. after syncing subscription), one CN-leaked and one clean.
    const { added } = await store.addProxySlots([
      {
        poolId: pool.id,
        creds: { scheme: 'http', host: '198.51.100.41', port: 8080 },
        label: 'Leaked-Later',
        lastCnLeakStatus: 'cn_leaked'
      },
      {
        poolId: pool.id,
        creds: { scheme: 'http', host: '198.51.100.42', port: 8080 },
        label: 'Clean-Later',
        lastCnLeakStatus: 'clean'
      }
    ])
    const cleanSlot = added[1]!

    const mockElectron = createMockElectronDeps()
    const bridgeManager = new LocalProxyBridgeManager()
    vi.spyOn(bridgeManager, 'start').mockResolvedValue('http://127.0.0.1:52099')
    vi.spyOn(bridgeManager, 'stop').mockResolvedValue()

    const runtime = new ElectronIsolatedRuntime({
      store,
      bridgeManager,
      electronDeps: mockElectron.deps,
      resolveProxyUrl: async (_a, slot) => (slot ? `http://${slot.host}:${slot.port}` : undefined),
      verifyEgress: async ({ proxyUrl }) => ({
        ok: true,
        probe: {
          ok: true,
          exitIp: proxyUrl ? new URL(proxyUrl).hostname : '198.51.100.42',
          country: 'JP',
          cnLeakStatus: 'clean',
          igCountryCode: 'JP',
          checkedAt: Date.now()
        },
        collision: { ok: true }
      })
    })

    const snap = await runtime.activateAccount(acc.id, BOUNDS)
    expect(snap.network.proxyStatus).toBe('connected')
    expect(snap.network.proxySlotId).toBe(cleanSlot.id)
    expect(snap.network.proxyPoolId).toBe(pool.id)
    expect(snap.network.proxyPoolName).toBe('延迟填充池')
  })
})
