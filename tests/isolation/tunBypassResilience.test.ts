import { mkdtempSync, rmSync } from 'node:fs'
import type { NetworkInterfaceInfo } from 'node:os'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IsolationAlertEvent } from '../../src/shared/ipc'
import type { IsolationSettings } from '../../src/shared/types'
import { LocalProxyBridge } from '../../src/main/isolation/proxy/localProxyBridge'
import * as networkInterface from '../../src/main/isolation/proxy/networkInterface'
import type { ProxyCoreManager } from '../../src/main/isolation/proxyCoreManager'
import type { WebContentsViewLike } from '../../src/main/isolation/runtimeProvider'
import { resolveSlotForRuntime } from '../../src/main/isolation/proxy/slotResolver'
import { ElectronIsolatedRuntime } from '../../src/main/isolation/viewManager'
import { AppStore } from '../../src/main/store/appStore'

const nic = vi.hoisted(() => ({ detected: 'eth0' as string | undefined }))

vi.mock('../../src/main/isolation/proxy/networkInterface', async (importOriginal) => {
  const original = await importOriginal<typeof networkInterface>()
  return {
    ...original,
    resolveOutboundBypassInterface: async (
      opts?: Parameters<typeof original.resolveOutboundBypassInterface>[0]
    ) =>
      opts?.bypassHostTun === false || opts?.chainThroughRelay
        ? undefined
        : opts?.bypassTunInterface?.trim() || nic.detected
  }
})

const BOUNDS = { x: 0, y: 0, width: 800, height: 600 }
const tempDirs: string[] = []

function ipv4(address: string): NetworkInterfaceInfo[] {
  return [{ address, family: 'IPv4', internal: false } as NetworkInterfaceInfo]
}

/** In-memory stand-in for ProxyCoreManager: a new NIC rebuilds the slot tunnel on a new port. */
function createFakeCore(available = true) {
  let nextPort = 40_000
  const tunnels = new Map<string, { localUrl: string; outboundInterface?: string }>()
  const core = {
    resolveCoreBinary: () => (available ? { binaryPath: '/mock/mihomo', source: 'bundled' } : null),
    async ensureSlotTunnel(slotId: string, _node: unknown, opts?: { outboundInterface?: string }) {
      const existing = tunnels.get(slotId)
      if (existing && existing.outboundInterface === opts?.outboundInterface) return existing
      const next = {
        localUrl: `http://127.0.0.1:${nextPort++}`,
        outboundInterface: opts?.outboundInterface
      }
      tunnels.set(slotId, next)
      return next
    },
    getSlotTunnelRoute: (slotId: string) => tunnels.get(slotId),
    async stopSlotTunnel(slotId: string) {
      tunnels.delete(slotId)
    },
    async closeAll() {
      tunnels.clear()
    }
  }
  return { core: core as unknown as ProxyCoreManager, tunnels }
}

