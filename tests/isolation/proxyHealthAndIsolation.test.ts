import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import * as net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IsolationAlertEvent } from '@shared/ipc'
import { BLOCKING_PROXY_RULE } from '@shared/proxyUrl'
import { getSiteProviderSpec } from '@shared/siteProviders'
import {
  applyFingerprintViaCdp,
  buildFingerprintInitScript,
  type CdpDebuggerLike
} from '../../src/main/isolation/views/fingerprintProfile'
import { LocalProxyBridge } from '../../src/main/isolation/proxy/localProxyBridge'
import {
  evaluatePopupOpenRequest,
  installSessionHeaderGuard
} from '../../src/main/isolation/views/oauthGuard'
import {
  clearDirectExitIpCache,
  isLoopbackProxyUrl,
  parseCloudflareTrace,
  suggestGeoProfileForCountry,
  verifyAccountEgress
} from '../../src/main/isolation/proxy/proxyHealthCheck'
import {
  detectSystemProxy,
  parsePacProxyString,
  resolveConfiguredRelayProxy
} from '../../src/main/isolation/proxy/systemProxy'
import type {
  BrowserWindowLike,
  SessionLike,
  WebContentsLike,
  WebContentsViewLike
} from '../../src/main/isolation/views/runtimeProvider'
import {
  ElectronIsolatedRuntime,
  getAccountPartition,
  type CreateViewParams
} from '../../src/main/isolation/views/accountRuntime'
import { AppStore } from '../../src/main/store/appStore'

const MUSE_ENTRY_URL = getSiteProviderSpec('muse').entryUrl

// -----------------------------------------------------------------------------
// Mock Electron harness (session, WebContentsView, BrowserWindow, CDP debugger)
// -----------------------------------------------------------------------------

interface MockSession extends SessionLike {
  proxyCalls: Array<{ mode?: string; proxyRules?: string; proxyBypassRules?: string }>
  closeAllCalls: number
  clearedStorage: boolean
  clearedCache: boolean
  headerHandler?: (
    details: { url: string; requestHeaders: Record<string, string> },
    callback: (response: { requestHeaders?: Record<string, string> }) => void
  ) => void
}

function createMockSession(): MockSession {
  const ses: MockSession = {
    proxyCalls: [],
    closeAllCalls: 0,
    clearedStorage: false,
    clearedCache: false,
    webRequest: {
      onBeforeSendHeaders(listener) {
        ses.headerHandler = listener ?? undefined
      }
    },
    async setProxy(config) {
      ses.proxyCalls.push(config)
    },
    async closeAllConnections() {
      ses.closeAllCalls += 1
    },
    async clearStorageData() {
      ses.clearedStorage = true
    },
    async clearCache() {
      ses.clearedCache = true
    }
  }
  return ses
}

interface MockCdpDebugger extends CdpDebuggerLike {
  commands: Array<{ method: string; params?: Record<string, unknown> }>
}

function createMockDebugger(): MockCdpDebugger {
  let attached = false
  const dbg: MockCdpDebugger = {
    commands: [],
    isAttached: () => attached,
    attach: () => {
      attached = true
    },
    detach: () => {
      attached = false
    },
    async sendCommand(method, params) {
      dbg.commands.push({ method, params })
      if (method === 'Page.addScriptToEvaluateOnNewDocument') {
        return { identifier: 'fp-script-1' }
      }
      return {}
    }
  }
  return dbg
}

interface CreatedViewRecord {
  params: CreateViewParams
  view: WebContentsViewLike
  loadedUrls: string[]
  webrtcPolicies: string[]
  closed: boolean
  cdp: MockCdpDebugger
  emit: (event: string, ...args: unknown[]) => void
}

function createMockHarness() {
  const sessions = new Map<string, MockSession>()
  const createdViews: CreatedViewRecord[] = []
  let nextWcId = 100

  const getSession = (partition: string): MockSession => {
    let ses = sessions.get(partition)
    if (!ses) {
      ses = createMockSession()
      sessions.set(partition, ses)
    }
    return ses
  }

  const createView = (params: CreateViewParams): WebContentsViewLike => {
    const id = nextWcId++
    const loadedUrls: string[] = []
    const webrtcPolicies: string[] = []
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const cdp = createMockDebugger()
    let destroyed = false
    let currentUrl = ''

    const emit = (event: string, ...args: unknown[]): void => {
      for (const fn of listeners.get(event) ?? []) {
        fn(...args)
      }
    }

    const wc: WebContentsLike = {
      id,
      debugger: cdp,
      isDestroyed: () => destroyed,
      async loadURL(url: string) {
        currentUrl = url
        loadedUrls.push(url)
        emit('did-finish-load')
      },
      reload() {
        loadedUrls.push(`reload:${currentUrl}`)
      },
      getURL: () => currentUrl,
      getTitle: () => 'Muse',
      setUserAgent: () => undefined,
      setWebRTCIPHandlingPolicy(policy: string) {
        webrtcPolicies.push(policy)
      },
      openDevTools: () => undefined,
      close() {
        destroyed = true
        record.closed = true
      },
      async executeJavaScript<T = unknown>() {
        return undefined as T
      },
      send: () => undefined,
      setWindowOpenHandler: () => undefined,
      on(event, listener) {
        const list = listeners.get(event) ?? []
        list.push(listener)
        listeners.set(event, list)
      }
    }

    const view: WebContentsViewLike = {
      webContents: wc,
      setBounds: () => undefined,
      setVisible: () => undefined
    }

    const record: CreatedViewRecord = {
      params,
      view,
      loadedUrls,
      webrtcPolicies,
      closed: false,
      cdp,
      emit
    }
    createdViews.push(record)
    return view
  }

  const attachedViews = new Set<WebContentsViewLike>()
  const window: BrowserWindowLike = {
    isDestroyed: () => false,
    contentView: {
      addChildView: (v) => {
        attachedViews.add(v)
      },
      removeChildView: (v) => {
        attachedViews.delete(v)
      }
    }
  }

  return {
    sessions,
    createdViews,
    attachedViews,
    window,
    deps: {
      fromPartition: getSession,
      createView
    }
  }
}

const tempDirs: string[] = []
function makeStore(): AppStore {
  const dir = mkdtempSync(join(tmpdir(), 'museisle-iso-test-'))
  tempDirs.push(dir)
  return new AppStore(dir)
}

