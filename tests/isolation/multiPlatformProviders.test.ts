import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  getAccountEntryUrl,
  normalizeAccountVisibilityForProvider,
  resolveAccountProvider
} from '@shared/siteProviders'
import type { MuseAccount } from '@shared/types'
import { AccountAvatarService } from '../../src/main/isolation/views/accountAvatarService'
import { LocalProxyBridge } from '../../src/main/isolation/proxy/localProxyBridge'
import {
  attachOAuthPopupGuard,
  evaluatePopupOpenRequest,
  installSessionHeaderGuard,
  isConfinedPopupUrl,
  shouldBlockLoopbackProbe,
  type BeforeRequestDetailsLike,
  type PopupGuardWebContentsLike,
  type SessionHeaderGuardTarget
} from '../../src/main/isolation/views/oauthGuard'
import type {
  BrowserWindowLike,
  WebContentsLike,
  WebContentsViewLike
} from '../../src/main/isolation/views/runtimeProvider'
import { ElectronIsolatedRuntime } from '../../src/main/isolation/views/accountRuntime'
import { MemoryStore } from '../../src/main/memory/memoryStore'
import {
  AccountNotFoundError,
  assertTeamAccount,
  canExposeInMcp,
  canInjectMuseBridge,
  canRecordMemory,
  filterStandaloneAccounts,
  filterTeamAccounts,
  isStandaloneAccount,
  isTeamAccount
} from '../../src/main/security/visibilityGuard'
import { AppStore } from '../../src/main/store/appStore'

const BOUNDS = { x: 0, y: 0, width: 1000, height: 700 }
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Multi-platform siteProviders & AppStore invariants (Muse / Hark / Hey Momo)', () => {
  it('resolves legacy undefined provider to muse and returns accurate entry URLs', () => {
    expect(resolveAccountProvider(undefined)).toBe('muse')
    expect(resolveAccountProvider({ provider: undefined })).toBe('muse')
    expect(resolveAccountProvider('hark')).toBe('hark')
    expect(resolveAccountProvider('heymomo')).toBe('heymomo')

    expect(getAccountEntryUrl('muse')).toBe('https://muse.ai')
    expect(getAccountEntryUrl('hark')).toBe('https://app.hark.com/')
    expect(getAccountEntryUrl('heymomo')).toBe('https://hey-momo.com/app')

    expect(normalizeAccountVisibilityForProvider('muse', 'team')).toBe('team')
    expect(normalizeAccountVisibilityForProvider('muse', 'standalone')).toBe('standalone')
    expect(normalizeAccountVisibilityForProvider('hark', 'team')).toBe('standalone')
    expect(normalizeAccountVisibilityForProvider('heymomo', 'team')).toBe('standalone')
  })

  it('forces standalone visibility for Hark & Hey Momo on create and update even if team is requested', async () => {
    const store = new AppStore(makeTempDir('museisle-providers-store-'))

    const muse = await store.createAccount({ name: '' })
    const hark = await store.createAccount({
      provider: 'hark',
      name: '',
      visibility: 'team'
    })
    const momo = await store.createAccount({
      provider: 'heymomo',
      name: '',
      visibility: 'team'
    })

    expect(muse.provider).toBe('muse')
    expect(muse.name).toBe('Muse 1')
    expect(muse.visibility).toBe('team')

    expect(hark.provider).toBe('hark')
    expect(hark.name).toBe('Hark 1')
    expect(hark.visibility).toBe('standalone')

    expect(momo.provider).toBe('heymomo')
    expect(momo.name).toBe('Momo 1')
    expect(momo.visibility).toBe('standalone')

    // Attempting to flip Hark or Hey Momo to team via updateAccount MUST stay standalone.
    const harkAfter = await store.updateAccount(hark.id, { visibility: 'team' })
    const momoAfter = await store.updateAccount(momo.id, { visibility: 'team' })
    expect(harkAfter.visibility).toBe('standalone')
    expect(momoAfter.visibility).toBe('standalone')
  })

  it('enforces 5-layer VisibilityGuard & MemoryStore airgap even on tampered Hark/Hey Momo accounts', async () => {
    const dir = makeTempDir('museisle-providers-guard-')
    const store = new AppStore(dir)
    const memory = new MemoryStore({ dataDir: dir })

    const museTeam = await store.createAccount({ name: 'Muse Team', visibility: 'team' })
    const harkRaw = await store.createAccount({ provider: 'hark', name: 'Hark Main' })
    const momoRaw = await store.createAccount({ provider: 'heymomo', name: 'Momo Main' })

    // Simulate manually tampered accounts.json with visibility forced to 'team'
    const tamperedHark: MuseAccount = { ...harkRaw, visibility: 'team' }
    const tamperedMomo: MuseAccount = { ...momoRaw, visibility: 'team' }
    const all = [museTeam, tamperedHark, tamperedMomo]

    expect(isTeamAccount(museTeam)).toBe(true)
    expect(isTeamAccount(tamperedHark)).toBe(false)
    expect(isTeamAccount(tamperedMomo)).toBe(false)
    expect(isStandaloneAccount(tamperedHark)).toBe(true)
    expect(isStandaloneAccount(tamperedMomo)).toBe(true)

    expect(canInjectMuseBridge(museTeam)).toBe(true)
    expect(canInjectMuseBridge(tamperedHark)).toBe(false)
    expect(canInjectMuseBridge(tamperedMomo)).toBe(false)

    expect(canRecordMemory(tamperedHark)).toBe(false)
    expect(canRecordMemory(tamperedMomo)).toBe(false)
    expect(canExposeInMcp(tamperedHark)).toBe(false)
    expect(canExposeInMcp(tamperedMomo)).toBe(false)

    expect(filterTeamAccounts(all).map((a) => a.id)).toEqual([museTeam.id])
    expect(filterStandaloneAccounts(all).map((a) => a.id)).toEqual([
      tamperedHark.id,
      tamperedMomo.id
    ])

    expect(() => assertTeamAccount(all, tamperedHark.id)).toThrow(AccountNotFoundError)
    expect(() => assertTeamAccount(all, tamperedMomo.id)).toThrow('Account not found')

    const ctx = memory.buildOrchestratorContext(all, {})
    expect(ctx).toContain('Muse Team')
    expect(ctx).not.toContain('Hark Main')
    expect(ctx).not.toContain('Momo Main')
  })
})