async function createRuntime(opts?: {
  coreAvailable?: boolean
  isolation?: Partial<IsolationSettings>
  accounts?: number
}) {
  const dir = mkdtempSync(join(tmpdir(), 'museisle-tun-test-'))
  tempDirs.push(dir)
  const store = new AppStore(dir)
  await store.updateSettings({
    isolation: { ...store.getSettings().isolation, ...opts?.isolation }
  })
  const { added } = await store.addProxySlots([
    { creds: { scheme: 'http', host: '203.0.113.10', port: 8080 } }
  ])
  const slotId = added[0]!.id
  const accountIds: string[] = []
  for (let i = 0; i < (opts?.accounts ?? 1); i += 1) {
    const account = await store.createAccount({ name: `Muse ${i}`, strictProxyOnly: true })
    await store.assignProxySlot(account.id, slotId)
    accountIds.push(account.id)
  }

  const host = { nics: ['eth0', 'wlan0'], tun: undefined as string | undefined }
  const { core, tunnels } = createFakeCore(opts?.coreAvailable)
  const bridgeManager = new LocalProxyBridge()
  const upstreams = new Map<string, string>()
  vi.spyOn(bridgeManager, 'start').mockImplementation(async (accountId, url) => {
    upstreams.set(accountId, url)
    return `http://127.0.0.1:${50_000 + accountIds.indexOf(accountId)}`
  })
  vi.spyOn(bridgeManager, 'stop').mockResolvedValue()

  const views: Array<{
    loaded: string[]
    reloads: number
    emit: (e: string, ...a: unknown[]) => void
  }> = []
  const proxyRules: string[] = []
  const egress = { ok: true, checks: 0 }
  const alerts: IsolationAlertEvent[] = []
  const runtime = new ElectronIsolatedRuntime({
    store,
    coreManager: core,
    bridgeManager,
    teamPreloadPath: '/mock/museTeamPreload.js',
    hostNetwork: {
      listPhysicalInterfaceNames: () => host.nics,
      detectHostTun: () => host.tun
    },
    electronDeps: {
      fromPartition: () =>
        ({
          webRequest: { onBeforeSendHeaders: () => undefined },
          setProxy: async (c: { proxyRules?: string }) => void proxyRules.push(c.proxyRules ?? ''),
          closeAllConnections: async () => undefined,
          clearStorageData: async () => undefined,
          clearCache: async () => undefined
        }) as never,
      createView: () => {
        const listeners = new Map<string, Array<(...a: unknown[]) => void>>()
        const record = {
          loaded: [] as string[],
          reloads: 0,
          emit: (e: string, ...a: unknown[]) => listeners.get(e)?.forEach((fn) => fn(...a))
        }
        views.push(record)
        let destroyed = false
        return {
          setBounds: () => undefined,
          setVisible: () => undefined,
          webContents: {
            id: views.length,
            isDestroyed: () => destroyed,
            close: () => void (destroyed = true),
            loadURL: async (url: string) => void record.loaded.push(url),
            reload: () => void (record.reloads += 1),
            getURL: () => record.loaded.at(-1) ?? '',
            getTitle: () => '',
            setUserAgent: () => undefined,
            openDevTools: () => undefined,
            executeJavaScript: async () => undefined,
            send: () => undefined,
            setWindowOpenHandler: () => undefined,
            on: (e: string, fn: (...a: unknown[]) => void) =>
              void listeners.set(e, [...(listeners.get(e) ?? []), fn])
          }
        } as unknown as WebContentsViewLike
      }
    },
    verifyEgress: async () => {
      egress.checks += 1
      return egress.ok
        ? {
            ok: true,
            probe: { ok: true, exitIp: '203.0.113.10', country: 'US', checkedAt: Date.now() },
            collision: { ok: true }
          }
        : { ok: false, collision: { ok: false, reason: 'probe_failed' }, error: 'probe failed' }
    },
    onIsolationAlert: (alert) => alerts.push(alert)
  })
  return {
    runtime,
    store,
    slotId,
    accountIds,
    host,
    tunnels,
    upstreams,
    views,
    proxyRules,
    egress,
    alerts
  }
}

beforeEach(() => {
  nic.detected = 'eth0'
})

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('host TUN detection', () => {
  it('reports proxy-client TUN adapters and ignores physical, container, and generic VPN adapters', () => {
    const { detectHostTunInterface } = networkInterface
    expect(detectHostTunInterface({ en0: ipv4('192.168.1.8'), utun1024: ipv4('198.18.0.1') })).toBe(
      'utun1024'
    )
    expect(detectHostTunInterface({ WLAN: ipv4('192.168.1.8'), Mihomo: ipv4('28.0.0.1') })).toBe(
      'Mihomo'
    )
    expect(detectHostTunInterface({ eth0: ipv4('10.0.0.2'), tun0: ipv4('172.19.0.1') })).toBe(
      'tun0'
    )
    expect(
      detectHostTunInterface({
        eth0: ipv4('192.168.1.8'),
        docker0: ipv4('172.17.0.1'),
        'br-1a2b3c': ipv4('172.18.0.1'),
        utun3: ipv4('100.100.1.2'),
        tun0: ipv4('10.8.0.6')
      })
    ).toBeUndefined()
  })
})