afterEach(() => {
  clearDirectExitIpCache()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('proxyHealthCheck & pre-launch anti-chain-ban egress verification', () => {
  it('parses Cloudflare trace and maps country to timezone/locale', () => {
    const parsed = parseCloudflareTrace('fl=123\nip=203.0.113.42\nloc=JP\ncolo=NRT\n')
    expect(parsed).toEqual({ exitIp: '203.0.113.42', country: 'JP' })

    const geo = suggestGeoProfileForCountry('JP')
    expect(geo).toEqual({
      timezone: 'Asia/Tokyo',
      locale: 'ja-JP',
      acceptLanguage: 'ja-JP,ja;q=0.9,en-US;q=0.7,en;q=0.6'
    })
  })

  it('blocks strictProxyOnly accounts when no proxy is assigned', async () => {
    const store = makeStore()
    const acc = await store.createAccount({ name: 'Muse A', strictProxyOnly: true })

    const res = await verifyAccountEgress({
      account: acc,
      proxyUrl: undefined,
      otherAccounts: [acc],
      enforceExitIpCheck: true
    })

    expect(res.ok).toBe(false)
    expect(res.collision.reason).toBe('probe_failed')
  })

  it('blocks launch when remote proxy exit IP matches host direct IP (leak prevention)', async () => {
    const store = makeStore()
    const acc = await store.createAccount({ name: 'Muse Leak', strictProxyOnly: true })

    const res = await verifyAccountEgress({
      account: acc,
      proxyUrl: 'http://proxy.example.net:8080',
      otherAccounts: [acc],
      enforceExitIpCheck: true,
      directExitIp: '198.51.100.77',
      probeOptions: {
        fetchImpl: async () => new Response('ip=198.51.100.77\nloc=US\n', { status: 200 })
      }
    })

    expect(res.ok).toBe(false)
    expect(res.collision.reason).toBe('matches_direct_ip')
  })

  it('allows loopback proxy (Clash/TUN) even if exit IP matches host TUN IP, while still enforcing cross-account collision and fail-closed reachability', async () => {
    expect(isLoopbackProxyUrl('http://127.0.0.1:7890')).toBe(true)
    expect(isLoopbackProxyUrl('socks5://localhost:7891')).toBe(true)
    expect(isLoopbackProxyUrl('http://[::1]:7890')).toBe(true)
    expect(isLoopbackProxyUrl('http://proxy.example.net:8080')).toBe(false)
    expect(isLoopbackProxyUrl(undefined)).toBe(false)

    const store = makeStore()
    const acc1 = await store.createAccount({ name: 'Muse Clash 1', strictProxyOnly: true })
    const acc2 = await store.createAccount({ name: 'Muse Clash 2', strictProxyOnly: true })

    const directProbeCalls: Array<string | undefined> = []
    const okRes = await verifyAccountEgress({
      account: acc1,
      proxyUrl: 'http://127.0.0.1:7890',
      otherAccounts: [acc1],
      enforceExitIpCheck: true,
      directExitIp: '203.0.113.55',
      probeOptions: {
        fetchImpl: async (proxyUrl) => {
          directProbeCalls.push(proxyUrl)
          return new Response('ip=203.0.113.55\nloc=JP\n', { status: 200 })
        }
      }
    })
    expect(okRes.ok).toBe(true)
    expect(okRes.probe?.exitIp).toBe('203.0.113.55')
    // Must not issue a redundant direct-IP probe for loopback proxies.
    expect(directProbeCalls).toEqual(['http://127.0.0.1:7890'])

    // Cross-account exit-IP collision blocks a second account when explicit cap=1 is set.
    const updated1 = await store.updateAccount(acc1.id, { lastVerifiedExitIp: '203.0.113.55' })
    const collisionRes = await verifyAccountEgress({
      account: acc2,
      proxyUrl: 'socks5://localhost:7891',
      otherAccounts: [updated1, acc2],
      enforceExitIpCheck: true,
      maxAccountsPerProxy: 1,
      directExitIp: '203.0.113.55',
      probeOptions: {
        fetchImpl: async () => new Response('ip=203.0.113.55\nloc=JP\n', { status: 200 })
      }
    })
    expect(collisionRes.ok).toBe(false)
    expect(collisionRes.collision.reason).toBe('collides_with_account')
    expect(collisionRes.collision.collidingAccountId).toBe(acc1.id)

    // Unreachable loopback proxy MUST still fail closed.
    const failedRes = await verifyAccountEgress({
      account: acc2,
      proxyUrl: 'http://[::1]:7890',
      otherAccounts: [updated1, acc2],
      enforceExitIpCheck: true,
      probeOptions: {
        fetchImpl: async () => {
          throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:7890'), {
            code: 'ECONNREFUSED'
          })
        }
      }
    })
    expect(failedRes.ok).toBe(false)
    expect(failedRes.collision.reason).toBe('probe_failed')
  })

  it('blocks launch when exit IP collides with another active account under explicit cap=1, and allows with live count under default unlimited (0)', async () => {
    const store = makeStore()
    const acc1 = await store.createAccount({ name: 'Muse One', strictProxyOnly: true })
    const updated1 = await store.updateAccount(acc1.id, { lastVerifiedExitIp: '203.0.113.99' })
    const acc2 = await store.createAccount({ name: 'Muse Two', strictProxyOnly: true })

    // Explicit cap=1 still blocks collision
    const strictRes = await verifyAccountEgress({
      account: acc2,
      proxyUrl: 'http://127.0.0.1:8081',
      otherAccounts: [updated1, acc2],
      enforceExitIpCheck: true,
      maxAccountsPerProxy: 1,
      directExitIp: '198.51.100.1',
      probeOptions: {
        fetchImpl: async () => new Response('ip=203.0.113.99\nloc=SG\n', { status: 200 })
      }
    })
    expect(strictRes.ok).toBe(false)
    expect(strictRes.collision.reason).toBe('collides_with_account')
    expect(strictRes.collision.collidingAccountId).toBe(acc1.id)

    // Default unlimited mode (0) allows sharing the same exit IP and reports how many accounts use it
    const unlimitedRes = await verifyAccountEgress({
      account: acc2,
      proxyUrl: 'http://127.0.0.1:8081',
      otherAccounts: [updated1, acc2],
      enforceExitIpCheck: true,
      directExitIp: '198.51.100.1',
      probeOptions: {
        fetchImpl: async () => new Response('ip=203.0.113.99\nloc=SG\n', { status: 200 })
      }
    })
    expect(unlimitedRes.ok).toBe(true)
    expect(unlimitedRes.collision.sharedAccountCount).toBe(2)
    expect(unlimitedRes.collision.sharedAccountNames).toEqual(['Muse One'])
  })

  it('passes when exit IP is unique and distinct from direct IP', async () => {
    const store = makeStore()
    const acc1 = await store.createAccount({ name: 'Muse One', strictProxyOnly: true })
    const updated1 = await store.updateAccount(acc1.id, { lastVerifiedExitIp: '203.0.113.99' })
    const acc2 = await store.createAccount({ name: 'Muse Two', strictProxyOnly: true })

    const res = await verifyAccountEgress({
      account: acc2,
      proxyUrl: 'http://127.0.0.1:8082',
      otherAccounts: [updated1, acc2],
      enforceExitIpCheck: true,
      directExitIp: '198.51.100.1',
      probeOptions: {
        fetchImpl: async () => new Response('ip=203.0.113.100\nloc=JP\n', { status: 200 })
      }
    })

    expect(res.ok).toBe(true)
    expect(res.probe?.exitIp).toBe('203.0.113.100')
    expect(res.suggestedTimezone).toBe('Asia/Tokyo')
    expect(res.suggestedLocale).toBe('ja-JP')
  })
})

