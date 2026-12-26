import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IsolationAlertEvent } from '../../src/shared/ipc'
import type { ProxySlot } from '../../src/shared/types'
import { BLOCKING_PROXY_RULE } from '../../src/shared/proxyUrl'
import { readCoreDialError, trackCoreDialErrors } from '../../src/main/isolation/coreDialErrors'
import { LocalProxyBridgeManager } from '../../src/main/isolation/localProxyBridge'
import type { ProxyCoreManager } from '../../src/main/isolation/proxyCoreManager'
import {
  checkProxyReachable,
  NODE_CONNECT_TIMEOUT_MS,
  probeProxyUrl,
  verifyAccountEgress
} from '../../src/main/isolation/proxyHealthCheck'
import type { WebContentsViewLike } from '../../src/main/isolation/runtimeProvider'
import { SubscriptionService } from '../../src/main/isolation/subscription/subscriptionService'
import { ElectronIsolatedRuntime } from '../../src/main/isolation/viewManager'
import { AppStore } from '../../src/main/store/appStore'
import { SecretStore } from '../../src/main/store/secretStore'

const BOUNDS = { x: 0, y: 0, width: 800, height: 600 }
const SUB_URL = 'https://sub.example.invalid/feed.yaml'
const tempDirs: string[] = []

function makeStores() {
  const dir = mkdtempSync(join(tmpdir(), 'museisle-pool-resilience-'))
  tempDirs.push(dir)
  const secretStore = new SecretStore({
    dataDir: dir,
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (plain) => Buffer.from(plain, 'utf8'),
      decryptString: (buf) => buf.toString('utf8')
    }
  })
  return { store: new AppStore(dir), secretStore }
}

function makeElectron() {
  const proxyRules: string[] = []
  const loadedUrls: string[] = []
  const counters = { views: 0, reloads: 0 }
  const handlers = new Map<string, (...args: unknown[]) => void>()
  const deps = {
    fromPartition: () =>
      ({
        webRequest: { onBeforeSendHeaders: () => undefined },
        setProxy: async (cfg: { proxyRules?: string; mode?: string }) => {
          proxyRules.push(cfg.proxyRules ?? cfg.mode ?? '')
        },
        closeAllConnections: async () => undefined,
        clearStorageData: async () => undefined,
        clearCache: async () => undefined
      }) as never,
    createView: () => {
      counters.views += 1
      let destroyed = false
      let url = ''
      return {
        setBounds: () => undefined,
        setVisible: () => undefined,
        webContents: {
          id: counters.views,
          isDestroyed: () => destroyed,
          close: () => {
            destroyed = true
          },
          loadURL: async (next: string) => {
            url = next
            loadedUrls.push(next)
          },
          reload: () => {
            counters.reloads += 1
          },
          getURL: () => url,
          getTitle: () => 'Muse',
          setUserAgent: () => undefined,
          openDevTools: () => undefined,
          executeJavaScript: async () => undefined,
          send: () => undefined,
          setWindowOpenHandler: () => undefined,
          on: (event: string, handler: (...args: unknown[]) => void) => handlers.set(event, handler)
        }
      } as unknown as WebContentsViewLike
    }
  }
  /** Fire a WebContents event of the most recently created view. */
  const emit = (event: string, ...args: unknown[]): void => handlers.get(event)?.({}, ...args)
  return { deps, proxyRules, loadedUrls, counters, emit }
}