describe('resolveSlotForRuntime TUN bypass reporting', () => {
  const resolve = async (
    coreAvailable: boolean,
    isolation: Partial<IsolationSettings>,
    host = '203.0.113.10'
  ) =>
    resolveSlotForRuntime({
      slot: { id: 'px_1', scheme: 'http', host, port: 8080, hasPassword: false } as never,
      coreManager: createFakeCore(coreAvailable).core,
      isolation: isolation as IsolationSettings
    })

  it('returns the bound NIC, or the reason bypass could not be applied', async () => {
    expect(await resolve(true, {})).toMatchObject({
      isManagedCoreTunnel: true,
      outboundInterface: 'eth0'
    })
    expect((await resolve(false, {})).tunBypassUnavailable).toBe('core_missing')
    nic.detected = undefined
    expect((await resolve(true, {})).tunBypassUnavailable).toBe('interface_not_found')
  })

  it('stays silent when bypass is off or not applicable (relay, loopback proxy)', async () => {
    expect((await resolve(false, { bypassHostTun: false })).tunBypassUnavailable).toBeUndefined()
    expect(
      (await resolve(false, { relayProxyEnabled: true, relayProxyUrl: 'http://127.0.0.1:7890' }))
        .tunBypassUnavailable
    ).toBeUndefined()
    expect((await resolve(false, {}, '127.0.0.1')).tunBypassUnavailable).toBeUndefined()
  })
})

describe('recovery when the outbound NIC changes', () => {
  it('reconnects every account sharing the slot in place after the bound NIC goes down', async () => {
    const t = await createRuntime({ accounts: 2 })
    for (const id of t.accountIds) await t.runtime.activateAccount(id, BOUNDS)
    const oldUrl = t.tunnels.get(t.slotId)!.localUrl
    expect([...t.upstreams.values()]).toEqual([oldUrl, oldUrl])

    t.host.nics = ['wlan0']
    nic.detected = 'wlan0'
    await t.runtime.checkNetworkRoutes() // first sighting: wait for the new NIC to settle
    expect(t.tunnels.get(t.slotId)!.localUrl).toBe(oldUrl)
    await t.runtime.checkNetworkRoutes()

    const route = t.tunnels.get(t.slotId)!
    expect(route.outboundInterface).toBe('wlan0')
    expect(route.localUrl).not.toBe(oldUrl)
    expect([...t.upstreams.values()]).toEqual([route.localUrl, route.localUrl])
    for (const id of t.accountIds) {
      expect(t.runtime.getAccountRuntimeSnapshot(id).network).toMatchObject({
        proxyStatus: 'connected',
        outboundInterface: 'wlan0'
      })
    }
    // Pages are kept: no view was recreated and muse.ai was not loaded a second time.
    expect(t.views).toHaveLength(2)
    expect(t.views.every((v) => v.loaded.filter((u) => u.includes('muse.ai')).length === 1)).toBe(
      true
    )
    expect(t.views.every((v) => v.reloads === 0)).toBe(true)
    await t.runtime.dispose()
  })

  it('reloads the page only when it had already failed to load', async () => {
    const t = await createRuntime()
    await t.runtime.activateAccount(t.accountIds[0]!, BOUNDS)
    t.views[0]!.emit(
      'did-fail-load',
      {},
      -130,
      'ERR_PROXY_CONNECTION_FAILED',
      'https://muse.ai/',
      true
    )
    t.host.nics = ['wlan0']
    nic.detected = 'wlan0'
    await t.runtime.checkNetworkRoutes()
    await t.runtime.checkNetworkRoutes()
    expect(t.views[0]!.reloads).toBe(1)
    await t.runtime.dispose()
  })

  it('recovers immediately when the user re-opens or reloads the account', async () => {
    const t = await createRuntime()
    const id = t.accountIds[0]!
    await t.runtime.activateAccount(id, BOUNDS)
    t.host.nics = ['wlan0']
    nic.detected = 'wlan0'
    await t.runtime.activateAccount(id, BOUNDS)
    expect(t.tunnels.get(t.slotId)!.outboundInterface).toBe('wlan0')

    t.host.nics = ['eth0']
    nic.detected = 'eth0'
    await t.runtime.reloadAccount(id)
    expect(t.tunnels.get(t.slotId)!.outboundInterface).toBe('eth0')
    expect(t.views[0]!.reloads).toBe(1)
    await t.runtime.dispose()
  })

  it('re-attaches peers whose shared tunnel was rebuilt on another port', async () => {
    const t = await createRuntime({ accounts: 2 })
    await t.runtime.activateAccount(t.accountIds[0]!, BOUNDS)
    // Ethernet is still up, but a newly opened peer resolves to a different preferred NIC.
    nic.detected = 'wlan0'
    await t.runtime.activateAccount(t.accountIds[1]!, BOUNDS)
    const { localUrl } = t.tunnels.get(t.slotId)!
    expect(t.upstreams.get(t.accountIds[0]!)).not.toBe(localUrl)
    await t.runtime.checkNetworkRoutes()
    expect(t.upstreams.get(t.accountIds[0]!)).toBe(localUrl)
    await t.runtime.dispose()
  })

  it('leaves healthy, offline, and manually pinned routes alone', async () => {
    const t = await createRuntime({ isolation: { bypassTunInterface: 'eth0' } })
    const id = t.accountIds[0]!
    await t.runtime.activateAccount(id, BOUNDS)
    t.host.nics = ['wlan0']
    for (let i = 0; i < 3; i += 1) await t.runtime.checkNetworkRoutes()
    expect(t.egress.checks).toBe(1)
    await t.runtime.dispose()

    const u = await createRuntime()
    await u.runtime.activateAccount(u.accountIds[0]!, BOUNDS)
    await u.runtime.checkNetworkRoutes()
    u.host.nics = []
    for (let i = 0; i < 3; i += 1) await u.runtime.checkNetworkRoutes()
    expect(u.egress.checks).toBe(1)
    await u.runtime.dispose()
  })

  it('stays Fail-Closed without retry loops when the new route fails egress verification', async () => {
    const t = await createRuntime()
    const id = t.accountIds[0]!
    await t.runtime.activateAccount(id, BOUNDS)
    t.egress.ok = false
    t.host.nics = ['wlan0']
    nic.detected = 'wlan0'
    for (let i = 0; i < 5; i += 1) await t.runtime.checkNetworkRoutes()
    expect(t.runtime.getAccountRuntimeSnapshot(id).network.proxyStatus).toBe('blocked_fail_closed')
    expect(t.proxyRules.at(-1)).toBe('http://127.0.0.1:9')
    expect(t.egress.checks).toBe(2)
    expect(t.alerts.filter((a) => a.code === 'proxy_fail_closed')).toHaveLength(1)
    await t.runtime.dispose()
  })
})