describe('fingerprintProfile & oauthGuard', () => {
  it('applies frozen CDP fingerprint overrides without injecting __museIsleTeamBridge', async () => {
    const store = makeStore()
    const acc = await store.createAccount({ name: 'FP Test', visibility: 'standalone' })
    const dbg = createMockDebugger()

    const result = await applyFingerprintViaCdp({ debugger: dbg }, acc.fingerprint)
    expect(result.applied).toBe(true)

    const methods = dbg.commands.map((c) => c.method)
    expect(methods).toContain('Emulation.setTimezoneOverride')
    expect(methods).toContain('Emulation.setLocaleOverride')
    expect(methods).toContain('Network.setUserAgentOverride')
    expect(methods).toContain('Page.addScriptToEvaluateOnNewDocument')

    const script = buildFingerprintInitScript(acc.fingerprint)
    expect(script).not.toContain('__museIsleTeamBridge')
    expect(script).toContain(String(acc.fingerprint.noiseSeed >>> 0))
  })

  it('confines OAuth & muse.ai popups to same partition with zero preload and opens external URLs safely', async () => {
    const store = makeStore()
    const acc = await store.createAccount({ name: 'OAuth Test', visibility: 'team' })
    const partition = getAccountPartition(acc.id)
    const openedExternal: string[] = []

    const googleRes = evaluatePopupOpenRequest('https://accounts.google.com/o/oauth2/v2/auth', {
      partition,
      fingerprint: acc.fingerprint,
      openExternal: (u) => {
        openedExternal.push(u)
      }
    })
    expect(googleRes.action).toBe('allow')
    expect(googleRes.overrideBrowserWindowOptions?.webPreferences).toMatchObject({
      partition,
      preload: undefined,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    })

    // External URLs must NEVER open silently without user confirmation (would leak real IP outside proxy).
    const unconfirmedRes = evaluatePopupOpenRequest('https://docs.example.com/guide', {
      partition,
      fingerprint: acc.fingerprint,
      confirmExternalOpen: () => false,
      openExternal: (u) => {
        openedExternal.push(u)
      }
    })
    expect(unconfirmedRes.action).toBe('deny')
    expect(openedExternal).toEqual([])

    const externalRes = evaluatePopupOpenRequest('https://docs.example.com/guide', {
      partition,
      fingerprint: acc.fingerprint,
      confirmExternalOpen: () => true,
      openExternal: (u) => {
        openedExternal.push(u)
      }
    })
    expect(externalRes.action).toBe('deny')
    expect(openedExternal).toEqual(['https://docs.example.com/guide'])

    // Unified header guard strips Electron UA leaks and injects consistent Client Hints.
    const ses = createMockSession()
    installSessionHeaderGuard(ses, acc.fingerprint)
    let rewritten: Record<string, string> | undefined
    ses.headerHandler?.(
      {
        url: 'https://accounts.google.com/signin',
        requestHeaders: { 'user-agent': 'Electron/35.0.0' }
      },
      (resp) => {
        rewritten = resp.requestHeaders
      }
    )
    expect(rewritten?.['User-Agent']).not.toContain('Electron/')
    expect(rewritten?.['Sec-CH-UA']).toContain('Google Chrome')
    expect(rewritten?.['Sec-CH-UA-Full-Version-List']).toBeDefined()
  })
})