describe('Per-platform OAuth popup confinement', () => {
  it('confines Hark & Hey Momo origins and OAuth providers while isolating cross-platform URLs', () => {
    // Hark allows its own domains, sandbox helpers, and standard OAuth providers
    // Loopback addresses reach this machine, so an `auth.` prefix must not let them in.
    for (const provider of ['muse', 'hark', 'heymomo'] as const) {
      expect(isConfinedPopupUrl('http://auth.localhost:7890/', provider)).toBe(false)
      expect(isConfinedPopupUrl('http://login.localhost./', provider)).toBe(false)
      expect(isConfinedPopupUrl('https://auth.example.com/login', provider)).toBe(true)
    }
    expect(isConfinedPopupUrl('https://app.hark.com/oauth/callback', 'hark')).toBe(true)
    expect(isConfinedPopupUrl('https://assets.hark.com/preview', 'hark')).toBe(true)
    expect(isConfinedPopupUrl('https://sandbox.e2b.dev/view', 'hark')).toBe(true)
    expect(isConfinedPopupUrl('https://room.livekit.cloud/', 'hark')).toBe(true)
    expect(isConfinedPopupUrl('https://accounts.google.com/o/oauth2/v2/auth', 'hark')).toBe(true)
    expect(isConfinedPopupUrl('https://appleid.apple.com/auth/authorize', 'hark')).toBe(true)
    expect(isConfinedPopupUrl('https://idmsa.apple.com/appleauth/auth', 'hark')).toBe(true)
    // Cross-platform or external URLs are NOT confined inside Hark popups
    expect(isConfinedPopupUrl('https://hey-momo.com/app', 'hark')).toBe(false)
    expect(isConfinedPopupUrl('https://muse.ai', 'hark')).toBe(false)
    expect(isConfinedPopupUrl('https://example.com/tracker', 'hark')).toBe(false)

    // Hey Momo allows hey-momo.com + OAuth providers, rejects Hark & external trackers
    expect(isConfinedPopupUrl('https://hey-momo.com/app', 'heymomo')).toBe(true)
    expect(isConfinedPopupUrl('https://api.hey-momo.com/callback', 'heymomo')).toBe(true)
    expect(isConfinedPopupUrl('https://accounts.google.com/signin', 'heymomo')).toBe(true)
    expect(isConfinedPopupUrl('https://appleid.apple.com/auth/authorize', 'heymomo')).toBe(true)
    expect(isConfinedPopupUrl('https://idmsa.apple.com/appleauth/auth', 'heymomo')).toBe(true)
    expect(isConfinedPopupUrl('https://app.hark.com/', 'heymomo')).toBe(false)
    expect(isConfinedPopupUrl('https://example.com/ad', 'heymomo')).toBe(false)
  })

  it('keeps confined popups in the exact account partition with preload=undefined and prompts for external links', async () => {
    const store = new AppStore(makeTempDir('museisle-providers-oauth-'))
    const hark = await store.createAccount({ provider: 'hark', name: 'Hark OAuth' })

    const openExternal = vi.fn()
    const confirmExternalOpen = vi.fn().mockReturnValue(false)

    const allowed = evaluatePopupOpenRequest('https://app.hark.com/login', {
      partition: `persist:muse-${hark.id}`,
      provider: 'hark',
      fingerprint: hark.fingerprint,
      openExternal,
      confirmExternalOpen
    })
    expect(allowed.action).toBe('allow')
    expect(allowed.overrideBrowserWindowOptions?.webPreferences).toMatchObject({
      partition: `persist:muse-${hark.id}`,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: undefined
    })

    const external = evaluatePopupOpenRequest('https://example.com/out', {
      partition: `persist:muse-${hark.id}`,
      provider: 'hark',
      fingerprint: hark.fingerprint,
      openExternal,
      confirmExternalOpen
    })
    expect(external.action).toBe('deny')
    expect(confirmExternalOpen).toHaveBeenCalledWith('https://example.com/out')
    expect(openExternal).not.toHaveBeenCalled()
  })

  it('blocks loopback requests from about:blank popups while preserving non-popup loopback probes', () => {
    // Direct unit checks: popup (`isPopup: true`) must never pivot from about:blank / empty URL to loopback.
    expect(
      shouldBlockLoopbackProbe(
        {
          url: 'http://127.0.0.1:7890/',
          resourceType: 'mainFrame',
          webContents: { getURL: () => 'about:blank' }
        },
        { isPopup: true }
      )
    ).toBe(true)
    expect(
      shouldBlockLoopbackProbe(
        {
          url: 'http://localhost:39391/mcp',
          resourceType: 'mainFrame',
          webContents: { getURL: () => '' }
        },
        { isPopup: true }
      )
    ).toBe(true)
    expect(
      shouldBlockLoopbackProbe(
        {
          url: 'https://accounts.google.com/o/oauth2/v2/auth',
          resourceType: 'mainFrame',
          webContents: { getURL: () => 'about:blank' }
        },
        { isPopup: true }
      )
    ).toBe(false)
    // Non-popup diagnostic mainFrame load from about:blank remains allowed.
    expect(
      shouldBlockLoopbackProbe({
        url: 'http://127.0.0.1:41234/probe',
        resourceType: 'mainFrame',
        webContents: { getURL: () => 'about:blank' }
      })
    ).toBe(false)
  })

  it('blocks popup will-navigate, will-redirect, and session onBeforeRequest to loopback while allowing HTTPS', async () => {
    const store = new AppStore(makeTempDir('museisle-providers-popup-loopback-'))
    const hark = await store.createAccount({ provider: 'hark', name: 'Hark Popup Guard' })

    const noopDebugger = {
      isAttached: () => false,
      attach: () => undefined,
      detach: () => undefined,
      sendCommand: async () => ({})
    }
    const parentListeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const childListeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const parentWc: PopupGuardWebContentsLike = {
      debugger: noopDebugger,
      setWindowOpenHandler: () => undefined,
      on: (event, listener) => {
        const list = parentListeners.get(event) ?? []
        list.push(listener)
        parentListeners.set(event, list)
      }
    }
    const childWc: PopupGuardWebContentsLike & { getURL: () => string } = {
      debugger: noopDebugger,
      getURL: () => 'about:blank',
      setWindowOpenHandler: () => undefined,
      on: (event, listener) => {
        const list = childListeners.get(event) ?? []
        list.push(listener)
        childListeners.set(event, list)
      }
    }

    attachOAuthPopupGuard(parentWc, {
      partition: `persist:muse-${hark.id}`,
      provider: 'hark',
      fingerprint: hark.fingerprint
    })
    for (const fn of parentListeners.get('did-create-window') ?? []) {
      fn({ webContents: childWc })
    }

    const emitChildEvent = (event: 'will-navigate' | 'will-redirect', url: string): boolean => {
      let prevented = false
      const ev = {
        preventDefault: () => {
          prevented = true
        }
      }
      for (const fn of childListeners.get(event) ?? []) {
        fn(ev, url)
      }
      return prevented
    }

    expect(emitChildEvent('will-navigate', 'http://127.0.0.1:7890/')).toBe(true)
    expect(emitChildEvent('will-navigate', 'http://localhost:39391/')).toBe(true)
    expect(emitChildEvent('will-redirect', 'http://127.0.0.1:7890/version')).toBe(true)
    expect(emitChildEvent('will-redirect', 'http://localhost:39391/mcp')).toBe(true)
    expect(emitChildEvent('will-navigate', 'https://accounts.google.com/signin')).toBe(false)
    expect(emitChildEvent('will-redirect', 'https://app.hark.com/oauth/callback')).toBe(false)

    let beforeRequest:
      | ((details: BeforeRequestDetailsLike, cb: (res: { cancel?: boolean }) => void) => void)
      | null = null
    const mockSes: SessionHeaderGuardTarget = {
      webRequest: {
        onBeforeRequest: (listener) => {
          beforeRequest = listener
        },
        onBeforeSendHeaders: () => undefined
      }
    }
    installSessionHeaderGuard(mockSes, hark.fingerprint)

    const evalRequest = (url: string): { cancel?: boolean } => {
      let result: { cancel?: boolean } = {}
      beforeRequest?.({ url, resourceType: 'mainFrame', webContents: childWc }, (res) => {
        result = res
      })
      return result
    }
    expect(evalRequest('http://127.0.0.1:7890/')).toEqual({ cancel: true })
    expect(evalRequest('http://localhost:39391/')).toEqual({ cancel: true })
    expect(evalRequest('https://accounts.google.com/o/oauth2/v2/auth')).toEqual({})
  })

  it('rejects loopback URLs in navigateAccountView while allowing HTTPS navigation', async () => {
    const store = new AppStore(makeTempDir('museisle-providers-nav-loopback-'))
    const hark = await store.createAccount({
      provider: 'hark',
      name: 'Hark Nav Guard',
      strictProxyOnly: false
    })

    const loadURL = vi.fn(async () => undefined)
    const runtime = new ElectronIsolatedRuntime({
      store,
      hostNetwork: { listPhysicalInterfaceNames: () => [], detectHostTun: () => undefined },
      electronDeps: {
        fromPartition: () =>
          ({
            webRequest: {
              onBeforeRequest: () => undefined,
              onBeforeSendHeaders: () => undefined
            },
            setUserAgent: () => undefined,
            setPermissionCheckHandler: () => undefined,
            setPermissionRequestHandler: () => undefined,
            setDevicePermissionHandler: () => undefined,
            setDisplayMediaRequestHandler: () => undefined,
            setProxy: async () => undefined,
            closeAllConnections: async () => undefined
          }) as never,
        createView: () =>
          ({
            webContents: {
              id: 42,
              debugger: {
                isAttached: () => false,
                attach: () => undefined,
                detach: () => undefined,
                sendCommand: async () => ({})
              },
              isDestroyed: () => false,
              loadURL,
              reload: () => undefined,
              getURL: () => 'about:blank',
              getTitle: () => '',
              setUserAgent: () => undefined,
              setWebRTCIPHandlingPolicy: () => undefined,
              openDevTools: () => undefined,
              close: () => undefined,
              executeJavaScript: async () => undefined,
              send: () => undefined,
              setWindowOpenHandler: () => undefined,
              on: () => undefined
            } as unknown as WebContentsLike,
            setBounds: () => undefined,
            setVisible: () => undefined
          }) as WebContentsViewLike
      }
    })

    for (const loopbackUrl of [
      'http://127.0.0.1:7890/',
      'http://localhost:39391/',
      'http://[::1]:7890/',
      'http://auth.localhost:7890/'
    ]) {
      await expect(runtime.navigateAccount(hark.id, loopbackUrl)).rejects.toThrow(
        '禁止导航至本机回环地址。'
      )
    }
    expect(loadURL).not.toHaveBeenCalled()

    await runtime.navigateAccount(hark.id, 'https://app.hark.com/settings')
    expect(loadURL).toHaveBeenCalledWith('https://app.hark.com/settings')

    await runtime.dispose()
  })
})

