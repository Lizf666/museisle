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
import { AccountAvatarService } from '../../src/main/isolation/accountAvatarService'
import { LocalProxyBridgeManager } from '../../src/main/isolation/localProxyBridge'
import {
  evaluatePopupOpenRequest,
  isConfinedPopupUrl
} from '../../src/main/isolation/oauthGuard'
import type {
  BrowserWindowLike,
  WebContentsLike,
  WebContentsViewLike
} from '../../src/main/isolation/runtimeProvider'
import { ElectronIsolatedRuntime } from '../../src/main/isolation/viewManager'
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

    const bridgeManager = new LocalProxyBridgeManager()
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