describe('warning when TUN bypass is not in effect', () => {
  const issueOf = (t: Awaited<ReturnType<typeof createRuntime>>) =>
    t.runtime.getAccountRuntimeSnapshot(t.accountIds[0]!).network.tunBypassIssue

  it('warns once when the core is missing and a host TUN is running, without blocking the account', async () => {
    const t = await createRuntime({ coreAvailable: false })
    t.host.tun = 'Meta'
    const snap = await t.runtime.activateAccount(t.accountIds[0]!, BOUNDS)
    expect(snap.network.proxyStatus).toBe('connected')
    expect(issueOf(t)).toMatchObject({ reason: 'core_missing', hostTunInterface: 'Meta' })
    await t.runtime.checkNetworkRoutes()
    await t.runtime.destroyAccountView(t.accountIds[0]!)
    await t.runtime.activateAccount(t.accountIds[0]!, BOUNDS)
    expect(t.alerts.map((a) => [a.code, a.severity])).toEqual([['tun_bypass_inactive', 'warning']])
    await t.runtime.dispose()
  })

  it('does not warn without a host TUN, then warns and clears as TUN is toggled', async () => {
    nic.detected = undefined
    const t = await createRuntime()
    await t.runtime.activateAccount(t.accountIds[0]!, BOUNDS)
    expect(issueOf(t)).toBeUndefined()
    expect(t.alerts).toHaveLength(0)
    t.host.tun = 'utun4'
    await t.runtime.checkNetworkRoutes()
    expect(issueOf(t)?.reason).toBe('interface_not_found')
    expect(t.alerts).toHaveLength(1)
    t.host.tun = undefined
    await t.runtime.checkNetworkRoutes()
    expect(issueOf(t)).toBeUndefined()
    await t.runtime.dispose()
  })

  it('warns when the manually specified NIC is the TUN itself, and not when bypass works', async () => {
    const t = await createRuntime({ isolation: { bypassTunInterface: 'meta' } })
    t.host.tun = 'Meta'
    await t.runtime.activateAccount(t.accountIds[0]!, BOUNDS)
    expect(issueOf(t)?.reason).toBe('interface_is_tun')
    await t.runtime.dispose()

    const u = await createRuntime()
    u.host.tun = 'Meta'
    await u.runtime.activateAccount(u.accountIds[0]!, BOUNDS)
    expect(issueOf(u)).toBeUndefined()
    expect(u.alerts).toHaveLength(0)
    await u.runtime.dispose()
  })
})