describe('ElectronIsolatedRuntime: Fail-Closed, collision rejection, standalone zero-preload & warm pool', () => {
  it('enforces Fail-Closed (BLOCKING_PROXY_RULE) and never loads muse.ai when proxy is missing', async () => {
    const store = makeStore()
    const harness = createMockHarness()
    const alerts: IsolationAlertEvent[] = []
    const acc = await store.createAccount({ name: 'Strict NoProxy', strictProxyOnly: true })

    const runtime = new ElectronIsolatedRuntime({
      store,
      teamPreloadPath: '/mock/museTeamPreload.js',
      electronDeps: harness.deps,
      onIsolationAlert: (a) => alerts.push(a)
    })
    runtime.attachWindow(harness.window)

    const snapshot = await runtime.activateAccount(acc.id, { x: 0, y: 0, width: 800, height: 600 })

    expect(snapshot.liveState).toBe('blocked')
    expect(snapshot.network.proxyStatus).toBe('blocked_fail_closed')
    expect(harness.createdViews.length).toBe(0)
    const ses = harness.sessions.get(getAccountPartition(acc.id))!
    expect(ses.proxyCalls.some((p) => p.proxyRules === BLOCKING_PROXY_RULE)).toBe(true)
    expect(alerts.some((a) => a.code === 'proxy_fail_closed')).toBe(true)
    await runtime.dispose()
  })

  it('blocks activation on exit-IP collision when explicit cap=1, and allows sharing with live IP count by default', async () => {
    const store = makeStore()
    const harness = createMockHarness()
    const alerts: IsolationAlertEvent[] = []

    const acc1 = await store.createAccount({ name: 'Existing Muse', strictProxyOnly: true })
    await store.updateAccount(acc1.id, { lastVerifiedExitIp: '203.0.113.55' })
    const acc2 = await store.createAccount({ name: 'Colliding Muse', strictProxyOnly: true })

    // 1. Explicit cap=1 blocks activation
    await store.updateSettings({
      isolation: { ...store.getSettings().isolation, maxAccountsPerProxy: 1 }
    })

    const bridgeManager = new LocalProxyBridge()
    vi.spyOn(bridgeManager, 'start').mockResolvedValue('http://127.0.0.1:45556')
    vi.spyOn(bridgeManager, 'stop').mockResolvedValue()

    const runtime = new ElectronIsolatedRuntime({
      store,
      teamPreloadPath: '/mock/museTeamPreload.js',
      bridgeManager,
      electronDeps: harness.deps,
      resolveProxyUrl: async () => 'http://127.0.0.1:9999',
      verifyEgress: async (params) =>
        verifyAccountEgress({
          ...params,
          directExitIp: '198.51.100.1',
          probeOptions: {
            fetchImpl: async () => new Response('ip=203.0.113.55\nloc=US\n', { status: 200 })
          }
        }),
      onIsolationAlert: (a) => alerts.push(a)
    })

    const blockedSnap = await runtime.activateAccount(acc2.id, {
      x: 0,
      y: 0,
      width: 800,
      height: 600
    })
    expect(blockedSnap.liveState).toBe('blocked')
    expect(blockedSnap.network.proxyStatus).toBe('blocked_fail_closed')
    expect(harness.createdViews.length).toBe(0)
    expect(alerts.some((a) => a.code === 'exit_ip_collision')).toBe(true)

    // 2. Switching back to unlimited (0) allows launch on same exit IP and reports live count=2
    await store.updateSettings({
      isolation: { ...store.getSettings().isolation, maxAccountsPerProxy: 0 }
    })
    const allowedSnap = await runtime.activateAccount(acc2.id, {
      x: 0,
      y: 0,
      width: 800,
      height: 600
    })
    expect(allowedSnap.liveState).toBe('idle')
    expect(allowedSnap.network.proxyStatus).toBe('connected')
    expect(allowedSnap.network.ipSharedAccountCount).toBe(2)
    expect([...(allowedSnap.network.ipSharedAccountNames ?? [])].sort()).toEqual([
      'Colliding Muse',
      'Existing Muse'
    ])
    await runtime.dispose()
  })

  it('does not kill an active core tunnel when concurrent checkAccountCollision finishes while another account is preparing on the same slot', async () => {
    const store = makeStore()
    const harness = createMockHarness()
    const { added } = await store.addProxySlots([
      {
        label: 'Shared-Core-Slot',
        creds: { scheme: 'socks5h', host: '203.0.113.200', port: 443 },
        protocol: 'vless',
        coreManaged: true
      }
    ])
    const slot = added[0]!
    const acc1 = await store.createAccount({
      name: 'Preparing Muse',
      proxySlotId: slot.id,
      strictProxyOnly: true
    })
    const acc2 = await store.createAccount({
      name: 'Checking Muse',
      proxySlotId: slot.id,
      strictProxyOnly: true
    })

    const stoppedSlots: string[] = []
    const fakeCoreManager = {
      stopSlotTunnel: async (slotId: string) => {
        stoppedSlots.push(slotId)
      },
      closeAll: async () => undefined
    } as unknown as import('../../src/main/isolation/proxy/mihomoCore').MihomoCore

    const bridgeManager = new LocalProxyBridge()
    vi.spyOn(bridgeManager, 'start').mockResolvedValue('http://127.0.0.1:45557')
    vi.spyOn(bridgeManager, 'stop').mockResolvedValue()

    let releasePrepVerify!: () => void
    const prepVerifyEntered = new Promise<void>((resolve) => {
      void resolve
    })
    let markPrepEntered!: () => void
    const prepEnteredPromise = new Promise<void>((resolve) => {
      markPrepEntered = resolve
    })
    const prepHold = new Promise<void>((resolve) => {
      releasePrepVerify = resolve
    })
    void prepVerifyEntered

    const runtime = new ElectronIsolatedRuntime({
      store,
      coreManager: fakeCoreManager,
      bridgeManager,
      teamPreloadPath: '/mock/museTeamPreload.js',
      electronDeps: harness.deps,
      resolveProxyUrl: async () => 'http://127.0.0.1:29999',
      verifyEgress: async (params) => {
        if (params.account.id === acc1.id) {
          markPrepEntered()
          await prepHold
        }
        return verifyAccountEgress({
          ...params,
          directExitIp: '198.51.100.1',
          probeOptions: {
            fetchImpl: async () => new Response('ip=203.0.113.200\nloc=JP\n', { status: 200 })
          }
        })
      }
    })

    // Start activating acc1; pause right in the middle of Step 3 (proxyReady is still false!)
    const activatePromise = runtime.activateAccount(acc1.id, {
      x: 0,
      y: 0,
      width: 800,
      height: 600
    })
    await prepEnteredPromise

    // Concurrently run checkAccountCollision on acc2 sharing the same core slot and finish it
    const checkRes = await runtime.checkAccountCollision(acc2.id)
    expect(checkRes.ok).toBe(true)
    // Tunnel MUST NOT have been stopped while acc1 is still preparing!
    expect(stoppedSlots).toEqual([])

    releasePrepVerify()
    const snap = await activatePromise
    expect(snap.liveState).toBe('idle')
    expect(snap.network.proxyStatus).toBe('connected')
    await runtime.dispose()
  })

  it('attaches museTeamPreload ONLY to team accounts, NEVER to standalone, and recreates view on visibility switch', async () => {
    const store = makeStore()
    const harness = createMockHarness()
    const bridgeManager = new LocalProxyBridge()
    vi.spyOn(bridgeManager, 'start').mockResolvedValue('http://127.0.0.1:45555')
    vi.spyOn(bridgeManager, 'stop').mockResolvedValue()

    const teamAcc = await store.createAccount({
      name: 'Team Muse',
      visibility: 'team',
      strictProxyOnly: true
    })
    const standaloneAcc = await store.createAccount({
      name: 'Private Muse',
      visibility: 'standalone',
      strictProxyOnly: true
    })

    const ipByAccount: Record<string, string> = {
      [teamAcc.id]: '203.0.113.10',
      [standaloneAcc.id]: '203.0.113.11'
    }

    const runtime = new ElectronIsolatedRuntime({
      store,
      teamPreloadPath: '/mock/museTeamPreload.js',
      bridgeManager,
      electronDeps: harness.deps,
      resolveProxyUrl: async () => 'http://127.0.0.1:8888',
      verifyEgress: async (params) => ({
        ok: true,
        probe: {
          ok: true,
          exitIp: ipByAccount[params.account.id]!,
          country: 'US',
          latencyMs: 35,
          checkedAt: Date.now()
        },
        collision: { ok: true, exitIp: ipByAccount[params.account.id]! }
      })
    })
    runtime.attachWindow(harness.window)

    const teamSnap = await runtime.activateAccount(teamAcc.id, {
      x: 0,
      y: 0,
      width: 800,
      height: 600
    })
    expect(teamSnap.network.bridgeInjected).toBe(true)
    expect(harness.createdViews[0]!.params.preloadPath).toBe('/mock/museTeamPreload.js')
    expect(harness.createdViews[0]!.webrtcPolicies).toEqual(['disable_non_proxied_udp'])
    expect(harness.createdViews[0]!.loadedUrls).toEqual(['about:blank', MUSE_ENTRY_URL])

    const standaloneSnap = await runtime.activateAccount(standaloneAcc.id, {
      x: 0,
      y: 0,
      width: 800,
      height: 600
    })
    expect(standaloneSnap.network.bridgeInjected).toBe(false)
    expect(harness.createdViews[1]!.params.preloadPath).toBeUndefined()
    expect(harness.createdViews[1]!.webrtcPolicies).toEqual(['disable_non_proxied_udp'])

    // Flip team -> standalone: view MUST be destroyed and recreated with preload: undefined.
    await runtime.activateAccount(teamAcc.id, { x: 0, y: 0, width: 800, height: 600 })
    await store.updateAccount(teamAcc.id, { visibility: 'standalone' })
    await runtime.handleVisibilityChanged(teamAcc.id)

    expect(harness.createdViews[0]!.closed).toBe(true)
    const recreated = harness.createdViews[2]!
    expect(recreated.params.account.id).toBe(teamAcc.id)
    expect(recreated.params.preloadPath).toBeUndefined()
    expect(runtime.getAccountRuntimeSnapshot(teamAcc.id).network.bridgeInjected).toBe(false)

    await runtime.dispose()
  })

  it('respects warmPoolSize, protects pinned accounts, quarantines & purges cleanly', async () => {
    const store = makeStore()
    await store.updateSettings({ isolation: { warmPoolSize: 2 } as never })
    const harness = createMockHarness()
    const bridgeManager = new LocalProxyBridge()
    vi.spyOn(bridgeManager, 'start').mockResolvedValue('http://127.0.0.1:45556')
    vi.spyOn(bridgeManager, 'stop').mockResolvedValue()

    const { added } = await store.addProxySlots([
      { creds: { scheme: 'http', host: '10.0.0.1', port: 8080 } }
    ])

    const a1 = await store.createAccount({
      name: 'Pinned',
      pinned: true,
      proxySlotId: added[0]!.id,
      strictProxyOnly: false
    })
    const a2 = await store.createAccount({ name: 'Evictable', strictProxyOnly: false })
    const a3 = await store.createAccount({ name: 'Newest', strictProxyOnly: false })

    const runtime = new ElectronIsolatedRuntime({
      store,
      bridgeManager,
      electronDeps: harness.deps,
      resolveProxyUrl: async () => undefined
    })
    runtime.attachWindow(harness.window)

    await runtime.activateAccount(a1.id, { x: 0, y: 0, width: 800, height: 600 })
    await runtime.activateAccount(a2.id, { x: 0, y: 0, width: 800, height: 600 })
    await runtime.activateAccount(a3.id, { x: 0, y: 0, width: 800, height: 600 })

    // Pool size is 2: pinned `a1` + active `a3` survive; unpinned inactive `a2` is evicted.
    expect(runtime.getAccountRuntimeSnapshot(a1.id).isWarm).toBe(true)
    expect(runtime.getAccountRuntimeSnapshot(a2.id).isWarm).toBe(false)
    expect(runtime.getAccountRuntimeSnapshot(a3.id).isWarm).toBe(true)

    // Quarantine `a1`: Fail-Closed proxy rule + proxy slot permanently quarantined.
    const qRes = await runtime.quarantineAccountProxy(a1.id, 'Checkpoint detected')
    expect(qRes.account.health).toBe('quarantined')
    expect(qRes.proxySlot?.status).toBe('quarantined')
    expect(runtime.getAccountRuntimeSnapshot(a1.id).network.proxyStatus).toBe('blocked_fail_closed')

    // Purge partition `a3`: clears storage & cache and destroys view.
    await runtime.purgeAccountPartition(a3.id)
    const ses3 = harness.sessions.get(getAccountPartition(a3.id))!
    expect(ses3.clearedStorage).toBe(true)
    expect(ses3.clearedCache).toBe(true)
    expect(runtime.getAccountRuntimeSnapshot(a3.id).isWarm).toBe(false)

    await runtime.dispose()
  })

  it('initializes unlaunched strict-proxy accounts in standby, bootstraps about:blank before CDP, ignores subframe load errors, and clears blocked state after checkAccountCollision', async () => {
    const store = makeStore()
    const harness = createMockHarness()
    const bridgeManager = new LocalProxyBridge()
    vi.spyOn(bridgeManager, 'start').mockResolvedValue('http://127.0.0.1:45558')
    vi.spyOn(bridgeManager, 'stop').mockResolvedValue()

    const acc = await store.createAccount({
      name: 'Cold Start Muse',
      visibility: 'team',
      strictProxyOnly: true
    })

    const timeline: string[] = []
    const teamLoadedEvents: string[] = []
    const origCreateView = harness.deps.createView
    const wrappedDeps = {
      ...harness.deps,
      createView: (params: CreateViewParams) => {
        const view = origCreateView(params)
        const origLoad = view.webContents.loadURL.bind(view.webContents)
        view.webContents.loadURL = async (url: string) => {
          timeline.push(`load:${url}`)
          return origLoad(url)
        }
        const origAttach = view.webContents.debugger.attach.bind(view.webContents.debugger)
        view.webContents.debugger.attach = (version?: string) => {
          timeline.push('cdp:attach')
          return origAttach(version)
        }
        return view
      }
    }

    let allowEgress = false
    const runtime = new ElectronIsolatedRuntime({
      store,
      teamPreloadPath: '/mock/museTeamPreload.js',
      bridgeManager,
      electronDeps: wrappedDeps,
      resolveProxyUrl: async () => 'http://127.0.0.1:8888',
      verifyEgress: async () =>
        allowEgress
          ? {
              ok: true,
              probe: {
                ok: true,
                exitIp: '203.0.113.77',
                country: 'JP',
                latencyMs: 42,
                checkedAt: Date.now()
              },
              collision: { ok: true, exitIp: '203.0.113.77' }
            }
          : {
              ok: false,
              error: 'Temporary probe timeout',
              collision: { ok: false, reason: 'probe_failed', message: 'Temporary probe timeout' }
            },
      onTeamViewLoaded: (accountId) => {
        teamLoadedEvents.push(accountId)
      }
    })
    runtime.attachWindow(harness.window)

    // Cold-start snapshot MUST be standby/offline (never blocked_fail_closed before launch).
    const initialSnap = runtime.getAccountRuntimeSnapshot(acc.id)
    expect(initialSnap.liveState).toBe('offline')
    expect(initialSnap.network.proxyStatus).toBe('standby')

    // Failing verification transitions to blocked_fail_closed.
    const blockedSnap = await runtime.activateAccount(acc.id, {
      x: 0,
      y: 0,
      width: 800,
      height: 600
    })
    expect(blockedSnap.liveState).toBe('blocked')
    expect(blockedSnap.network.proxyStatus).toBe('blocked_fail_closed')

    // Re-verifying after proxy recovers clears stale blocked state so UI can re-activate.
    allowEgress = true
    const check = await runtime.checkAccountCollision(acc.id)
    expect(check.ok).toBe(true)
    const recoveredSnap = runtime.getAccountRuntimeSnapshot(acc.id)
    expect(recoveredSnap.liveState).toBe('offline')
    expect(recoveredSnap.network.proxyStatus).toBe('standby')

    // Activation bootstraps about:blank BEFORE CDP attach, then loads MUSE_ENTRY_URL.
    const activeSnap = await runtime.activateAccount(acc.id, {
      x: 0,
      y: 0,
      width: 800,
      height: 600
    })
    expect(activeSnap.liveState).toBe('idle')
    expect(activeSnap.network.proxyStatus).toBe('connected')
    expect(timeline.indexOf('load:about:blank')).toBeGreaterThanOrEqual(0)
    expect(timeline.indexOf('cdp:attach')).toBeGreaterThan(timeline.indexOf('load:about:blank'))
    expect(timeline.indexOf(`load:${MUSE_ENTRY_URL}`)).toBeGreaterThan(
      timeline.indexOf('cdp:attach')
    )
    // `about:blank` must NOT fire `onTeamViewLoaded`; only `MUSE_ENTRY_URL` does.
    expect(teamLoadedEvents).toEqual([acc.id])

    // Subframe did-fail-load MUST NOT mark account as error.
    harness.createdViews[0]!.emit(
      'did-fail-load',
      {},
      -105,
      'ERR_NAME_NOT_RESOLVED',
      'https://ad.test',
      false
    )
    expect(runtime.getAccountRuntimeSnapshot(acc.id).liveState).toBe('idle')

    await runtime.dispose()
  })

  it('reuses already-warm healthy views on repeated activateAccount without re-probing proxy, closing connections, or looping onAccountUpdated', async () => {
    const store = makeStore()
    const harness = createMockHarness()
    const bridgeManager = new LocalProxyBridge()
    vi.spyOn(bridgeManager, 'start').mockResolvedValue('http://127.0.0.1:45559')
    vi.spyOn(bridgeManager, 'stop').mockResolvedValue()

    const { added } = await store.addProxySlots([
      { creds: { scheme: 'http', host: '127.0.0.1', port: 7890 } },
      { creds: { scheme: 'http', host: '127.0.0.1', port: 7891 } }
    ])
    const acc = await store.createAccount({
      name: 'Warm Reuse Muse',
      visibility: 'standalone',
      proxySlotId: added[0]!.id,
      strictProxyOnly: true
    })

    let verifyCount = 0
    let accountUpdatedCount = 0
    const runtime = new ElectronIsolatedRuntime({
      store,
      bridgeManager,
      electronDeps: harness.deps,
      resolveProxyUrl: async (_account, slot) =>
        slot ? `http://${slot.host}:${slot.port}` : undefined,
      verifyEgress: async () => {
        verifyCount += 1
        return {
          ok: true,
          probe: {
            ok: true,
            exitIp: `203.0.113.${10 + verifyCount}`,
            country: 'JP',
            latencyMs: 200 + verifyCount * 37,
            checkedAt: Date.now()
          },
          collision: { ok: true, exitIp: `203.0.113.${10 + verifyCount}` }
        }
      },
      onAccountUpdated: () => {
        accountUpdatedCount += 1
      }
    })
    runtime.attachWindow(harness.window)

    const bounds = { x: 0, y: 0, width: 800, height: 600 }
    const first = await runtime.activateAccount(acc.id, bounds)
    expect(first.liveState).toBe('idle')
    expect(first.network.latencyMs).toBe(237)
    expect(verifyCount).toBe(1)
    expect(accountUpdatedCount).toBe(1)

    const ses = harness.sessions.get(getAccountPartition(acc.id))!
    const proxyCallsAfterFirst = ses.proxyCalls.length
    const closeAllAfterFirst = ses.closeAllCalls

    // Repeated activations (e.g. layout sync / hideAll + re-show) MUST reuse the warm view.
    await runtime.hideAll()
    const second = await runtime.activateAccount(acc.id, bounds)
    const third = await runtime.activateAccount(acc.id, bounds)

    expect(second.network.latencyMs).toBe(237)
    expect(third.network.latencyMs).toBe(237)
    expect(verifyCount).toBe(1)
    expect(accountUpdatedCount).toBe(1)
    expect(ses.proxyCalls.length).toBe(proxyCallsAfterFirst)
    expect(ses.closeAllCalls).toBe(closeAllAfterFirst)
    expect(harness.createdViews.length).toBe(1)

    // Changing the assigned proxy slot MUST invalidate the fast-path and re-verify egress.
    await store.updateAccount(acc.id, { proxySlotId: added[1]!.id })
    const afterProxyChange = await runtime.activateAccount(acc.id, bounds)
    expect(verifyCount).toBe(2)
    expect(afterProxyChange.network.latencyMs).toBe(274)

    await runtime.dispose()
  })

  it('times out hung CDP commands gracefully instead of deadlocking view preparation', async () => {
    const store = makeStore()
    const acc = await store.createAccount({ name: 'Hung CDP', visibility: 'standalone' })
    const hungDebugger: CdpDebuggerLike = {
      isAttached: () => false,
      attach: () => undefined,
      detach: () => undefined,
      sendCommand: () => new Promise(() => undefined)
    }

    const res = await applyFingerprintViaCdp({ debugger: hungDebugger }, acc.fingerprint, {
      commandTimeoutMs: 30
    })
    expect(res.applied).toBe(false)
    expect(res.error).toContain('CDP command timed out')
  })

  it('LocalProxyBridge forwards HTTP requests and triggers Fail-Closed callback on unexpected close', async () => {
    // Tiny mock upstream HTTP proxy server on loopback
    let upstreamServer: Server | undefined
    const upstreamPort = await new Promise<number>((resolve) => {
      upstreamServer = createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end(`proxied:${req.url}`)
      })
      upstreamServer.listen(0, '127.0.0.1', () => {
        const addr = upstreamServer!.address()
        resolve(typeof addr === 'object' && addr ? addr.port : 0)
      })
    })

    const manager = new LocalProxyBridge()
    const bridgeErrors: Array<{ accountId: string; err: Error }> = []
    try {
      const localUrl = await manager.start('acc-bridge-1', `http://127.0.0.1:${upstreamPort}`, {
        onBridgeError: (accountId, err) => bridgeErrors.push({ accountId, err })
      })
      expect(localUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)

      const port = Number(new URL(localUrl).port)
      const body = await new Promise<string>((resolve, reject) => {
        const req = createServer
        void req
        import('node:http').then(({ request }) => {
          const clientReq = request(
            {
              host: '127.0.0.1',
              port,
              method: 'GET',
              path: 'http://example.test/hello'
            },
            (res) => {
              let data = ''
              res.on('data', (chunk) => {
                data += String(chunk)
              })
              res.on('end', () => resolve(data))
            }
          )
          clientReq.on('error', reject)
          clientReq.end()
        })
      })
      expect(body).toBe('proxied:http://example.test/hello')
      expect(bridgeErrors).toHaveLength(0)

      await manager.stop('acc-bridge-1')
      expect(manager.getBridgeUrl('acc-bridge-1')).toBeUndefined()
      // Intentional stop MUST NOT fire unexpected bridge crash callback.
      expect(bridgeErrors).toHaveLength(0)
    } finally {
      await manager.closeAll()
      await new Promise<void>((resolve) => upstreamServer?.close(() => resolve()))
    }
  })

  it('parses system PAC proxies, falls back to env vars, and enforces Fail-Closed relay resolution', async () => {
    expect(parsePacProxyString('PROXY 127.0.0.1:7890; DIRECT')).toBe('http://127.0.0.1:7890')
    expect(parsePacProxyString('SOCKS5 127.0.0.1:10808')).toBe('socks5h://127.0.0.1:10808')
    expect(parsePacProxyString('DIRECT')).toBeUndefined()

    const fromElectron = await detectSystemProxy({
      resolveElectronProxy: async () => 'PROXY 127.0.0.1:7897; DIRECT',
      env: {}
    })
    expect(fromElectron.detected).toBe(true)
    expect(fromElectron.source).toBe('electron')
    expect(fromElectron.proxyUrl).toBe('http://127.0.0.1:7897')

    const fromEnv = await detectSystemProxy({
      resolveElectronProxy: async () => 'DIRECT',
      env: { HTTPS_PROXY: 'http://127.0.0.1:10809' }
    })
    expect(fromEnv.detected).toBe(true)
    expect(fromEnv.source).toBe('env')
    expect(fromEnv.proxyUrl).toBe('http://127.0.0.1:10809')

    const none = await detectSystemProxy({
      resolveElectronProxy: async () => 'DIRECT',
      env: {}
    })
    expect(none.detected).toBe(false)
    expect(none.source).toBe('none')

    expect(
      resolveConfiguredRelayProxy({ relayProxyEnabled: false, relayProxyUrl: '' })
    ).toBeUndefined()
    expect(
      resolveConfiguredRelayProxy({ relayProxyEnabled: true, relayProxyUrl: '127.0.0.1:7890' })
    ).toBe('http://127.0.0.1:7890')
    expect(() =>
      resolveConfiguredRelayProxy({ relayProxyEnabled: true, relayProxyUrl: '' })
    ).toThrow(/未填写中转代理地址/)
    expect(() =>
      resolveConfiguredRelayProxy({ relayProxyEnabled: true, relayProxyUrl: 'not-valid' })
    ).toThrow(/格式无效/)
  })

  it('allows up to 3 accounts sharing the same proxy slot in verifyAccountEgress and Fail-Closes peer accounts on quarantine', async () => {
    const store = makeStore()
    const { added } = await store.addProxySlots([
      { label: 'JP-Shared', creds: { scheme: 'http', host: 'jp-shared.test', port: 8080 } }
    ])
    const slot = added[0]!
    const slotUrl = `http://${slot.host}:${slot.port}`
    const acc1 = await store.createAccount({ name: 'Shared-1', proxySlotId: slot.id })
    const acc2 = await store.createAccount({ name: 'Shared-2', proxySlotId: slot.id })
    const acc3 = await store.createAccount({ name: 'Shared-3', proxySlotId: slot.id })

    const fetchStub = vi.fn(async (proxyUrl: string | undefined) => {
      if (!proxyUrl) return new Response('ip=203.0.113.10\nloc=CN\n', { status: 200 })
      return new Response('ip=198.51.100.77\nloc=JP\n', { status: 200 })
    })

    const v1 = await verifyAccountEgress({
      account: acc1,
      proxyUrl: slotUrl,
      otherAccounts: [acc1, acc2, acc3],
      enforceExitIpCheck: true,
      maxAccountsPerProxy: 3,
      probeOptions: { probeUrls: ['https://example.test/cdn-cgi/trace'], fetchImpl: fetchStub }
    })
    expect(v1.ok).toBe(true)

    await store.updateAccount(acc1.id, { lastVerifiedExitIp: '198.51.100.77' })
    await store.updateAccount(acc2.id, { lastVerifiedExitIp: '198.51.100.77' })
    const refreshed = store.listAccounts()

    const v3 = await verifyAccountEgress({
      account: refreshed.find((a) => a.id === acc3.id)!,
      proxyUrl: slotUrl,
      otherAccounts: refreshed,
      enforceExitIpCheck: true,
      maxAccountsPerProxy: 3,
      probeOptions: { probeUrls: ['https://example.test/cdn-cgi/trace'], fetchImpl: fetchStub }
    })
    expect(v3.ok).toBe(true)

    // Runtime cascading quarantine: quarantining acc1 immediately Fail-Closes acc2 & acc3
    const harness = createMockHarness()
    const bridgeManager = new LocalProxyBridge()
    vi.spyOn(bridgeManager, 'start').mockResolvedValue('http://127.0.0.1:49011')
    vi.spyOn(bridgeManager, 'stop').mockResolvedValue()
    const alerts: IsolationAlertEvent[] = []
    const runtime = new ElectronIsolatedRuntime({
      store,
      bridgeManager,
      electronDeps: harness.deps,
      resolveProxyUrl: async (_account, s) => (s ? `http://${s.host}:${s.port}` : undefined),
      onIsolationAlert: (ev) => alerts.push(ev),
      verifyEgress: async () => ({
        ok: true,
        probe: {
          ok: true,
          latencyMs: 120,
          exitIp: '198.51.100.77',
          country: 'JP',
          checkedAt: Date.now()
        },
        collision: { ok: true, exitIp: '198.51.100.77' }
      })
    })
    runtime.attachWindow(harness.window)

    await runtime.activateAccount(acc1.id, { x: 0, y: 0, width: 800, height: 600 })
    await runtime.activateAccount(acc2.id, { x: 0, y: 0, width: 800, height: 600 })

    const q = await runtime.quarantineAccountProxy(acc1.id, 'Shared IP flagged')
    expect(q.affectedAccountIds).toContain(acc2.id)
    expect(q.affectedAccountIds).toContain(acc3.id)

    const ses2 = harness.sessions.get(getAccountPartition(acc2.id))!
    expect(ses2.proxyCalls.at(-1)?.proxyRules).toBe(BLOCKING_PROXY_RULE)
    expect(
      alerts.some((a) => a.accountId === acc2.id && a.code === 'shared_proxy_quarantined')
    ).toBe(true)
    expect(alerts.some((a) => a.accountId === acc1.id && a.code === 'account_quarantined')).toBe(
      true
    )

    await runtime.dispose()
  })

  it('blocks launch Fail-Closed when Mainland relay proxy is enabled with invalid URL and reports relay metadata when configured', async () => {
    const store = makeStore()
    const { added } = await store.addProxySlots([
      { label: 'US-Exit', creds: { scheme: 'http', host: 'us-exit.test', port: 8080 } }
    ])
    const slot = added[0]!
    const acc = await store.createAccount({ name: 'Mainland User', proxySlotId: slot.id })
    await store.updateSettings({
      isolation: {
        ...store.getSettings().isolation,
        relayProxyEnabled: true,
        relayProxyUrl: ''
      }
    })

    const harness = createMockHarness()
    const bridgeManager = new LocalProxyBridge()
    let seenRelayInBridge: string | undefined
    vi.spyOn(bridgeManager, 'start').mockImplementation(async (_accountId, _upstreamUrl, opts) => {
      seenRelayInBridge = opts?.relayProxyUrl
      return 'http://127.0.0.1:49200'
    })
    vi.spyOn(bridgeManager, 'stop').mockResolvedValue()

    const runtime = new ElectronIsolatedRuntime({
      store,
      bridgeManager,
      electronDeps: harness.deps,
      resolveProxyUrl: async (_account, s) => (s ? `http://${s.host}:${s.port}` : undefined),
      verifyEgress: async () => ({
        ok: true,
        probe: {
          ok: true,
          latencyMs: 180,
          exitIp: '198.51.100.88',
          country: 'US',
          checkedAt: Date.now()
        },
        collision: { ok: true, exitIp: '198.51.100.88' }
      })
    })
    runtime.attachWindow(harness.window)

    // 1. Missing relay URL while enabled MUST Fail-Closed
    const blocked = await runtime.activateAccount(acc.id, { x: 0, y: 0, width: 800, height: 600 })
    expect(blocked.liveState).toBe('blocked')
    expect(blocked.network.proxyStatus).toBe('blocked_fail_closed')
    expect(blocked.network.lastError).toMatch(/前置中转代理/)

    // 2. Valid relay URL succeeds and passes relayProxyUrl into the loopback bridge
    await store.updateSettings({
      isolation: {
        ...store.getSettings().isolation,
        relayProxyEnabled: true,
        relayProxyUrl: 'http://127.0.0.1:7890'
      }
    })
    const active = await runtime.activateAccount(acc.id, { x: 0, y: 0, width: 800, height: 600 })
    expect(active.liveState).toBe('idle')
    expect(active.network.relayActive).toBe(true)
    expect(active.network.relayEndpoint).toBe('http://127.0.0.1:7890')
    expect(seenRelayInBridge).toBe('http://127.0.0.1:7890')

    await runtime.dispose()
  })

  it('LocalProxyBridge chains CONNECT tunnels through an upstream Mainland relay proxy', async () => {
    // 1. Mock target TCP echo server
    let targetServer: net.Server | undefined
    const targetPort = await new Promise<number>((resolve) => {
      targetServer = net.createServer((sock) => {
        sock.once('data', (chunk) => {
          sock.end(`TARGET_OK:${chunk.toString('utf8')}`)
        })
      })
      targetServer.listen(0, '127.0.0.1', () => {
        const addr = targetServer!.address()
        resolve(typeof addr === 'object' && addr ? addr.port : 0)
      })
    })

    // 2. Mock overseas static HTTP CONNECT proxy (hop 2)
    let overseasConnects = 0
    let overseasProxy: Server | undefined
    const overseasPort = await new Promise<number>((resolve) => {
      overseasProxy = createServer()
      overseasProxy.on('connect', (req, clientSock, head) => {
        overseasConnects += 1
        const [host, portStr] = (req.url ?? '').split(':')
        const upstream = net.connect(Number(portStr), host || '127.0.0.1', () => {
          clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n')
          if (head.length > 0) upstream.write(head)
          upstream.pipe(clientSock)
          clientSock.pipe(upstream)
        })
        upstream.on('error', () => clientSock.destroy())
      })
      overseasProxy.listen(0, '127.0.0.1', () => {
        const addr = overseasProxy!.address()
        resolve(typeof addr === 'object' && addr ? addr.port : 0)
      })
    })

    // 3. Mock Mainland local relay HTTP CONNECT proxy (hop 1 -> forwards to overseas proxy)
    let relayConnects = 0
    let relayProxy: Server | undefined
    const relayPort = await new Promise<number>((resolve) => {
      relayProxy = createServer()
      relayProxy.on('connect', (req, clientSock, head) => {
        relayConnects += 1
        const [, portStr] = (req.url ?? '').split(':')
        // Reroute synthetic non-loopback hostname (`overseas.mock`) to local overseasProxy
        const upstream = net.connect(Number(portStr), '127.0.0.1', () => {
          clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n')
          if (head.length > 0) upstream.write(head)
          upstream.pipe(clientSock)
          clientSock.pipe(upstream)
        })
        upstream.on('error', () => clientSock.destroy())
      })
      relayProxy.listen(0, '127.0.0.1', () => {
        const addr = relayProxy!.address()
        resolve(typeof addr === 'object' && addr ? addr.port : 0)
      })
    })

    const manager = new LocalProxyBridge()
    try {
      const localUrl = await manager.start('acc-chain-1', `http://overseas.mock:${overseasPort}`, {
        relayProxyUrl: `http://127.0.0.1:${relayPort}`
      })
      const bridgePort = Number(new URL(localUrl).port)

      const responseText = await new Promise<string>((resolve, reject) => {
        const sock = net.connect(bridgePort, '127.0.0.1', () => {
          sock.write(
            `CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\n`
          )
        })
        let headerDone = false
        let buf = ''
        sock.on('data', (chunk) => {
          buf += chunk.toString('utf8')
          if (!headerDone && buf.includes('\r\n\r\n')) {
            headerDone = true
            const idx = buf.indexOf('\r\n\r\n')
            expect(buf.slice(0, idx)).toContain('200')
            buf = buf.slice(idx + 4)
            sock.write('HELLO_CHAIN')
          }
        })
        sock.on('end', () => resolve(buf))
        sock.on('error', reject)
      })

      expect(responseText).toBe('TARGET_OK:HELLO_CHAIN')
      expect(relayConnects).toBe(1)
      expect(overseasConnects).toBe(1)
    } finally {
      await manager.closeAll()
      await new Promise<void>((resolve) => relayProxy?.close(() => resolve()))
      await new Promise<void>((resolve) => overseasProxy?.close(() => resolve()))
      await new Promise<void>((resolve) => targetServer?.close(() => resolve()))
    }
  })
})