describe('AccountAvatarService & ElectronIsolatedRuntime multi-platform isolation', () => {
  it('never executes Muse avatar extraction JS on Hark or Hey Momo views', async () => {
    const dir = makeTempDir('museisle-providers-avatar-')
    const store = new AppStore(dir)
    const hark = await store.createAccount({ provider: 'hark', name: 'Hark 1' })
    const momo = await store.createAccount({ provider: 'heymomo', name: 'Momo 1' })

    const service = new AccountAvatarService({ userDataDir: dir, store })
    const executeJavaScript = vi.fn().mockResolvedValue({ found: false })
    const fakeWc = {
      id: 1,
      isDestroyed: () => false,
      getURL: () => 'https://muse.ai',
      executeJavaScript
    } as unknown as WebContentsLike

    service.handleViewActive(hark.id, fakeWc)
    service.handleViewActive(momo.id, fakeWc)
    const harkRes = await service.syncFromWebContents(hark.id, fakeWc, { force: true })
    const momoRes = await service.syncFromWebContents(momo.id, fakeWc, { force: true })

    expect(harkRes).toMatchObject({ found: false, updated: false, reason: 'unsupported_provider' })
    expect(momoRes).toMatchObject({ found: false, updated: false, reason: 'unsupported_provider' })
    expect(executeJavaScript).not.toHaveBeenCalled()
    service.dispose()
  })

  it('mounts Hark and Hey Momo with identical partition/proxy/WebRTC/CDP isolation and zero preload injection', async () => {
    const dir = makeTempDir('museisle-providers-runtime-')
    const store = new AppStore(dir)
    const { added } = await store.addProxySlots([
      { creds: { scheme: 'http', host: '203.0.113.21', port: 8080 } },
      { creds: { scheme: 'http', host: '203.0.113.22', port: 8080 } },
      { creds: { scheme: 'http', host: '203.0.113.23', port: 8080 } }
    ])

    const muse = await store.createAccount({
      provider: 'muse',
      name: 'Muse Main',
      visibility: 'team',
      proxySlotId: added[0]!.id
    })
    const hark = await store.createAccount({
      provider: 'hark',
      name: 'Hark Main',
      proxySlotId: added[1]!.id
    })
    const momo = await store.createAccount({
      provider: 'heymomo',
      name: 'Momo Main',
      proxySlotId: added[2]!.id
    })
    const harkNoProxy = await store.createAccount({
      provider: 'hark',
      name: 'Hark FailClosed',
      proxySlotId: null,
      strictProxyOnly: true
    })

    const bridgeManager = new LocalProxyBridge()
    vi.spyOn(bridgeManager, 'start').mockResolvedValue('http://127.0.0.1:51000')
    vi.spyOn(bridgeManager, 'stop').mockResolvedValue()

    interface CreatedViewRecord {
      accountId: string
      partition: string
      preloadPath?: string
      loadedUrls: string[]
      webrtcPolicies: string[]
      windowOpenHandler?: (details: { url: string }) => { action: string }
    }
    const createdViews = new Map<string, CreatedViewRecord>()
    const usedPartitions = new Set<string>()
    let nextWcId = 1

    const runtime = new ElectronIsolatedRuntime({
      store,
      bridgeManager,
      teamPreloadPath: '/mock/museTeamPreload.js',
      hostNetwork: { listPhysicalInterfaceNames: () => [], detectHostTun: () => undefined },
      electronDeps: {
        fromPartition: (partition) => {
          usedPartitions.add(partition)
          return {
            webRequest: {
              onBeforeRequest: () => undefined,
              onBeforeSendHeaders: () => undefined
            },
            setUserAgent: () => undefined,
            setPermissionCheckHandler: () => undefined,
            setPermissionRequestHandler: () => undefined,
            setDevicePermissionHandler: () => undefined,
            setDisplayMediaRequestHandler: () => undefined,
            setProxy: async () => undefined,
            closeAllConnections: async () => undefined
          } as never
        },
        createView: ({ account, partition, preloadPath }) => {
          const rec: CreatedViewRecord = {
            accountId: account.id,
            partition,
            preloadPath,
            loadedUrls: [],
            webrtcPolicies: []
          }
          createdViews.set(account.id, rec)
          const id = nextWcId++
          return {
            setBounds: () => undefined,
            setVisible: () => undefined,
            webContents: {
              id,
              isDestroyed: () => false,
              close: () => undefined,
              loadURL: async (url: string) => {
                rec.loadedUrls.push(url)
              },
              reload: () => undefined,
              getURL: () => rec.loadedUrls[rec.loadedUrls.length - 1] ?? '',
              getTitle: () => '',
              setUserAgent: () => undefined,
              setWebRTCIPHandlingPolicy: (policy: string) => {
                rec.webrtcPolicies.push(policy)
              },
              openDevTools: () => undefined,
              executeJavaScript: async () => undefined,
              send: () => undefined,
              setWindowOpenHandler: (handler: (details: { url: string }) => { action: string }) => {
                rec.windowOpenHandler = handler
              },
              on: () => undefined
            }
          } as unknown as WebContentsViewLike
        }
      },
      verifyEgress: async ({ account }) => ({
        ok: true,
        probe: {
          ok: true,
          exitIp: `203.0.113.${account.id.charCodeAt(0)}`,
          country: 'US',
          checkedAt: Date.now()
        },
        collision: { ok: true }
      })
    })

    runtime.attachWindow({
      isDestroyed: () => false,
      contentView: {
        addChildView: () => undefined,
        removeChildView: () => undefined
      }
    } as unknown as BrowserWindowLike)

    const museSnap = await runtime.activateAccount(muse.id, BOUNDS)
    const harkSnap = await runtime.activateAccount(hark.id, BOUNDS)
    const momoSnap = await runtime.activateAccount(momo.id, BOUNDS)
    const blockedSnap = await runtime.activateAccount(harkNoProxy.id, BOUNDS)

    expect(museSnap.network.proxyStatus).toBe('connected')
    expect(harkSnap.network.proxyStatus).toBe('connected')
    expect(momoSnap.network.proxyStatus).toBe('connected')
    // Fail-closed protection works identically for Hark without proxy
    expect(blockedSnap.network.proxyStatus).toBe('blocked_fail_closed')
    expect(createdViews.has(harkNoProxy.id)).toBe(false)

    const museRec = createdViews.get(muse.id)!
    const harkRec = createdViews.get(hark.id)!
    const momoRec = createdViews.get(momo.id)!

    // Strict partition isolation across all accounts
    expect(new Set([museRec.partition, harkRec.partition, momoRec.partition]).size).toBe(3)
    expect(usedPartitions.has(`persist:muse-${hark.id}`)).toBe(true)
    expect(usedPartitions.has(`persist:muse-${momo.id}`)).toBe(true)

    // Preload bridge injected ONLY on Muse team, NEVER on Hark or Hey Momo
    expect(museRec.preloadPath).toBe('/mock/museTeamPreload.js')
    expect(harkRec.preloadPath).toBeUndefined()
    expect(momoRec.preloadPath).toBeUndefined()
    expect(harkSnap.network.bridgeInjected).toBe(false)
    expect(momoSnap.network.bridgeInjected).toBe(false)

    // Entry URLs match each platform accurately
    expect(museRec.loadedUrls).toContain('https://muse.ai')
    expect(harkRec.loadedUrls).toContain('https://app.hark.com/')
    expect(momoRec.loadedUrls).toContain('https://hey-momo.com/app')

    // WebRTC anti-leak policy applied identically to all platforms
    expect(harkRec.webrtcPolicies).toContain('disable_non_proxied_udp')
    expect(momoRec.webrtcPolicies).toContain('disable_non_proxied_udp')

    // Popup guard scoped per platform
    expect(harkRec.windowOpenHandler?.({ url: 'https://app.hark.com/auth' }).action).toBe('allow')
    expect(harkRec.windowOpenHandler?.({ url: 'https://hey-momo.com/app' }).action).toBe('deny')
    expect(momoRec.windowOpenHandler?.({ url: 'https://hey-momo.com/app' }).action).toBe('allow')
    expect(momoRec.windowOpenHandler?.({ url: 'https://app.hark.com/' }).action).toBe('deny')

    // Runtime snapshot counts ONLY Muse team as teamAccounts
    const status = runtime.getRuntimeStatus()
    expect(status.teamAccounts).toBe(1)
    expect(status.standaloneAccounts).toBe(3)

    await runtime.dispose()
  })
})

