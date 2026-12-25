import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { CdpDebuggerLike } from '../../src/main/isolation/fingerprintProfile'
import type {
  BrowserWindowLike,
  SessionLike,
  WebContentsLike,
  WebContentsViewLike
} from '../../src/main/isolation/runtimeProvider'
import {
  ElectronIsolatedRuntime,
  getAccountPartition,
  type CreateViewParams
} from '../../src/main/isolation/viewManager'
import { AppStore, createDeterministicFingerprint } from '../../src/main/store/appStore'
import type { MuseAccount } from '@shared/types'

const tempDirs: string[] = []
function makeStore(): AppStore {
  const dir = mkdtempSync(join(tmpdir(), 'museisle-geo-test-'))
  tempDirs.push(dir)
  return new AppStore(dir)
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

interface MockSession extends SessionLike {
  headerHandler?: (
    details: { url: string; requestHeaders: Record<string, string> },
    callback: (response: { requestHeaders?: Record<string, string> }) => void
  ) => void
}

function createRuntimeHarness() {
  const sessions = new Map<string, MockSession>()
  const cdpCommandsByAccount = new Map<
    string,
    Array<{ method: string; params?: Record<string, unknown> }>
  >()

  const getSession = (partition: string): MockSession => {
    let ses = sessions.get(partition)
    if (!ses) {
      ses = {
        webRequest: {
          onBeforeSendHeaders(listener) {
            ses!.headerHandler = listener ?? undefined
          }
        },
        async setProxy() {},
        async closeAllConnections() {},
        async clearStorageData() {},
        async clearCache() {}
      }
      sessions.set(partition, ses)
    }
    return ses
  }

  const createView = (params: CreateViewParams): WebContentsViewLike => {
    const commands: Array<{ method: string; params?: Record<string, unknown> }> = []
    cdpCommandsByAccount.set(params.account.id, commands)
    let attached = false
    const dbg: CdpDebuggerLike = {
      isAttached: () => attached,
      attach: () => {
        attached = true
      },
      detach: () => {
        attached = false
      },
      async sendCommand(method, cmdParams) {
        commands.push({ method, params: cmdParams })
        return {}
      }
    }

    let currentUrl = 'about:blank'
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const webContents: WebContentsLike = {
      id: Math.floor(Math.random() * 100000),
      debugger: dbg,
      isDestroyed: () => false,
      getURL: () => currentUrl,
      getTitle: () => 'Muse',
      async loadURL(url: string) {
        currentUrl = url
        for (const fn of listeners.get('did-finish-load') ?? []) {
          fn()
        }
      },
      reload() {},
      setUserAgent() {},
      openDevTools() {},
      async executeJavaScript<T = unknown>() {
        return undefined as T
      },
      send() {},
      setWebRTCIPHandlingPolicy() {},
      setWindowOpenHandler() {},
      on(event: string, listener: (...args: unknown[]) => void) {
        const list = listeners.get(event) ?? []
        list.push(listener)
        listeners.set(event, list)
      },
      close() {}
    }

    return {
      webContents,
      setBounds() {}
    }
  }

  const window: BrowserWindowLike = {
    isDestroyed: () => false,
    contentView: {
      addChildView() {},
      removeChildView() {}
    }
  }

  return {
    sessions,
    cdpCommandsByAccount,
    window,
    deps: {
      fromPartition: getSession,
      createView
    }
  }
}

describe('Fingerprint APAC defaults, auto-follow proxy, and locked region mode', () => {
  it('defaults to APAC Singapore geo profile and uses valid Not:A-Brand version', () => {
    const fp = createDeterministicFingerprint('seed-apac-default')
    expect(fp.geoMode).toBe('auto_proxy')
    expect(fp.regionCode).toBe('SG')
    expect(fp.timezone).toBe('Asia/Singapore')
    expect(fp.locale).toBe('en-SG')
    expect(fp.acceptLanguage).toContain('en-SG')

    const notABrand = fp.userAgentMetadata.fullVersionList?.find((b) => b.brand === 'Not:A-Brand')
    expect(notABrand?.version).toBe('8.0.0.0')
    expect(fp.userAgentMetadata.brands[0]).toEqual({ brand: 'Not:A-Brand', version: '8' })
  })

  it('auto-aligns fingerprint to proxy country on create, proxy switch, and egress verification', async () => {
    const store = makeStore()
    const { added } = await store.addProxySlots([
      { creds: { scheme: 'socks5h', host: 'hk.proxy.test', port: 1080 } },
      { creds: { scheme: 'socks5h', host: 'jp.proxy.test', port: 1080 } }
    ])
    const hkSlot = added[0]!
    const jpSlot = added[1]!
    await store.updateProxySlot(hkSlot.id, { lastCountry: 'HK' })
    await store.updateProxySlot(jpSlot.id, { lastCountry: 'JP' })

    const acc = await store.createAccount({
      name: 'Muse APAC Auto',
      proxySlotId: hkSlot.id
    })
    expect(acc.fingerprint.geoMode).toBe('auto_proxy')
    expect(acc.fingerprint.regionCode).toBe('HK')
    expect(acc.fingerprint.timezone).toBe('Asia/Hong_Kong')
    expect(acc.fingerprint.locale).toBe('zh-HK')

    // Switching proxy to JP immediately aligns timezone & locale.
    const switched = await store.updateAccount(acc.id, { proxySlotId: jpSlot.id })
    expect(switched.fingerprint.regionCode).toBe('JP')
    expect(switched.fingerprint.timezone).toBe('Asia/Tokyo')
    expect(switched.fingerprint.locale).toBe('ja-JP')

    // Receiving a new verified exit country (SG) auto-aligns again.
    const verified = await store.updateAccount(acc.id, { lastVerifiedCountry: 'SG' })
    expect(verified.fingerprint.regionCode).toBe('SG')
    expect(verified.fingerprint.timezone).toBe('Asia/Singapore')
    expect(verified.fingerprint.locale).toBe('en-SG')
  })

  it('locks region against proxy switches and egress updates, and re-aligns when unlocked', async () => {
    const store = makeStore()
    const { added } = await store.addProxySlots([
      { creds: { scheme: 'socks5h', host: 'tw.proxy.test', port: 1080 } },
      { creds: { scheme: 'socks5h', host: 'us.proxy.test', port: 1080 } }
    ])
    const twSlot = added[0]!
    const usSlot = added[1]!
    await store.updateProxySlot(twSlot.id, { lastCountry: 'TW' })
    await store.updateProxySlot(usSlot.id, { lastCountry: 'US' })

    const acc = await store.createAccount({
      name: 'Muse HK Locked',
      proxySlotId: twSlot.id,
      fingerprint: {
        geoMode: 'locked',
        regionCode: 'HK'
      }
    })
    expect(acc.fingerprint.geoMode).toBe('locked')
    expect(acc.fingerprint.regionCode).toBe('HK')
    expect(acc.fingerprint.timezone).toBe('Asia/Hong_Kong')
    expect(acc.fingerprint.locale).toBe('zh-HK')

    // Switching to US proxy and receiving US exit probe MUST NOT override locked HK fingerprint.
    const afterSwitch = await store.updateAccount(acc.id, {
      proxySlotId: usSlot.id,
      lastVerifiedCountry: 'US'
    })
    expect(afterSwitch.fingerprint.geoMode).toBe('locked')
    expect(afterSwitch.fingerprint.regionCode).toBe('HK')
    expect(afterSwitch.fingerprint.timezone).toBe('Asia/Hong_Kong')
    expect(afterSwitch.fingerprint.locale).toBe('zh-HK')

    // Switching back to auto_proxy immediately realigns to the bound slot (US).
    const unlocked = await store.updateAccount(acc.id, {
      fingerprint: { geoMode: 'auto_proxy' }
    })
    expect(unlocked.fingerprint.geoMode).toBe('auto_proxy')
    expect(unlocked.fingerprint.regionCode).toBe('US')
    expect(unlocked.fingerprint.timezone).toBe('America/Los_Angeles')
    expect(unlocked.fingerprint.locale).toBe('en-US')
  })

  it('applies verified proxy country to CDP and Accept-Language in auto_proxy mode, while respecting locked mode', async () => {
    const store = makeStore()
    const harness = createRuntimeHarness()
    const updatedEvents: MuseAccount[] = []

    const autoAcc = await store.createAccount({
      name: 'Muse Auto Runtime',
      strictProxyOnly: true
    })
    const lockedAcc = await store.createAccount({
      name: 'Muse Locked JP',
      strictProxyOnly: true,
      fingerprint: { geoMode: 'locked', regionCode: 'JP' }
    })

    const runtime = new ElectronIsolatedRuntime({
      store,
      electronDeps: harness.deps,
      resolveProxyUrl: async () => 'http://127.0.0.1:18080',
      verifyEgress: async ({ account }) => ({
        ok: true,
        probe: {
          ok: true,
          exitIp: account.id === autoAcc.id ? '203.0.113.10' : '203.0.113.20',
          country: 'HK',
          latencyMs: 42,
          checkedAt: Date.now()
        },
        collision: { ok: true, exitIp: '203.0.113.10' }
      }),
      onAccountUpdated: (acc) => updatedEvents.push(acc)
    })
    runtime.attachWindow(harness.window)

    try {
      await runtime.activateAccount(autoAcc.id, { x: 0, y: 0, width: 1200, height: 800 })
      const refreshedAuto = store.getAccount(autoAcc.id)!
      expect(refreshedAuto.fingerprint.regionCode).toBe('HK')
      expect(refreshedAuto.fingerprint.timezone).toBe('Asia/Hong_Kong')
      expect(refreshedAuto.fingerprint.locale).toBe('zh-HK')
      expect(updatedEvents.some((a) => a.id === autoAcc.id && a.fingerprint.regionCode === 'HK')).toBe(
        true
      )

      const autoCdp = harness.cdpCommandsByAccount.get(autoAcc.id) ?? []
      expect(
        autoCdp.find((c) => c.method === 'Emulation.setTimezoneOverride')?.params
      ).toEqual({ timezoneId: 'Asia/Hong_Kong' })
      expect(autoCdp.find((c) => c.method === 'Emulation.setLocaleOverride')?.params).toEqual({
        locale: 'zh-HK'
      })

      // Session header guard must emit HK Accept-Language.
      const autoSession = harness.sessions.get(getAccountPartition(autoAcc.id))!
      let capturedHeaders: Record<string, string> | undefined
      autoSession.headerHandler?.(
        { url: 'https://muse.ai', requestHeaders: {} },
        (res) => {
          capturedHeaders = res.requestHeaders
        }
      )
      expect(capturedHeaders?.['Accept-Language']).toContain('zh-HK')

      // Locked JP account keeps JP timezone & locale despite HK exit probe.
      await runtime.activateAccount(lockedAcc.id, { x: 0, y: 0, width: 1200, height: 800 })
      const refreshedLocked = store.getAccount(lockedAcc.id)!
      expect(refreshedLocked.fingerprint.regionCode).toBe('JP')
      expect(refreshedLocked.fingerprint.timezone).toBe('Asia/Tokyo')
      expect(refreshedLocked.fingerprint.locale).toBe('ja-JP')

      const lockedCdp = harness.cdpCommandsByAccount.get(lockedAcc.id) ?? []
      expect(
        lockedCdp.find((c) => c.method === 'Emulation.setTimezoneOverride')?.params
      ).toEqual({ timezoneId: 'Asia/Tokyo' })
      expect(lockedCdp.find((c) => c.method === 'Emulation.setLocaleOverride')?.params).toEqual({
        locale: 'ja-JP'
      })
    } finally {
      await runtime.dispose()
    }
  })
})