/** Runtime over HTTP nodes `N1..Nn`; a node answers only while its host is in `alive`. */
async function makeRuntime(opts: {
  nodes: number
  failover?: boolean
  alive?: number[]
  leaked?: number[]
}) {
  const { store, secretStore } = makeStores()
  await store.updateSettings({
    isolation: {
      ...store.getSettings().isolation,
      preLaunchProxyCheck: true,
      blockCnLeakedProxy: true
    }
  })
  const pool = await store.createProxyPool({ name: '主力池', autoFailover: Boolean(opts.failover) })
  const { added } = await store.addProxySlots(
    Array.from({ length: opts.nodes }, (_, i) => ({
      poolId: pool.id,
      creds: { scheme: 'http' as const, host: `198.51.100.${i + 1}`, port: 8080 },
      label: `N${i + 1}`
    }))
  )
  const hostOf = (n: number): string => `198.51.100.${n}`
  const alive = new Set((opts.alive ?? []).map(hostOf))
  const leaked = new Set((opts.leaked ?? []).map(hostOf))
  const electron = makeElectron()
  const bridgeManager = new LocalProxyBridgeManager()
  vi.spyOn(bridgeManager, 'start').mockResolvedValue('http://127.0.0.1:51234')
  vi.spyOn(bridgeManager, 'stop').mockResolvedValue()
  const alerts: IsolationAlertEvent[] = []
  const verified: string[] = []
  const runtime = new ElectronIsolatedRuntime({
    store,
    secretStore,
    bridgeManager,
    electronDeps: electron.deps,
    resolveProxyUrl: async (_account, slot) =>
      slot ? `http://${slot.host}:${slot.port}` : undefined,
    checkNodeReachable: async ({ proxyUrl }) =>
      alive.has(new URL(proxyUrl).hostname) ? { ok: true } : { ok: false, error: 'timed out' },
    verifyEgress: async ({ proxyUrl }) => {
      const host = proxyUrl ? new URL(proxyUrl).hostname : ''
      verified.push(host)
      const checkedAt = Date.now()
      if (!alive.has(host)) {
        return {
          ok: false,
          probe: { ok: false, checkedAt, error: 'timed out' },
          collision: { ok: false, reason: 'probe_failed' },
          error: 'timed out'
        }
      }
      const cnLeakStatus = leaked.has(host) ? ('cn_leaked' as const) : ('clean' as const)
      const probe = {
        ok: true,
        exitIp: host,
        country: 'JP',
        cnLeakStatus,
        latencyMs: 40,
        checkedAt
      }
      return leaked.has(host)
        ? {
            ok: false,
            cnLeakBlocked: true,
            probe,
            collision: { ok: false, reason: 'probe_failed' },
            error: '送中'
          }
        : { ok: true, probe, collision: { ok: true } }
    },
    onIsolationAlert: (alert) => alerts.push(alert)
  })
  const boundLabel = (accountId: string): string | undefined => {
    const slotId = store.getAccount(accountId)?.proxySlotId
    return slotId ? store.getProxySlot(slotId)?.label : undefined
  }
  const setAlive = (...nodes: number[]): void => {
    alive.clear()
    for (const n of nodes) alive.add(hostOf(n))
  }
  /** Run health checks as if every check were due, including the failover back-off. */
  let elapsedMs = 0
  const healthTicks = async (count: number): Promise<void> => {
    const base = Date.now()
    const clock = vi.spyOn(Date, 'now')
    for (let i = 0; i < count; i += 1) {
      elapsedMs += 10 * 60_000
      clock.mockReturnValue(base + elapsedMs)
      await runtime.checkNodeHealth()
    }
    clock.mockRestore()
  }
  return {
    store,
    runtime,
    pool,
    slots: added,
    electron,
    alerts,
    verified,
    boundLabel,
    setAlive,
    healthTicks
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('pool-bound accounts never fall back to the host network', () => {
  it('blocks a non-strict account whose pool is empty', async () => {
    const t = await makeRuntime({ nodes: 0 })
    const acc = await t.store.createAccount({
      name: 'A',
      proxyPoolId: t.pool.id,
      strictProxyOnly: false
    })
    expect(t.runtime.getAccountRuntimeSnapshot(acc.id).network.proxyStatus).toBe('standby')

    const snap = await t.runtime.activateAccount(acc.id, BOUNDS)
    expect(snap.network.proxyStatus).toBe('blocked_fail_closed')
    expect(t.electron.proxyRules).not.toContain('direct')
    expect(t.electron.loadedUrls).toEqual([])
  })

  it('blocks a non-strict account after its only node is quarantined', async () => {
    const t = await makeRuntime({ nodes: 1, alive: [1] })
    const acc = await t.store.createAccount({
      name: 'A',
      proxyPoolId: t.pool.id,
      strictProxyOnly: false
    })
    expect((await t.runtime.activateAccount(acc.id, BOUNDS)).network.proxyStatus).toBe('connected')

    await t.store.quarantineProxySlot(t.slots[0]!.id, 'flagged')
    const snap = await t.runtime.activateAccount(acc.id, BOUNDS)
    expect(snap.network.proxyStatus).toBe('blocked_fail_closed')
    expect(t.electron.proxyRules.at(-1)).toBe(BLOCKING_PROXY_RULE)
    expect(t.electron.proxyRules).not.toContain('direct')
  })

  it('still allows direct egress when strict mode is off and no pool is bound', async () => {
    const t = await makeRuntime({ nodes: 0 })
    const acc = await t.store.createAccount({ name: 'A', strictProxyOnly: false })
    expect((await t.runtime.activateAccount(acc.id, BOUNDS)).network.proxyStatus).toBe('direct')
  })
})

describe('a node dying while the account is open', () => {
  it('moves the account to the next working node when auto-failover is on', async () => {
    const t = await makeRuntime({ nodes: 3, failover: true, alive: [1, 2, 3] })
    const acc = await t.store.createAccount({ name: 'A', proxySlotId: t.slots[0]!.id })
    await t.runtime.activateAccount(acc.id, BOUNDS)

    t.setAlive(3)
    await t.healthTicks(1)
    expect(t.boundLabel(acc.id)).toBe('N1') // one miss is not enough
    await t.healthTicks(1)

    expect(t.boundLabel(acc.id)).toBe('N3')
    const net = t.runtime.getAccountRuntimeSnapshot(acc.id).network
    expect(net.proxyStatus).toBe('connected')
    expect(net.nodeUnreachable).toBeUndefined()
    expect(t.alerts.map((a) => a.code)).toEqual(['proxy_failover_switched'])
    expect(t.electron.proxyRules).not.toContain('direct')
    expect(t.electron.counters.views).toBe(1) // the open page is kept
    expect(t.store.getProxySlot(t.slots[1]!.id)?.lastError).toBeTruthy()
  })

  it('keeps node, page and failure history untouched while the host itself is offline', async () => {
    const t = await makeRuntime({ nodes: 3, failover: true, alive: [1, 2, 3] })
    const acc = await t.store.createAccount({ name: 'A', proxySlotId: t.slots[0]!.id })
    await t.runtime.activateAccount(acc.id, BOUNDS)
    const rulesBefore = t.electron.proxyRules.length

    t.setAlive()
    await t.healthTicks(4)
    expect(t.boundLabel(acc.id)).toBe('N1')
    expect(t.runtime.getAccountRuntimeSnapshot(acc.id).network.nodeUnreachable?.message).toContain(
      '超时'
    )
    expect(t.alerts.map((a) => a.code)).toEqual(['proxy_node_unreachable']) // reported once
    expect(t.store.listProxySlots().every((s) => !s.lastError)).toBe(true)
    expect(t.electron.proxyRules).toHaveLength(rulesBefore)

    t.setAlive(1, 2, 3)
    await t.healthTicks(1)
    const net = t.runtime.getAccountRuntimeSnapshot(acc.id).network
    expect(net.nodeUnreachable).toBeUndefined()
    expect(net.proxyStatus).toBe('connected')
    expect(t.boundLabel(acc.id)).toBe('N1')
  })

  it('only reports the dead node when auto-failover is off, and reload re-verifies it', async () => {
    const t = await makeRuntime({ nodes: 2, alive: [1, 2] })
    const acc = await t.store.createAccount({ name: 'A', proxySlotId: t.slots[0]!.id })
    await t.runtime.activateAccount(acc.id, BOUNDS)

    t.setAlive(2)
    await t.healthTicks(3)
    expect(t.boundLabel(acc.id)).toBe('N1')
    expect(t.alerts.map((a) => a.code)).toEqual(['proxy_node_unreachable'])

    await t.runtime.reloadAccount(acc.id)
    expect(t.runtime.getAccountRuntimeSnapshot(acc.id).network.proxyStatus).toBe(
      'blocked_fail_closed'
    )
    expect(t.boundLabel(acc.id)).toBe('N1')
  })

  it('ends blocked on the original node when every reachable replacement is CN-leaked', async () => {
    const t = await makeRuntime({ nodes: 3, failover: true, alive: [1, 2, 3], leaked: [2, 3] })
    const acc = await t.store.createAccount({ name: 'A', proxySlotId: t.slots[0]!.id })
    await t.runtime.activateAccount(acc.id, BOUNDS)

    t.setAlive(2, 3)
    await t.healthTicks(2)
    expect(t.runtime.getAccountRuntimeSnapshot(acc.id).network.proxyStatus).toBe(
      'blocked_fail_closed'
    )
    expect(t.boundLabel(acc.id)).toBe('N1')
    expect(t.electron.proxyRules.at(-1)).toBe(BLOCKING_PROXY_RULE)
  })
})

describe('failures are visible while an account is open', () => {
  const failPage = (t: Awaited<ReturnType<typeof makeRuntime>>): void =>
    t.electron.emit('did-fail-load', -100, 'ERR_CONNECTION_CLOSED', 'https://muse.ai/', true)

  it('reports a dead node after the page fails and a single check confirms it', async () => {
    const t = await makeRuntime({ nodes: 1, alive: [1] })
    const acc = await t.store.createAccount({ name: 'A', proxySlotId: t.slots[0]!.id })
    await t.runtime.activateAccount(acc.id, BOUNDS)

    t.setAlive()
    failPage(t)
    const network = () => t.runtime.getAccountRuntimeSnapshot(acc.id).network
    expect(network().pageLoadError).toEqual({ message: 'ERR_CONNECTION_CLOSED' })
    await t.runtime.checkNodeHealth()
    expect(network().nodeUnreachable?.message).toContain('连接节点超时')
    expect(t.alerts.at(-1)?.message).toContain('节点「N1」无响应：连接节点超时')
  })

  it('says so when the page fails although the node works, until a page loads', async () => {
    const t = await makeRuntime({ nodes: 1, alive: [1] })
    const acc = await t.store.createAccount({ name: 'A', proxySlotId: t.slots[0]!.id })
    await t.runtime.activateAccount(acc.id, BOUNDS)

    failPage(t)
    await t.runtime.checkNodeHealth()
    const snapshot = () => t.runtime.getAccountRuntimeSnapshot(acc.id)
    expect(snapshot().network.pageLoadError).toEqual({
      message: 'ERR_CONNECTION_CLOSED',
      nodeOk: true
    })
    expect(snapshot().network.nodeUnreachable).toBeUndefined()
    expect(snapshot().liveState).toBe('error')

    t.electron.emit('did-navigate', 'https://muse.ai/')
    expect(snapshot().network.pageLoadError).toBeUndefined()
    expect(snapshot().network.lastError).toBeUndefined()
    expect(snapshot().liveState).toBe('idle')
  })

  it('reloads the failed page once the node is back, whatever the bridge reported meanwhile', async () => {
    const t = await makeRuntime({ nodes: 2, alive: [1, 2] })
    const acc = await t.store.createAccount({ name: 'A', proxySlotId: t.slots[0]!.id })
    await t.runtime.activateAccount(acc.id, BOUNDS)

    t.setAlive()
    failPage(t)
    t.runtime.updateLiveState(acc.id, { liveState: 'idle' })
    expect(t.runtime.getAccountRuntimeSnapshot(acc.id).liveState).toBe('error')
    await t.runtime.checkNodeHealth()
    expect(t.electron.counters.reloads).toBe(0)

    t.setAlive(1, 2)
    await t.runtime.getNetworkAudit(acc.id)
    expect(t.electron.counters.reloads).toBe(1)

    // Same for a page that failed before the user picked another node.
    failPage(t)
    await t.store.assignProxySlot(acc.id, t.slots[1]!.id)
    await t.runtime.activateAccount(acc.id, BOUNDS)
    expect(t.electron.counters.reloads).toBe(2)
  })

  it('checks the node when the user runs the network audit', async () => {
    const t = await makeRuntime({ nodes: 1, alive: [1] })
    const acc = await t.store.createAccount({ name: 'A', proxySlotId: t.slots[0]!.id })
    await t.runtime.activateAccount(acc.id, BOUNDS)
    expect((await t.runtime.getNetworkAudit(acc.id)).nodeUnreachable).toBeUndefined()

    t.setAlive()
    expect((await t.runtime.getNetworkAudit(acc.id)).nodeUnreachable?.message).toContain(
      '连接节点超时'
    )
    t.setAlive(1)
    expect((await t.runtime.getNetworkAudit(acc.id)).nodeUnreachable).toBeUndefined()
  })

  it('does not look connected while the node is being verified again', async () => {
    const t = await makeRuntime({ nodes: 2, alive: [1, 2] })
    const acc = await t.store.createAccount({ name: 'A', proxySlotId: t.slots[0]!.id })
    await t.runtime.activateAccount(acc.id, BOUNDS)
    await t.store.assignProxySlot(acc.id, t.slots[1]!.id)
    const pending = t.runtime.activateAccount(acc.id, BOUNDS)
    await vi.waitFor(
      () => {
        const snapshot = t.runtime.getAccountRuntimeSnapshot(acc.id)
        expect([snapshot.liveState, snapshot.network.proxyStatus]).toEqual([
          'connecting',
          'standby'
        ])
      },
      { interval: 0 }
    )
    expect((await pending).network.proxyStatus).toBe('connected')
  })

  it('explains a failed launch in words and keeps the raw cause on the node', async () => {
    const t = await makeRuntime({ nodes: 1 })
    const acc = await t.store.createAccount({ name: 'A', proxySlotId: t.slots[0]!.id })
    const snapshot = await t.runtime.activateAccount(acc.id, BOUNDS)
    expect(snapshot.network.lastError).toBe('连接节点超时，服务器没有响应')
    expect(t.store.getProxySlot(t.slots[0]!.id)?.lastError).toBe('timed out')
    expect((await t.runtime.checkAccountCollision(acc.id)).message).toBe(
      '连接节点超时，服务器没有响应'
    )
  })
})

describe('failure cause from the core log', () => {
  const line = (node: number, cause: string): string =>
    `time="2026-01-01T00:00:00Z" level=warning msg="[TCP] dial node_${node} 127.0.0.1:5 --> www.gstatic.com:443 error: ${cause}"\n`

  it('attributes the logged cause to the listener of that node', async () => {
    const urls = ['http://127.0.0.1:41001', 'http://127.0.0.1:41002']
    const tracker = trackCoreDialErrors(urls)
    const since = Date.now()
    const text = line(1, '203.0.113.9:443 connect error: dial tcp 203.0.113.9:443: i/o timeout')
    tracker.append(text.slice(0, 70))
    tracker.append(text.slice(70))
    tracker.append('time="x" level=info msg="Start initial configuration in progress"\n')
    expect(await readCoreDialError(urls[1], since)).toContain('i/o timeout')
    expect(await readCoreDialError(urls[1], Date.now() + 1_000)).toBeUndefined()
    expect(await readCoreDialError(urls[0], since)).toBeUndefined()
    expect(await readCoreDialError('http://203.0.113.9:80', since)).toBeUndefined()

    const reset = async (): Promise<Response> => {
      tracker.append(
        line(0, '203.0.113.9:443 connect error: x509: certificate is valid for a.example')
      )
      throw new Error('ECONNRESET')
    }
    expect((await checkProxyReachable(urls[0]!, { fetchImpl: reset })).error).toContain('x509')
    expect((await probeProxyUrl(urls[0], { fetchImpl: reset })).error).toContain('x509')
    tracker.dispose()
    expect(await readCoreDialError(urls[1], since)).toBeUndefined()
  })
})

describe('launch failover', () => {
  it.each([false, true])(
    'restores the original binding when no node works (pool-bound: %s)',
    async (bindPool) => {
      const t = await makeRuntime({ nodes: 4, failover: true })
      const acc = await t.store.createAccount({
        name: 'A',
        ...(bindPool ? { proxyPoolId: t.pool.id } : { proxySlotId: t.slots[0]!.id })
      })
      const snap = await t.runtime.activateAccount(acc.id, BOUNDS)
      expect(snap.network.proxyStatus).toBe('blocked_fail_closed')
      expect(t.verified).toHaveLength(4)

      const after = t.store.getAccount(acc.id)!
      expect(after.proxySlotId).toBe(acc.proxySlotId)
      expect(after.proxyPoolId ?? null).toBe(acc.proxyPoolId ?? null)
      expect(after.fingerprint).toEqual(acc.fingerprint)
      const holders = t.store.listProxySlots().filter((s) => s.assignedAccountIds?.includes(acc.id))
      expect(holders.map((s) => s.id)).toEqual([acc.proxySlotId])
    }
  )

  it('remembers failed nodes, so repeated launches reach the only working one', async () => {
    const t = await makeRuntime({ nodes: 10, failover: true, alive: [10] })
    const acc = await t.store.createAccount({ name: 'A', proxyPoolId: t.pool.id })
    expect((await t.runtime.activateAccount(acc.id, BOUNDS)).network.proxyStatus).toBe(
      'blocked_fail_closed'
    )
    expect((await t.runtime.activateAccount(acc.id, BOUNDS)).network.proxyStatus).toBe('connected')
    expect(t.boundLabel(acc.id)).toBe('N10')
    expect(t.store.getProxySlot(t.slots[9]!.id)?.lastError).toBeUndefined()
  })
})

describe('node ranking and assignment', () => {
  it('prefers a busier working node over an idle one that just failed its probe', async () => {
    const { store } = makeStores()
    const pool = await store.createProxyPool({ name: 'P' })
    const { added } = await store.addProxySlots(
      ['good', 'dead'].map((label, i) => ({
        poolId: pool.id,
        creds: { scheme: 'http' as const, host: `192.0.2.${i + 1}`, port: 80 },
        label,
        lastCnLeakStatus: 'clean' as const,
        lastCheckedAt: 1,
        lastError: label === 'dead' ? 'timed out' : undefined
      }))
    )
    await store.createAccount({ name: 'first', proxySlotId: added[0]!.id })
    const byPool = await store.createAccount({ name: 'byPool', proxyPoolId: pool.id })
    expect(byPool.proxySlotId).toBe(added[0]!.id)

    const loose = await store.createAccount({ name: 'loose' })
    await store.autoAssignProxyPool()
    expect(store.getAccount(loose.id)?.proxySlotId).toBe(added[0]!.id)
  })

  it('auto-assign keeps pool-bound accounts inside their own pool', async () => {
    const { store } = makeStores()
    const a = await store.createProxyPool({ name: 'A' })
    const b = await store.createProxyPool({ name: 'B' })
    const boundToA = await store.createAccount({ name: 'X', proxyPoolId: a.id })
    const loose = await store.createAccount({ name: 'Y' })
    const add = async (poolId: string, n: number): Promise<ProxySlot> =>
      (
        await store.addProxySlots([
          { poolId, creds: { scheme: 'http', host: `192.0.2.${n}`, port: 80 } }
        ])
      ).added[0]!
    const slotB = await add(b.id, 1)

    await store.autoAssignProxyPool()
    expect(store.getAccount(boundToA.id)?.proxySlotId).toBeNull()
    expect(store.getAccount(loose.id)?.proxySlotId).toBe(slotB.id)
    await store.autoAssignProxyPool(b.id)
    expect(store.getAccount(boundToA.id)?.proxySlotId).toBeNull()

    const slotA = await add(a.id, 2)
    await store.autoAssignProxyPool()
    expect(store.getAccount(boundToA.id)?.proxySlotId).toBe(slotA.id)
  })
})

describe('subscription refresh', () => {
  function makeService(initialBody: string) {
    const { store, secretStore } = makeStores()
    const feed = { body: initialBody }
    const service = new SubscriptionService({
      appStore: store,
      secretStore,
      coreManager: { stopSlotTunnel: async () => undefined } as unknown as ProxyCoreManager,
      fetchImpl: async () => new Response(feed.body, { status: 200 })
    })
    return { store, secretStore, feed, service }
  }
  const yaml = (...nodes: string[]): string =>
    `proxies:\n${nodes.map((n) => `  - {${n}}`).join('\n')}\n`

  it.each([
    [
      'ss',
      (v: string) =>
        `type: ss, server: 203.0.113.50, port: 8388, cipher: aes-256-gcm, password: ${v}`
    ],
    ['trojan', (v: string) => `type: trojan, server: 203.0.113.50, port: 443, password: ${v}`],
    [
      'vless',
      (v: string) =>
        `type: vless, server: 203.0.113.50, port: 443, network: tcp, tls: true, uuid: ${v === 'old' ? '1' : '2'}1111111-1111-4111-8111-111111111111`
    ],
    [
      'http',
      (v: string) => `type: http, server: 203.0.113.50, port: 8080, username: ${v}, password: ${v}`
    ]
  ])(
    'replaces rotated %s credentials in place and keeps the account bound',
    async (_type, node) => {
      const { store, secretStore, feed, service } = makeService(yaml(`name: X, ${node('old')}`))
      const pool = await store.createProxyPool({ name: 'S', subscriptionUrl: SUB_URL })
      await service.syncPoolSubscription(pool.id)
      const slot = store.listProxySlots()[0]!
      const acc = await store.createAccount({ name: 'A', proxySlotId: slot.id })
      await store.updateProxySlot(slot.id, { lastError: 'auth failed' })
      const oldSecret = await secretStore.getSecret(slot.secretRef!)

      feed.body = yaml(`name: X renamed, ${node('new')}`)
      const res = await service.syncPoolSubscription(pool.id, { pruneUnboundRemoved: true })
      expect(res).toMatchObject({ added: 0, updated: 1, removed: 0, totalInPool: 1 })
      expect(res.credentialChangedSlotIds).toEqual([slot.id])
      const updated = store.getProxySlot(store.getAccount(acc.id)!.proxySlotId!)!
      expect(updated.id).toBe(slot.id)
      expect(updated.label).toBe('X renamed')
      expect(updated.lastError).toBeUndefined()
      expect(await secretStore.getSecret(updated.secretRef!)).not.toBe(oldSecret)

      // A plain rename must not make open accounts reconnect.
      feed.body = yaml(`name: X again, ${node('new')}`)
      expect((await service.syncPoolSubscription(pool.id)).credentialChangedSlotIds).toEqual([])
    }
  )

  it('pairs nodes sharing one server and port by name', async () => {
    const node = (name: string, pw: string): string =>
      `name: ${name}, type: trojan, server: 203.0.113.50, port: 443, password: ${pw}`
    const { store, secretStore, feed, service } = makeService(
      yaml(node('JP', 'jp1'), node('US', 'us1'))
    )
    const pool = await store.createProxyPool({ name: 'S', subscriptionUrl: SUB_URL })
    await service.syncPoolSubscription(pool.id)
    const before = new Map(store.listProxySlots().map((s) => [s.label, s.id]))

    feed.body = yaml(node('US', 'us2'), node('JP', 'jp2'))
    expect(await service.syncPoolSubscription(pool.id)).toMatchObject({ added: 0, updated: 2 })
    for (const [label, password] of [
      ['JP', 'jp2'],
      ['US', 'us2']
    ] as const) {
      const slot = store.listProxySlots().find((s) => s.label === label)!
      expect(slot.id).toBe(before.get(label))
      expect(await secretStore.getSecret(slot.secretRef!)).toContain(password)
    }
  })

  it('prunes only nodes this subscription added', async () => {
    const http = (n: number): string => `name: S${n}, type: http, server: 203.0.113.${n}, port: 80`
    const { store, feed, service } = makeService(yaml(http(1), http(2)))
    await store.addProxySlots([
      { creds: { scheme: 'http', host: '192.0.2.1', port: 1 }, label: 'manual' },
      {
        creds: { scheme: 'http', host: '192.0.2.2', port: 1 },
        label: 'other',
        sourceLabel: 'other.example'
      },
      // Added by hand, and also listed by the subscription at first.
      { creds: { scheme: 'http', host: '203.0.113.2', port: 80 }, label: 'mine' }
    ])
    await store.updateProxyPool('pool_default', { subscriptionUrl: SUB_URL })
    await service.syncPoolSubscription('pool_default')

    feed.body = yaml(http(3))
    const res = await service.syncPoolSubscription('pool_default', { pruneUnboundRemoved: true })
    expect(res.removed).toBe(1) // S1 only
    expect(
      store
        .listProxySlots()
        .map((s) => s.host)
        .sort()
    ).toEqual(['192.0.2.1', '192.0.2.2', '203.0.113.2', '203.0.113.3'])
  })

  it('does not overwrite a hand-added node that shares the server with a subscription node', async () => {
    const { store, secretStore, service } = makeService(
      yaml('name: Sub, type: http, server: 203.0.113.9, port: 80, username: sub, password: sub')
    )
    const { added } = await store.addProxySlots([
      {
        creds: { scheme: 'http', host: '203.0.113.9', port: 80, username: 'me' },
        label: 'mine',
        secretRef: 'k'
      }
    ])
    await secretStore.setSecret('k', 'my-password')
    await store.updateProxyPool('pool_default', { subscriptionUrl: SUB_URL })
    expect(await service.syncPoolSubscription('pool_default')).toMatchObject({
      added: 1,
      updated: 0
    })
    expect(store.getProxySlot(added[0]!.id)?.username).toBe('me')
    expect(await secretStore.getSecret('k')).toBe('my-password')
  })

  it('does not leave an empty pool behind when nothing is imported', async () => {
    const { store, service } = makeService(
      yaml('name: X, type: http, server: 203.0.113.50, port: 80')
    )
    const preview = await service.preview({ url: SUB_URL })
    await expect(
      service.importSelected({
        sessionId: preview.sessionId,
        newPoolName: 'NEW',
        onlyReachable: true
      })
    ).rejects.toThrow('未新建代理池')
    expect(store.listProxyPools().map((p) => p.id)).toEqual(['pool_default'])
  })
})

describe('core tunnel crash and credential refresh for open accounts', () => {
  async function makeCoreRuntime(accountCount: number) {
    const { store, secretStore } = makeStores()
    const pool = await store.createProxyPool({ name: '核心池', autoFailover: true })
    const { added } = await store.addProxySlots(
      [1, 2].map((i) => ({
        poolId: pool.id,
        creds: { scheme: 'socks5h' as const, host: `203.0.113.8${i}`, port: 443, password: 'core' },
        label: `C${i}`,
        protocol: 'vless' as const,
        coreManaged: true,
        secretRef: `proxy.c${i}`
      }))
    )
    const secretFor = (i: number, uuid: string): string =>
      JSON.stringify({
        coreNode: { name: `c${i}`, type: 'vless', server: `203.0.113.8${i}`, port: 443, uuid }
      })
    for (const i of [1, 2]) await secretStore.setSecret(`proxy.c${i}`, secretFor(i, 'old'))
    const accounts = []
    for (let i = 0; i < accountCount; i += 1) {
      accounts.push(await store.createAccount({ name: `U${i}`, proxySlotId: added[0]!.id }))
    }
    let crash: ((slotId: string, err: Error) => void) | undefined
    const startedWith: Array<{ slotId: string; uuid: unknown }> = []
    const stoppedSlotIds: string[] = []
    let customCheckNodeReachable:
      | ((params: {
          proxyUrl: string
          relayProxyUrl?: string
        }) => Promise<{ ok: boolean; error?: string }>)
      | undefined
    const electron = makeElectron()
    const bridgeManager = new LocalProxyBridgeManager()
    vi.spyOn(bridgeManager, 'start').mockResolvedValue('http://127.0.0.1:52001')
    vi.spyOn(bridgeManager, 'stop').mockResolvedValue()
    const runtime = new ElectronIsolatedRuntime({
      store,
      secretStore,
      bridgeManager,
      electronDeps: electron.deps,
      checkNodeReachable: async (params) =>
        customCheckNodeReachable ? customCheckNodeReachable(params) : { ok: true },
      coreManager: {
        resolveCoreBinary: () => ({ binaryPath: '/mock/mihomo', source: 'bundled' }),
        ensureSlotTunnel: async (
          slotId: string,
          node: Record<string, unknown>,
          opts?: { onTunnelError?: (id: string, err: Error) => void }
        ) => {
          crash = opts?.onTunnelError
          startedWith.push({ slotId, uuid: node.uuid })
          return { localUrl: `http://127.0.0.1:${slotId === added[0]!.id ? 41001 : 41002}` }
        },
        getSlotTunnelRoute: () => undefined,
        stopSlotTunnel: async (slotId: string) => {
          stoppedSlotIds.push(slotId)
        },
        closeAll: async () => undefined
      } as unknown as ProxyCoreManager,
      verifyEgress: async () => ({
        ok: true,
        probe: {
          ok: true,
          exitIp: '203.0.113.82',
          country: 'JP',
          cnLeakStatus: 'clean',
          checkedAt: Date.now()
        },
        collision: { ok: true }
      })
    })
    return {
      store,
      secretStore,
      secretFor,
      slots: added,
      accounts,
      electron,
      runtime,
      startedWith,
      stoppedSlotIds,
      setCheckNodeReachable: (
        fn: (params: {
          proxyUrl: string
          relayProxyUrl?: string
        }) => Promise<{ ok: boolean; error?: string }>
      ) => {
        customCheckNodeReachable = fn
      },
      crash: () => crash!
    }
  }

  it('moves only the open account; closed ones stay closed and keep their node', async () => {
    const t = await makeCoreRuntime(6)
    await t.runtime.activateAccount(t.accounts[0]!.id, BOUNDS)
    t.crash()(t.slots[0]!.id, new Error('mihomo exited'))
    await vi.waitFor(() =>
      expect(t.runtime.getAccountRuntimeSnapshot(t.accounts[0]!.id).network).toMatchObject({
        proxyStatus: 'connected',
        proxySlotId: t.slots[1]!.id
      })
    )
    expect(t.electron.counters.views).toBe(1)
    for (const acc of t.accounts.slice(1)) {
      expect(t.store.getAccount(acc.id)?.proxySlotId).toBe(t.slots[0]!.id)
    }
  })

  it('reconnects an open account with the new credentials and keeps its page', async () => {
    const t = await makeCoreRuntime(2)
    await t.runtime.activateAccount(t.accounts[0]!.id, BOUNDS)
    await t.secretStore.setSecret('proxy.c1', t.secretFor(1, 'new'))
    await t.runtime.handleSlotCredentialsUpdated([t.slots[0]!.id])
    expect(t.startedWith).toEqual([
      { slotId: t.slots[0]!.id, uuid: 'old' },
      { slotId: t.slots[0]!.id, uuid: 'new' }
    ])
    expect(t.electron.counters.views).toBe(1)
    expect(t.runtime.getAccountRuntimeSnapshot(t.accounts[0]!.id).network.proxyStatus).toBe(
      'connected'
    )
  })

  it('stops the dead core tunnel after the last open account fails over to a healthy node', async () => {
    const t = await makeCoreRuntime(2)
    await t.runtime.activateAccount(t.accounts[0]!.id, BOUNDS)
    await t.runtime.activateAccount(t.accounts[1]!.id, BOUNDS)

    // C1 stops answering while its mihomo process stays alive; C2 answers.
    t.setCheckNodeReachable(async ({ proxyUrl }) =>
      proxyUrl.endsWith(':41002') ? { ok: true } : { ok: false, error: 'timed out' }
    )
    const base = Date.now()
    const clock = vi.spyOn(Date, 'now')
    clock.mockReturnValue(base + 60_000)
    await t.runtime.checkNodeHealth()
    clock.mockReturnValue(base + 120_000)
    await t.runtime.checkNodeHealth()
    clock.mockRestore()

    expect(t.runtime.getAccountRuntimeSnapshot(t.accounts[0]!.id).network.proxySlotId).toBe(
      t.slots[1]!.id
    )
    expect(t.runtime.getAccountRuntimeSnapshot(t.accounts[1]!.id).network.proxySlotId).toBe(
      t.slots[1]!.id
    )
    expect(t.stoppedSlotIds).toContain(t.slots[0]!.id)
    expect(t.stoppedSlotIds).not.toContain(t.slots[1]!.id)
  })

  it('stops a pre-checked candidate tunnel if the account is closed while pre-check is in flight', async () => {
    const t = await makeCoreRuntime(1)
    await t.runtime.activateAccount(t.accounts[0]!.id, BOUNDS)

    let releaseCandidateCheck!: () => void
    const candidateCheckStarted = new Promise<void>((resolve) => {
      t.setCheckNodeReachable(async ({ proxyUrl }) => {
        if (proxyUrl.endsWith(':41001')) return { ok: false, error: 'timed out' }
        resolve()
        await new Promise<void>((r) => {
          releaseCandidateCheck = r
        })
        return { ok: true }
      })
    })

    const base = Date.now()
    const clock = vi.spyOn(Date, 'now')
    clock.mockReturnValue(base + 60_000)
    await t.runtime.checkNodeHealth()
    clock.mockReturnValue(base + 120_000)
    const secondCheck = t.runtime.checkNodeHealth()

    await candidateCheckStarted
    await t.runtime.destroyAccountView(t.accounts[0]!.id)
    releaseCandidateCheck()
    await secondCheck
    clock.mockRestore()

    expect(t.stoppedSlotIds).toContain(t.slots[1]!.id)
  })
})

describe('checkProxyReachable', () => {
  const urls = ['https://a.invalid/', 'https://b.invalid/']

  it('accepts any target that answers and skips the fallback when the first is quick', async () => {
    const calls: string[] = []
    const quick = await checkProxyReachable('http://n:1', {
      urls,
      fallbackDelayMs: 200,
      fetchImpl: async (_p, url) => {
        calls.push(url)
        return new Response(null, { status: 204 })
      }
    })
    expect(quick.ok).toBe(true)
    expect(calls).toEqual([urls[0]])

    const fallback = await checkProxyReachable('http://n:1', {
      urls,
      fallbackDelayMs: 1,
      fetchImpl: async (_p, url) => {
        if (url === urls[0]) throw new Error('blocked by node')
        return new Response('ok', { status: 200 })
      }
    })
    expect(fallback.ok).toBe(true)
  })

  it('retries slow failures while a node finishes its handshake, but not refusals', async () => {
    const startedAt = Date.now()
    let calls = 0
    // The core drops each dial after 40 ms until the node is up after 100 ms.
    const handshaking = async (): Promise<Response> => {
      calls += 1
      await new Promise((r) => setTimeout(r, 40))
      if (Date.now() - startedAt < 100) throw new Error('ECONNRESET')
      return new Response(null, { status: 204 })
    }
    const opts = { urls: [urls[0]!], slowFailureMs: 20, timeoutMs: 2_000 }
    expect(await checkProxyReachable('http://n:1', { ...opts, fetchImpl: handshaking })).toEqual({
      ok: true
    })
    expect(calls).toBeGreaterThan(1)

    const refused = vi.fn(async (): Promise<Response> => {
      throw new Error('ECONNREFUSED')
    })
    expect((await checkProxyReachable('http://n:1', { ...opts, fetchImpl: refused })).ok).toBe(
      false
    )
    expect(refused).toHaveBeenCalledTimes(1)
  })

  it('stops retrying a dead node at the time limit', async () => {
    const startedAt = Date.now()
    const dead = async (): Promise<Response> => {
      await new Promise((r) => setTimeout(r, 30))
      throw new Error('ECONNRESET')
    }
    const res = await checkProxyReachable('http://n:1', {
      urls: [urls[0]!],
      slowFailureMs: 10,
      timeoutMs: 150,
      fetchImpl: dead
    })
    expect(res.ok).toBe(false)
    expect(Date.now() - startedAt).toBeLessThan(1_000)
  })

  it('fails on rejected credentials and lets a fail-fast probe stop early', async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 407 }))
    expect(
      await checkProxyReachable('http://n:1', { urls, fallbackDelayMs: 1, fetchImpl })
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining('407')
    })
    const fetch502 = vi.fn(async () => new Response(null, { status: 502 }))
    expect(
      await checkProxyReachable('http://n:1', { urls, fallbackDelayMs: 1, fetchImpl: fetch502 })
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining('502')
    })
    const targets: string[] = []
    const probe = await probeProxyUrl('http://n:1', {
      failFast: true,
      probeUrls: ['https://probe.invalid/trace'],
      fetchImpl: async (_p, url) => {
        targets.push(url)
        throw new Error('ECONNREFUSED')
      }
    })
    expect(probe.ok).toBe(false)
    expect(targets).not.toContain('https://probe.invalid/trace')
  })
})