describe('CN-leak interception scoped strictly to Muse (Hark & Hey Momo exempt)', () => {
  function createMockRuntime(
    store: AppStore,
    verifyEgress: ConstructorParameters<typeof ElectronIsolatedRuntime>[0]['verifyEgress']
  ) {
    const bridgeManager = new LocalProxyBridge()
    vi.spyOn(bridgeManager, 'start').mockImplementation(async (accountId) => {
      const slotId = store.getAccount(accountId)?.proxySlotId ?? 'none'
      return `http://127.0.0.1:52000/${slotId}`
    })
    vi.spyOn(bridgeManager, 'stop').mockResolvedValue()

    let nextWcId = 1
    const createdViews = new Map<string, { loadedUrls: string[]; createCount: number }>()
    const runtime = new ElectronIsolatedRuntime({
      store,
      bridgeManager,
      teamPreloadPath: '/mock/museTeamPreload.js',
      hostNetwork: { listPhysicalInterfaceNames: () => [], detectHostTun: () => undefined },
      electronDeps: {
        fromPartition: () =>
          ({
            webRequest: {
              onBeforeRequest: () => undefined,
              onBeforeSendHeaders: () => undefined
            },
            setUserAgent: () => undefined,
            setPermissionCheckHandler: () => undefined,
            setPermissionRequestHandler: () => undefined,
            setDevicePermissionHandler: () => undefined,
            setDisplayMediaRequestHandler: () => undefined,
            setProxy: async () => undefined,
            closeAllConnections: async () => undefined
          }) as never,
        createView: ({ account }) => {
          const prev = createdViews.get(account.id)
          const rec = {
            loadedUrls: prev?.loadedUrls ?? [],
            createCount: (prev?.createCount ?? 0) + 1
          }
          createdViews.set(account.id, rec)
          const id = nextWcId++
          return {
            setBounds: () => undefined,
            setVisible: () => undefined,
            webContents: {
              id,
              isDestroyed: () => false,
              close: () => undefined,
              loadURL: async (url: string) => {
                rec.loadedUrls.push(url)
              },
              reload: () => undefined,
              getURL: () => rec.loadedUrls[rec.loadedUrls.length - 1] ?? '',
              getTitle: () => '',
              setUserAgent: () => undefined,
              setWebRTCIPHandlingPolicy: () => undefined,
              openDevTools: () => undefined,
              executeJavaScript: async () => undefined,
              send: () => undefined,
              setWindowOpenHandler: () => undefined,
              on: () => undefined
            }
          } as unknown as WebContentsViewLike
        }
      },
      verifyEgress
    })

    runtime.attachWindow({
      isDestroyed: () => false,
      contentView: {
        addChildView: () => undefined,
        removeChildView: () => undefined
      }
    } as unknown as BrowserWindowLike)

    return { runtime, createdViews }
  }

  it('allows Hark and Hey Momo on CN-leaked nodes while blocking Muse when blockCnLeakedProxy is enabled', async () => {
    const store = new AppStore(makeTempDir('museisle-cn-exempt-launch-'))
    await store.updateSettings({
      isolation: {
        ...store.getSettings().isolation,
        preLaunchProxyCheck: true,
        blockCnLeakedProxy: true
      }
    })
    const { added } = await store.addProxySlots([
      { creds: { scheme: 'http', host: '203.0.113.50', port: 8080 } }
    ])
    const cnSlotId = added[0]!.id
    await store.updateProxySlot(cnSlotId, {
      lastExitIp: '203.0.113.50',
      lastCountry: 'JP',
      lastCnLeakStatus: 'cn_leaked',
      lastIgCountryCode: 'CN'
    })

    const muse = await store.createAccount({
      provider: 'muse',
      name: 'Muse CN',
      proxySlotId: cnSlotId
    })
    const hark = await store.createAccount({
      provider: 'hark',
      name: 'Hark CN',
      proxySlotId: cnSlotId
    })
    const momo = await store.createAccount({
      provider: 'heymomo',
      name: 'Momo CN',
      proxySlotId: cnSlotId
    })

    const calls: Array<{ accountId: string; checkCnLeak?: boolean; blockCnLeakedProxy?: boolean }> =
      []
    const { runtime, createdViews } = createMockRuntime(store, async (params) => {
      calls.push({
        accountId: params.account.id,
        checkCnLeak: params.checkCnLeak,
        blockCnLeakedProxy: params.blockCnLeakedProxy
      })
      if (params.blockCnLeakedProxy) {
        return {
          ok: false,
          cnLeakBlocked: true,
          error: '节点已送中（Instagram 返回 CN）',
          collision: { ok: false, reason: 'probe_failed', exitIp: '203.0.113.50' },
          probe: {
            ok: true,
            exitIp: '203.0.113.50',
            country: 'JP',
            cnLeakStatus: 'cn_leaked',
            igCountryCode: 'CN',
            checkedAt: Date.now()
          }
        }
      }
      return {
        ok: true,
        probe: {
          ok: true,
          exitIp: '203.0.113.50',
          country: 'JP',
          checkedAt: Date.now()
        },
        collision: { ok: true }
      }
    })

    const museSnap = await runtime.activateAccount(muse.id, BOUNDS)
    const harkSnap = await runtime.activateAccount(hark.id, BOUNDS)
    const momoSnap = await runtime.activateAccount(momo.id, BOUNDS)

    expect(museSnap.network.proxyStatus).toBe('blocked_fail_closed')
    expect(createdViews.has(muse.id)).toBe(false)

    expect(harkSnap.network.proxyStatus).toBe('connected')
    expect(createdViews.get(hark.id)?.loadedUrls).toContain('https://app.hark.com/')
    expect(momoSnap.network.proxyStatus).toBe('connected')
    expect(createdViews.get(momo.id)?.loadedUrls).toContain('https://hey-momo.com/app')

    const harkCall = calls.find((c) => c.accountId === hark.id)
    const momoCall = calls.find((c) => c.accountId === momo.id)
    const museCall = calls.find((c) => c.accountId === muse.id)
    expect(museCall).toMatchObject({ checkCnLeak: true, blockCnLeakedProxy: true })
    expect(harkCall).toMatchObject({ checkCnLeak: false, blockCnLeakedProxy: false })
    expect(momoCall).toMatchObject({ checkCnLeak: false, blockCnLeakedProxy: false })

    // Also verify checkAccountCollision respects platform exemption
    const harkCollision = await runtime.checkAccountCollision(hark.id)
    const museCollision = await runtime.checkAccountCollision(muse.id)
    expect(harkCollision.ok).toBe(true)
    expect(museCollision.ok).toBe(false)

    // Toggling blockCnLeakedProxy must NOT tear down or recreate Hark / Hey Momo views.
    await store.updateSettings({
      isolation: { ...store.getSettings().isolation, blockCnLeakedProxy: false }
    })
    await runtime.handleProxySettingsChanged({ cnLeakPolicyOnly: true })
    await runtime.activateAccount(hark.id, BOUNDS)
    expect(createdViews.get(hark.id)?.createCount).toBe(1)

    await runtime.dispose()
  })

  it('allows Hark auto-failover onto a CN-leaked pool backup while Muse still skips it and fails closed', async () => {
    const store = new AppStore(makeTempDir('museisle-cn-exempt-failover-'))
    await store.updateSettings({
      isolation: {
        ...store.getSettings().isolation,
        preLaunchProxyCheck: true,
        blockCnLeakedProxy: true
      }
    })
    const pool = await store.createProxyPool({ name: 'Pool A', autoFailover: true })
    const { added } = await store.addProxySlots([
      {
        creds: { scheme: 'http', host: '203.0.113.61', port: 8080 },
        label: 'Dead Primary',
        poolId: pool.id
      },
      {
        creds: { scheme: 'http', host: '203.0.113.62', port: 8080 },
        label: 'CN Backup',
        poolId: pool.id
      }
    ])
    const deadSlotId = added[0]!.id
    const cnBackupSlotId = added[1]!.id
    await store.updateProxySlot(cnBackupSlotId, {
      lastExitIp: '203.0.113.62',
      lastCountry: 'HK',
      lastCnLeakStatus: 'cn_leaked',
      lastIgCountryCode: 'CN'
    })

    const muse = await store.createAccount({
      provider: 'muse',
      name: 'Muse Failover',
      proxyPoolId: pool.id,
      proxySlotId: deadSlotId,
      autoFailoverInPool: true
    })
    const hark = await store.createAccount({
      provider: 'hark',
      name: 'Hark Failover',
      proxyPoolId: pool.id,
      proxySlotId: deadSlotId,
      autoFailoverInPool: true
    })

    const { runtime } = createMockRuntime(store, async (params) => {
      if (params.account.proxySlotId === deadSlotId) {
        return {
          ok: false,
          error: 'connect ECONNREFUSED 203.0.113.61:8080',
          collision: { ok: false, reason: 'probe_failed' },
          probe: { ok: false, error: 'connect ECONNREFUSED', checkedAt: Date.now() }
        }
      }
      if (params.blockCnLeakedProxy) {
        return {
          ok: false,
          cnLeakBlocked: true,
          error: '节点已送中',
          collision: { ok: false, reason: 'probe_failed', exitIp: '203.0.113.62' },
          probe: {
            ok: true,
            exitIp: '203.0.113.62',
            country: 'HK',
            cnLeakStatus: 'cn_leaked',
            igCountryCode: 'CN',
            checkedAt: Date.now()
          }
        }
      }
      return {
        ok: true,
        probe: { ok: true, exitIp: '203.0.113.62', country: 'HK', checkedAt: Date.now() },
        collision: { ok: true }
      }
    })

    const museSnap = await runtime.activateAccount(muse.id, BOUNDS)
    const harkSnap = await runtime.activateAccount(hark.id, BOUNDS)

    expect(museSnap.network.proxyStatus).toBe('blocked_fail_closed')
    expect(harkSnap.network.proxyStatus).toBe('connected')
    expect(store.getAccount(hark.id)?.proxySlotId).toBe(cnBackupSlotId)

    await runtime.dispose()
  })

  it('still enforces Fail-Closed when the node is dead for Hark and Hey Momo with blockCnLeakedProxy enabled', async () => {
    const store = new AppStore(makeTempDir('museisle-cn-exempt-dead-'))
    await store.updateSettings({
      isolation: {
        ...store.getSettings().isolation,
        preLaunchProxyCheck: true,
        blockCnLeakedProxy: true
      }
    })
    const { added } = await store.addProxySlots([
      { creds: { scheme: 'http', host: '203.0.113.70', port: 8080 } }
    ])
    const deadSlotId = added[0]!.id
    const hark = await store.createAccount({
      provider: 'hark',
      name: 'Hark Dead',
      proxySlotId: deadSlotId
    })
    const momo = await store.createAccount({
      provider: 'heymomo',
      name: 'Momo Dead',
      proxySlotId: deadSlotId
    })

    const { runtime, createdViews } = createMockRuntime(store, async () => ({
      ok: false,
      error: 'connect ETIMEDOUT 203.0.113.70:8080',
      collision: { ok: false, reason: 'probe_failed' },
      probe: { ok: false, error: 'connect ETIMEDOUT', checkedAt: Date.now() }
    }))

    const harkSnap = await runtime.activateAccount(hark.id, BOUNDS)
    const momoSnap = await runtime.activateAccount(momo.id, BOUNDS)

    expect(harkSnap.network.proxyStatus).toBe('blocked_fail_closed')
    expect(momoSnap.network.proxyStatus).toBe('blocked_fail_closed')
    expect(createdViews.has(hark.id)).toBe(false)
    expect(createdViews.has(momo.id)).toBe(false)

    await runtime.dispose()
  })

  it('autoAssignProxyPool applies Muse CN-leak exclusion and Hark exemption independently in the same pool', async () => {
    const store = new AppStore(makeTempDir('museisle-cn-exempt-autoassign-'))
    await store.updateSettings({
      isolation: {
        ...store.getSettings().isolation,
        maxAccountsPerProxy: 1,
        blockCnLeakedProxy: true
      }
    })
    const { added } = await store.addProxySlots([
      { creds: { scheme: 'http', host: '203.0.113.81', port: 8080 }, label: 'CN Only' }
    ])
    const cnSlotId = added[0]!.id
    await store.updateProxySlot(cnSlotId, {
      lastExitIp: '203.0.113.81',
      lastCountry: 'SG',
      lastCnLeakStatus: 'cn_leaked',
      lastIgCountryCode: 'CN'
    })

    const muse = await store.createAccount({
      provider: 'muse',
      name: 'Muse Auto',
      proxySlotId: null
    })
    const hark = await store.createAccount({
      provider: 'hark',
      name: 'Hark Auto',
      proxySlotId: null
    })

    const result = await store.autoAssignProxyPool()
    expect(result.assignedCount).toBe(1)
    expect(store.getAccount(muse.id)?.proxySlotId).toBeNull()
    expect(store.getAccount(hark.id)?.proxySlotId).toBe(cnSlotId)

    // When a clean slot also exists, Hark still prefers the clean slot over a CN-leaked slot.
    const { added: addedClean } = await store.addProxySlots([
      { creds: { scheme: 'http', host: '203.0.113.82', port: 8080 }, label: 'Clean Slot' }
    ])
    const cleanSlotId = addedClean[0]!.id
    await store.updateProxySlot(cleanSlotId, {
      lastExitIp: '203.0.113.82',
      lastCountry: 'JP',
      lastCnLeakStatus: 'clean',
      lastIgCountryCode: 'JP'
    })
    const momo = await store.createAccount({
      provider: 'heymomo',
      name: 'Momo Prefer Clean',
      proxySlotId: null
    })
    await store.releaseAccountProxy(hark.id)
    await store.autoAssignProxyPool()

    // Muse gets cleanSlotId (since it is the only non-CN slot), Hark/Momo can take CN slot when clean is occupied.
    expect(store.getAccount(muse.id)?.proxySlotId).toBe(cleanSlotId)
    expect(
      [store.getAccount(hark.id)?.proxySlotId, store.getAccount(momo.id)?.proxySlotId].filter(
        Boolean
      )
    ).toContain(cnSlotId)
  })
})