describe('launch check of a node that tests as usable', () => {
  /** Reaches the web and Instagram, but every IP lookup site refuses it. */
  const lookupBlocked =
    (igCountry = 'US') =>
    async (_proxy: string | undefined, url: string): Promise<Response> => {
      if (url.includes('gstatic')) return new Response(null, { status: 204 })
      if (url.includes('instagram')) return new Response(`{"country_code":"${igCountry}"}`)
      throw new Error('ECONNRESET')
    }
  const verify = async (overrides: Partial<Parameters<typeof verifyAccountEgress>[0]> = {}) => {
    const { store } = makeStores()
    return verifyAccountEgress({
      account: await store.createAccount({ name: 'A' }),
      proxyUrl: 'http://203.0.113.10:8080',
      otherAccounts: [],
      enforceExitIpCheck: true,
      blockDirectIpMatch: false,
      maxAccountsPerProxy: 0,
      checkCnLeak: true,
      blockCnLeakedProxy: true,
      probeOptions: { fetchImpl: lookupBlocked() },
      ...overrides
    })
  }

  it('accepts a node whose exit IP cannot be looked up when no rule needs the IP', async () => {
    const res = await verify()
    expect(res).toMatchObject({ ok: true, probe: { ok: true, cnLeakStatus: 'clean' } })
    expect(res.probe?.exitIp).toBeUndefined()
  })

  it('still blocks it when a sharing limit or the host-IP rule cannot be checked, or it is CN-leaked', async () => {
    const limited = await verify({ maxAccountsPerProxy: 1 })
    expect(limited).toMatchObject({
      ok: false,
      error: expect.stringContaining('每个 IP 的账号上限')
    })
    const hostIp = await verify({ blockDirectIpMatch: true, directExitIp: '203.0.113.98' })
    expect(hostIp).toMatchObject({
      ok: false,
      error: expect.stringContaining('与本机当前出口 IP 相同')
    })
    const leaked = await verify({ probeOptions: { fetchImpl: lookupBlocked('CN') } })
    expect(leaked).toMatchObject({ ok: false, cnLeakBlocked: true })
  })

  it.each([false, true])(
    'waits as long as the settings page does (auto-failover: %s)',
    async (failFast) => {
      const timeout = vi.spyOn(AbortSignal, 'timeout')
      await verify({
        checkCnLeak: false,
        blockCnLeakedProxy: false,
        probeOptions: { failFast, fetchImpl: lookupBlocked() }
      })
      expect(timeout.mock.calls.length).toBeGreaterThan(0)
      expect(new Set(timeout.mock.calls.map(([ms]) => ms))).toEqual(
        new Set([NODE_CONNECT_TIMEOUT_MS])
      )
    }
  )

  it('does not keep showing the exit IP of the previous node', async () => {
    const { store } = makeStores()
    const acc = await store.createAccount({ name: 'A' })
    await store.updateAccount(acc.id, {
      lastVerifiedExitIp: '203.0.113.7',
      lastVerifiedCountry: 'JP'
    })
    const kept = await store.updateAccount(acc.id, { name: 'B' })
    expect(kept.lastVerifiedExitIp).toBe('203.0.113.7')
    const cleared = await store.updateAccount(acc.id, {
      lastVerifiedExitIp: null,
      lastVerifiedCountry: null
    })
    expect(cleared.lastVerifiedExitIp).toBeUndefined()
    expect(cleared.lastVerifiedCountry).toBeUndefined()
    expect(cleared.fingerprint).toEqual(kept.fingerprint)
  })
})
