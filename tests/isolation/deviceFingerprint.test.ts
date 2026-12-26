import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CHROME_DESKTOP_VERSIONS,
  DEFAULT_CHROME_GREASE_FULL_VERSION,
  DEFAULT_CHROME_GREASE_VERSION,
  DEFAULT_CHROME_MAJOR,
  MACOS_DEVICE_PRESETS,
  WINDOWS_DEVICE_PRESETS,
  clampRealChromeDeviceMemory,
  inferDeviceOsFromFingerprint,
  resolveEffectiveScreenMetrics,
  resolveEffectiveWebglProfile,
  resolveEffectiveWebgpuInfo,
  syncFingerprintChromeVersion
} from '@shared/deviceProfiles'
import type { FingerprintProfile, MuseAccount } from '@shared/types'
import {
  applyFingerprintViaCdp,
  buildFingerprintInitScript,
  buildWorkerFingerprintPrelude,
  detachFingerprintDebugger,
  type CdpDebuggerLike,
  type CdpDetachListener,
  type CdpMessageListener
} from '../../src/main/isolation/views/fingerprintProfile'
import {
  attachOAuthPopupGuard,
  evaluatePopupOpenRequest,
  installSessionHeaderGuard,
  installSessionPermissionGuard,
  isAllowedAccountWebPermission,
  isLoopbackHostUrl,
  isSafeExternalHttpUrl,
  shouldBlockLoopbackProbe,
  type BeforeRequestDetailsLike
} from '../../src/main/isolation/views/oauthGuard'
import { AppStore, createDeterministicFingerprint } from '../../src/main/store/appStore'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'museisle-devfp-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('coherent macOS & Windows device profile library', () => {
  it('contains distinct, internally coherent macOS (20) and Windows (16) presets aligned with Electron Chromium', () => {
    expect(MACOS_DEVICE_PRESETS.length).toBeGreaterThanOrEqual(18)
    expect(WINDOWS_DEVICE_PRESETS.length).toBeGreaterThanOrEqual(16)
    expect(DEFAULT_CHROME_MAJOR).toBe('156')
    expect(CHROME_DESKTOP_VERSIONS.every((v) => v.startsWith('156.0.8078.'))).toBe(true)

    const allIds = new Set<string>()
    for (const p of MACOS_DEVICE_PRESETS) {
      expect(allIds.has(p.id)).toBe(false)
      allIds.add(p.id)
      expect(p.os).toBe('macos')
      expect(p.chPlatform).toBe('macOS')
      expect(p.architecture).toBe('arm')
      expect(p.uaPlatformToken).toBe('Macintosh; Intel Mac OS X 10_15_7')
      expect(p.deviceMemory).toBe(8)
      expect(p.screen.devicePixelRatio).toBe(2)
      expect(p.screen.availTop).toBeGreaterThan(0)
      expect(p.screen.availHeight).toBeLessThan(p.screen.height)
      expect(p.webgl.vendor).toBe('Google Inc. (Apple)')
      expect(p.webgl.renderer).toContain('ANGLE Metal Renderer: Apple M')
    }

    for (const p of WINDOWS_DEVICE_PRESETS) {
      expect(allIds.has(p.id)).toBe(false)
      allIds.add(p.id)
      expect(p.os).toBe('windows')
      expect(p.chPlatform).toBe('Windows')
      expect(p.architecture).toBe('x86')
      expect(p.uaPlatformToken).toBe('Windows NT 10.0; Win64; x64')
      expect([4, 8]).toContain(p.deviceMemory)
      expect(p.screen.availTop).toBe(0)
      expect(p.screen.availHeight).toBeLessThan(p.screen.height)
      expect(p.webgl.renderer).toContain('Direct3D11')
    }
  })

  it('defaults to matching host OS (darwin -> macOS, win32 -> Windows) and aligns UA/Client Hints', () => {
    const macFp = createDeterministicFingerprint('seed-mac-auto', undefined, {
      hostPlatform: 'darwin'
    })
    expect(macFp.deviceOs).toBe('macos')
    expect(macFp.userAgent).toContain('Macintosh; Intel Mac OS X 10_15_7')
    expect(macFp.userAgent).toContain('Chrome/156.0.8078.')
    expect(macFp.userAgentMetadata.platform).toBe('macOS')
    expect(macFp.userAgentMetadata.architecture).toBe('arm')
    expect(macFp.webgl?.vendor).toBe('Google Inc. (Apple)')
    expect(macFp.deviceMemory).toBeLessThanOrEqual(8)

    const winFp = createDeterministicFingerprint('seed-win-auto', undefined, {
      hostPlatform: 'win32'
    })
    expect(winFp.deviceOs).toBe('windows')
    expect(winFp.userAgent).toContain('Windows NT 10.0; Win64; x64')
    expect(winFp.userAgent).toContain('Chrome/156.0.8078.')
    expect(winFp.userAgentMetadata.platform).toBe('Windows')
    expect(winFp.userAgentMetadata.architecture).toBe('x86')
    expect(winFp.webgl?.renderer).toContain('Direct3D11')
    expect(winFp.deviceMemory).toBeLessThanOrEqual(8)
  })

  it('gives 10+ newly created accounts distinct device presets with zero collisions', async () => {
    const store = new AppStore(makeTempDir())
    const macAccounts: MuseAccount[] = []
    for (let i = 0; i < 12; i += 1) {
      macAccounts.push(await store.createAccount({ name: `Mac #${i + 1}`, deviceOs: 'macos' }))
    }
    const macPresets = new Set(macAccounts.map((a) => a.fingerprint.devicePresetId))
    expect(macPresets.size).toBe(12)
    expect(macAccounts.every((a) => a.fingerprint.deviceOs === 'macos')).toBe(true)

    const winAccounts: MuseAccount[] = []
    for (let i = 0; i < 10; i += 1) {
      winAccounts.push(await store.createAccount({ name: `Win #${i + 1}`, deviceOs: 'windows' }))
    }
    const winPresets = new Set(winAccounts.map((a) => a.fingerprint.devicePresetId))
    expect(winPresets.size).toBe(10)
    expect(winAccounts.every((a) => a.fingerprint.deviceOs === 'windows')).toBe(true)
  })

  it('preserves legacy Windows accounts untouched by default, auto-derives coherent Windows WebGL/screen/memory, and allows explicit switch to macOS', async () => {
    const dir = makeTempDir()
    const legacyFp: FingerprintProfile = {
      profileSeed: 'legacy-win-seed-001',
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.7049.85 Safari/537.36',
      userAgentMetadata: {
        brands: [
          { brand: 'Chromium', version: '135' },
          { brand: 'Google Chrome', version: '135' },
          { brand: 'Not:A-Brand', version: '24' }
        ],
        fullVersionList: [
          { brand: 'Chromium', version: '135.0.7049.85' },
          { brand: 'Google Chrome', version: '135.0.7049.85' },
          { brand: 'Not:A-Brand', version: '24.0.0.0' }
        ],
        fullVersion: '135.0.7049.85',
        platform: 'Windows',
        platformVersion: '15.0.0',
        architecture: 'x86',
        model: '',
        mobile: false,
        bitness: '64',
        wow64: false
      },
      geoMode: 'locked',
      regionCode: 'JP',
      timezone: 'Asia/Tokyo',
      locale: 'ja-JP',
      acceptLanguage: 'ja-JP,ja;q=0.9,en-US;q=0.8,en;q=0.7',
      hardwareConcurrency: 12,
      deviceMemory: 16,
      screen: { width: 1920, height: 1080, colorDepth: 24, devicePixelRatio: 1.25 },
      noiseSeed: 123456789,
      createdAt: 1700000000000
    }
    const legacyAccount: MuseAccount = {
      id: 'acc-legacy-win',
      name: 'Legacy Win Account',
      roleNote: '',
      visibility: 'team',
      pinned: false,
      proxySlotId: null,
      strictProxyOnly: true,
      fingerprint: legacyFp,
      health: 'active',
      createdAt: 1700000000000,
      updatedAt: 1700000000000
    }
    writeFileSync(join(dir, 'accounts.json'), JSON.stringify([legacyAccount], null, 2))

    const store = new AppStore(dir)
    // Normal rename must NOT alter the legacy Windows OS/UA/seed.
    const renamed = await store.updateAccount(legacyAccount.id, { name: 'Legacy Renamed' })
    expect(renamed.fingerprint.userAgent).toBe(legacyFp.userAgent)
    expect(renamed.fingerprint.profileSeed).toBe(legacyFp.profileSeed)
    expect(inferDeviceOsFromFingerprint(renamed.fingerprint)).toBe('windows')

    // Effective runtime resolution automatically fills Windows Direct3D11 WebGL, clamped 8 GB memory, and Windows screen taskbar offset.
    const effectiveWebgl = resolveEffectiveWebglProfile(renamed.fingerprint)
    expect(effectiveWebgl.renderer).toContain('Direct3D11')
    expect(effectiveWebgl.vendor).not.toContain('Apple')
    expect(clampRealChromeDeviceMemory(renamed.fingerprint.deviceMemory)).toBe(8)
    const effectiveScreen = resolveEffectiveScreenMetrics(renamed.fingerprint)
    expect(effectiveScreen.availTop).toBe(0)
    expect(effectiveScreen.availHeight).toBeLessThan(1080)

    // Explicit regeneration to macOS switches OS/UA/WebGL/screen cleanly while preserving locked JP geo settings.
    const switchedToMac = await store.updateAccount(legacyAccount.id, {
      regenerateDeviceFingerprint: 'macos'
    })
    expect(switchedToMac.fingerprint.deviceOs).toBe('macos')
    expect(switchedToMac.fingerprint.userAgent).toContain('Macintosh; Intel Mac OS X 10_15_7')
    expect(switchedToMac.fingerprint.userAgentMetadata.platform).toBe('macOS')
    expect(switchedToMac.fingerprint.userAgentMetadata.architecture).toBe('arm')
    expect(switchedToMac.fingerprint.webgl?.vendor).toBe('Google Inc. (Apple)')
    expect(switchedToMac.fingerprint.geoMode).toBe('locked')
    expect(switchedToMac.fingerprint.regionCode).toBe('JP')
    expect(switchedToMac.fingerprint.timezone).toBe('Asia/Tokyo')
    expect(switchedToMac.fingerprint.locale).toBe('ja-JP')

    // Re-rolling macOS picks a DIFFERENT macOS preset than the one just assigned.
    const rerolledMac = await store.updateAccount(legacyAccount.id, {
      regenerateDeviceFingerprint: 'macos'
    })
    expect(rerolledMac.fingerprint.deviceOs).toBe('macos')
    expect(rerolledMac.fingerprint.devicePresetId).not.toBe(
      switchedToMac.fingerprint.devicePresetId
    )
    expect(rerolledMac.fingerprint.profileSeed).not.toBe(switchedToMac.fingerprint.profileSeed)
  })
})

describe('hardened CDP fingerprint init script execution', () => {
  function runScriptInMockRealm(profile: FingerprintProfile) {
    class MockNavigator {}
    class MockScreen {}
    class MockWebGL {
      getParameter(param: number): unknown {
        if (param === 37445) return 'Real Host Vendor'
        if (param === 37446) return 'Real Host GPU'
        if (param === 7938) return 'WebGL 1.0'
        return null
      }
    }
    class MockWebGL2 {
      getParameter(param: number): unknown {
        if (param === 37445) return 'Real Host Vendor 2'
        if (param === 37446) return 'Real Host GPU 2'
        return 'other'
      }
    }

    // Minimal 2D canvas mock with a transparent (0,0) corner and visible pixels in the middle.
    const createPixelGrid = (w: number, h: number) => {
      const data = new Uint8ClampedArray(w * h * 4)
      for (let y = 8; y < 14; y += 1) {
        for (let x = 8; x < 24; x += 1) {
          const i = (y * w + x) * 4
          data[i] = 120
          data[i + 1] = 150
          data[i + 2] = 180
          data[i + 3] = 255
        }
      }
      return data
    }

    class MockCtx2D {
      private pixels: Uint8ClampedArray
      constructor(public canvas: MockCanvas) {
        this.pixels = createPixelGrid(canvas.width, canvas.height)
      }
      drawImage(src: MockCanvas) {
        this.pixels = new Uint8ClampedArray(src._ctx.pixels)
      }
      getImageData(_x: number, _y: number, _w: number, _h: number) {
        return { data: new Uint8ClampedArray(this.pixels) }
      }
      putImageData(img: { data: Uint8ClampedArray }) {
        this.pixels = new Uint8ClampedArray(img.data)
      }
      _rawPixels() {
        return this.pixels
      }
    }

    class MockCanvas {
      width = 32
      height = 32
      _ctx: MockCtx2D
      constructor() {
        this._ctx = new MockCtx2D(this)
      }
      getContext(type: string) {
        return type === '2d' ? this._ctx : null
      }
      toDataURL() {
        return `data:image/png;base64,${Buffer.from(this._ctx._rawPixels()).toString('base64')}`
      }
      toBlob(cb: (blob: { bytes: Uint8Array }) => void) {
        cb({ bytes: new Uint8Array(this._ctx._rawPixels()) })
      }
    }

    class MockAudioBuffer {
      private channels: Float32Array[]
      constructor(length = 5000) {
        const ch0 = new Float32Array(length)
        for (let i = 0; i < length; i += 1) ch0[i] = 0.25
        this.channels = [ch0]
      }
      getChannelData(channel: number) {
        return this.channels[channel]!
      }
      copyFromChannel(dest: Float32Array, channel: number, start = 0) {
        dest.set(this.channels[channel]!.subarray(start, start + dest.length))
      }
    }

    const sandbox: Record<string, unknown> = {
      Navigator: MockNavigator,
      Screen: MockScreen,
      WebGLRenderingContext: MockWebGL,
      WebGL2RenderingContext: MockWebGL2,
      CanvasRenderingContext2D: MockCtx2D,
      HTMLCanvasElement: MockCanvas,
      AudioBuffer: MockAudioBuffer,
      document: {
        createElement: (tag: string) => (tag === 'canvas' ? new MockCanvas() : {})
      }
    }
    sandbox.window = sandbox
    sandbox.globalThis = sandbox
    sandbox.navigator = new MockNavigator()
    sandbox.screen = new MockScreen()

    const context = vm.createContext(sandbox)
    const script = buildFingerprintInitScript(profile)
    vm.runInContext(script, context)

    return {
      sandbox,
      nav: sandbox.navigator as Record<string, unknown>,
      scr: sandbox.screen as Record<string, unknown>,
      gl1: new MockWebGL(),
      gl2: new MockWebGL2(),
      makeCanvas: () => new MockCanvas(),
      makeAudioBuffer: (len?: number) => new MockAudioBuffer(len),
      evalInRealm: (expr: string) => vm.runInContext(expr, context)
    }
  }

  it('overrides navigator, screen, WebGL1/2, transparent-corner Canvas toDataURL/toBlob, AudioBuffer, and masks toString as [native code]', () => {
    const macFpA = createDeterministicFingerprint(
      'realm-mac-a',
      { regionCode: 'JP' },
      {
        deviceOs: 'macos'
      }
    )
    const macFpB = createDeterministicFingerprint(
      'realm-mac-b',
      { regionCode: 'JP' },
      {
        deviceOs: 'macos'
      }
    )

    const realmA = runScriptInMockRealm(macFpA)
    const realmB = runScriptInMockRealm(macFpB)

    // 1. Navigator & Screen
    expect(realmA.nav.hardwareConcurrency).toBe(macFpA.hardwareConcurrency)
    expect(realmA.nav.deviceMemory).toBe(8)
    expect(realmA.nav.language).toBe('ja-JP')
    expect(realmA.scr.width).toBe(macFpA.screen.width)
    expect(realmA.scr.height).toBe(macFpA.screen.height)
    expect(realmA.scr.availHeight).toBe(macFpA.screen.availHeight)
    expect(realmA.scr.availTop).toBe(macFpA.screen.availTop)
    expect(realmA.sandbox.devicePixelRatio).toBe(2)

    // 2. WebGL1 & WebGL2
    expect(realmA.gl1.getParameter(37445)).toBe('Google Inc. (Apple)')
    expect(realmA.gl1.getParameter(37446)).toBe(macFpA.webgl?.renderer)
    expect(realmA.gl1.getParameter(7938)).toBe('WebGL 1.0')
    expect(realmA.gl2.getParameter(37445)).toBe('Google Inc. (Apple)')
    expect(realmA.gl2.getParameter(37446)).toBe(macFpA.webgl?.renderer)

    // 3. Canvas toDataURL & toBlob differentiate even when pixel (0,0) is transparent
    const canvasA1 = realmA.makeCanvas()
    const canvasA2 = realmA.makeCanvas()
    const canvasB = realmB.makeCanvas()
    const urlA1 = canvasA1.toDataURL()
    const urlA2 = canvasA2.toDataURL()
    const urlB = canvasB.toDataURL()
    expect(urlA1).toBe(urlA2) // deterministic for same account
    expect(urlA1).not.toBe(urlB) // distinct across different accounts

    let blobA!: Uint8Array
    let blobB!: Uint8Array
    canvasA1.toBlob((b) => {
      blobA = b.bytes
    })
    canvasB.toBlob((b) => {
      blobB = b.bytes
    })
    expect(Buffer.from(blobA).equals(Buffer.from(blobB))).toBe(false)

    // 3b. Repeated getImageData -> putImageData edit cycles (50x) must NOT accumulate pixel drift!
    const editCanvas = realmA.makeCanvas()
    const editCtx = editCanvas.getContext('2d')!
    const originalPixels = new Uint8ClampedArray(editCtx._rawPixels())
    for (let cycle = 0; cycle < 50; cycle += 1) {
      const frame = editCtx.getImageData(0, 0, editCanvas.width, editCanvas.height)
      editCtx.putImageData(frame)
    }
    const finalPixels = editCtx._rawPixels()
    let maxDrift = 0
    for (let i = 0; i < originalPixels.length; i += 1) {
      const diff = Math.abs(finalPixels[i]! - originalPixels[i]!)
      if (diff > maxDrift) maxDrift = diff
    }
    expect(maxDrift).toBeLessThanOrEqual(1)

    // 4. AudioBuffer deterministic, idempotent, and affects classic [4500..5000] slice
    const bufA = realmA.makeAudioBuffer(5000)
    const sliceAFirst = Array.from(bufA.getChannelData(0).slice(4500, 5000))
    const sliceASecond = Array.from(bufA.getChannelData(0).slice(4500, 5000))
    expect(sliceAFirst).toEqual(sliceASecond) // idempotent on repeated read

    const copyDest = new Float32Array(500)
    bufA.copyFromChannel(copyDest, 0, 4500)
    expect(Array.from(copyDest)).toEqual(sliceAFirst)

    const bufB = realmB.makeAudioBuffer(5000)
    const sliceB = Array.from(bufB.getChannelData(0).slice(4500, 5000))
    expect(sliceAFirst).not.toEqual(sliceB)

    // 5. Native Function.prototype.toString masking, exact WebIDL .length/.name, data descriptor & Illegal invocation
    expect(realmA.evalInRealm('WebGLRenderingContext.prototype.getParameter.toString()')).toBe(
      'function getParameter() { [native code] }'
    )
    expect(realmA.evalInRealm('HTMLCanvasElement.prototype.toDataURL.toString()')).toBe(
      'function toDataURL() { [native code] }'
    )
    expect(realmA.evalInRealm('HTMLCanvasElement.prototype.toBlob.toString()')).toBe(
      'function toBlob() { [native code] }'
    )
    expect(realmA.evalInRealm('CanvasRenderingContext2D.prototype.getImageData.length')).toBe(4)
    expect(realmA.evalInRealm('HTMLCanvasElement.prototype.toBlob.length')).toBe(1)
    expect(realmA.evalInRealm('AudioBuffer.prototype.getChannelData.length')).toBe(1)
    expect(realmA.evalInRealm('AudioBuffer.prototype.copyFromChannel.length')).toBe(2)
    expect(realmA.evalInRealm('AudioBuffer.prototype.getChannelData.toString()')).toBe(
      'function getChannelData() { [native code] }'
    )
    expect(realmA.evalInRealm('Function.prototype.toString.toString()')).toBe(
      'function toString() { [native code] }'
    )
    expect(
      realmA.evalInRealm("Object.getOwnPropertyDescriptor(Screen.prototype, 'width').get.name")
    ).toBe('get width')
    expect(
      realmA.evalInRealm("Object.getOwnPropertyDescriptor(window, 'devicePixelRatio')")
    ).toMatchObject({ value: 2, writable: true, enumerable: true, configurable: true })
    // WebGL getParameter preserves null when native returns null (e.g. unenabled extension)
    expect(realmA.gl1.getParameter(99999)).toBeNull()
  })

  it('sends matching macOS Client Hints headers (including selective non-Google high-entropy requests) and CDP MacIntel platform override', async () => {
    const macFp = createDeterministicFingerprint(
      'cdp-mac-hints',
      { regionCode: 'JP' },
      {
        deviceOs: 'macos'
      }
    )
    const commands: Array<{ method: string; params?: Record<string, unknown> }> = []
    let attached = false
    const dbg: CdpDebuggerLike = {
      isAttached: () => attached,
      attach: () => {
        attached = true
      },
      detach: () => {
        attached = false
      },
      async sendCommand(method, params) {
        commands.push({ method, params })
        return {}
      }
    }

    const res = await applyFingerprintViaCdp({ debugger: dbg }, macFp)
    expect(res.applied).toBe(true)
    const uaCmd = commands.find((c) => c.method === 'Network.setUserAgentOverride')
    expect(uaCmd?.params?.platform).toBe('MacIntel')
    expect((uaCmd?.params?.userAgentMetadata as Record<string, unknown>)?.platform).toBe('macOS')
    expect((uaCmd?.params?.userAgentMetadata as Record<string, unknown>)?.architecture).toBe('arm')

    // Session header guard rewrites Google OAuth AND selective high-entropy Client Hints on arbitrary sites.
    let handler:
      | ((
          details: { url: string; requestHeaders: Record<string, string> },
          cb: (out: { requestHeaders?: Record<string, string> }) => void
        ) => void)
      | null = null
    installSessionHeaderGuard(
      {
        webRequest: {
          onBeforeSendHeaders(listener) {
            handler = listener
          }
        }
      },
      macFp
    )

    let googleHeaders: Record<string, string> = {}
    handler!({ url: 'https://accounts.google.com/signin', requestHeaders: {} }, (out) => {
      googleHeaders = out.requestHeaders ?? {}
    })
    expect(googleHeaders['Sec-CH-UA-Platform']).toBe('"macOS"')
    expect(googleHeaders['Sec-CH-UA-Arch']).toBe('"arm"')
    expect(googleHeaders['Sec-CH-UA-Platform-Version']).toBe(
      `"${macFp.userAgentMetadata.platformVersion}"`
    )
    expect(googleHeaders['User-Agent']).toContain('Macintosh; Intel Mac OS X 10_15_7')

    let selectiveHeaders: Record<string, string> = {}
    handler!(
      {
        url: 'https://muse.ai/app',
        requestHeaders: {
          'Sec-CH-UA-Arch': '"x86"',
          'Sec-CH-UA-Platform-Version': '"99.0.0"'
        }
      },
      (out) => {
        selectiveHeaders = out.requestHeaders ?? {}
      }
    )
    expect(selectiveHeaders['Sec-CH-UA-Arch']).toBe('"arm"')
    expect(selectiveHeaders['Sec-CH-UA-Platform-Version']).toBe(
      `"${macFp.userAgentMetadata.platformVersion}"`
    )
    expect(selectiveHeaders['Sec-CH-UA-Full-Version-List']).toBeUndefined()
  })

  it('blocks localhost/loopback port-scan probes and aligns Device-Memory / Sec-CH-Device-Memory headers', () => {
    expect(isLoopbackHostUrl('http://127.0.0.1:7890')).toBe(true)
    expect(isLoopbackHostUrl('ws://127.0.0.1:18792/rpc')).toBe(true)
    expect(isLoopbackHostUrl('http://127.1.2.3:9222/json')).toBe(true)
    expect(isLoopbackHostUrl('http://localhost:9222')).toBe(true)
    expect(isLoopbackHostUrl('https://sub.localhost.:3000')).toBe(true)
    expect(isLoopbackHostUrl('http://[::1]:7890')).toBe(true)
    expect(isLoopbackHostUrl('http://[::ffff:127.0.0.1]:7890')).toBe(true)
    expect(isLoopbackHostUrl('http://0.0.0.0:7890')).toBe(true)
    expect(isLoopbackHostUrl('http://2130706433:7890')).toBe(true)
    expect(isLoopbackHostUrl('https://muse.ai/app')).toBe(false)
    expect(isLoopbackHostUrl('blob:https://muse.ai/123')).toBe(false)

    // Remote pages can NEVER probe loopback ports.
    expect(
      shouldBlockLoopbackProbe({
        url: 'http://127.0.0.1:7890/version',
        resourceType: 'xhr',
        frame: { url: 'https://muse.ai/chat' }
      })
    ).toBe(true)
    expect(
      shouldBlockLoopbackProbe({
        url: 'ws://localhost:9222/devtools/browser',
        resourceType: 'webSocket',
        webContents: { getURL: () => 'https://muse.ai/chat' }
      })
    ).toBe(true)
    expect(
      shouldBlockLoopbackProbe({
        url: 'http://127.0.0.1:7890/',
        resourceType: 'mainFrame',
        webContents: { getURL: () => 'https://muse.ai/chat' }
      })
    ).toBe(true)
    // Cross-port loopback probes are blocked even from another local port.
    expect(
      shouldBlockLoopbackProbe({
        url: 'http://127.0.0.1:7890/',
        resourceType: 'xhr',
        frame: { url: 'http://127.0.0.1:41234/probe' }
      })
    ).toBe(true)
    // Explicit same-port loopback page & normal internet requests remain allowed.
    expect(
      shouldBlockLoopbackProbe({
        url: 'http://127.0.0.1:41234/probe',
        resourceType: 'mainFrame',
        webContents: { getURL: () => 'about:blank' }
      })
    ).toBe(false)
    expect(
      shouldBlockLoopbackProbe({
        url: 'http://127.0.0.1:41234/api',
        resourceType: 'xhr',
        frame: { url: 'http://127.0.0.1:41234/probe' }
      })
    ).toBe(false)
    expect(
      shouldBlockLoopbackProbe({
        url: 'https://muse.ai/api/v1',
        resourceType: 'xhr',
        frame: { url: 'https://muse.ai/chat' }
      })
    ).toBe(false)

    // Wire via installSessionHeaderGuard and verify onBeforeRequest + Device-Memory headers.
    const win4GbFp = createDeterministicFingerprint(
      'win-4gb-mem',
      { regionCode: 'US' },
      {
        deviceOs: 'windows'
      }
    )
    win4GbFp.deviceMemory = 4

    let beforeReqHandler:
      | ((details: BeforeRequestDetailsLike, cb: (out: { cancel?: boolean }) => void) => void)
      | null = null
    let beforeSendHandler:
      | ((
          details: { url: string; requestHeaders: Record<string, string> },
          cb: (out: { requestHeaders?: Record<string, string> }) => void
        ) => void)
      | null = null

    installSessionHeaderGuard(
      {
        webRequest: {
          onBeforeRequest(listener) {
            beforeReqHandler = listener
          },
          onBeforeSendHeaders(listener) {
            beforeSendHandler = listener
          }
        }
      },
      win4GbFp
    )

    let blockedResp: { cancel?: boolean } = {}
    beforeReqHandler!(
      {
        url: 'http://127.0.0.1:18792/ping',
        resourceType: 'xhr',
        frame: { url: 'https://muse.ai/' }
      },
      (out) => {
        blockedResp = out
      }
    )
    expect(blockedResp.cancel).toBe(true)

    let normalResp: { cancel?: boolean } = {}
    beforeReqHandler!(
      {
        url: 'https://muse.ai/assets/app.js',
        resourceType: 'script',
        frame: { url: 'https://muse.ai/' }
      },
      (out) => {
        normalResp = out
      }
    )
    expect(normalResp.cancel).toBeUndefined()

    let memHeaders: Record<string, string> = {}
    beforeSendHandler!(
      {
        url: 'https://muse.ai/app',
        requestHeaders: {
          'Sec-CH-Device-Memory': '8',
          'device-memory': '8'
        }
      },
      (out) => {
        memHeaders = out.requestHeaders ?? {}
      }
    )
    expect(memHeaders['Sec-CH-Device-Memory']).toBe('4')
    expect(memHeaders['Device-Memory']).toBe('4')

    // Must NOT inject Device-Memory headers unsolicited when site did not request them.
    let noMemHeaders: Record<string, string> = {}
    beforeSendHandler!({ url: 'https://muse.ai/app', requestHeaders: {} }, (out) => {
      noMemHeaders = out.requestHeaders ?? {}
    })
    expect(noMemHeaders['Sec-CH-Device-Memory']).toBeUndefined()
    expect(noMemHeaders['Device-Memory']).toBeUndefined()
  })

  it('derives coherent WebGPU profiles and hardens Battery, MediaDevices, WebGPU, AnalyserNode, and blob: Worker prelude', async () => {
    const macFpA = createDeterministicFingerprint(
      'hardening-mac-a',
      { regionCode: 'JP' },
      {
        deviceOs: 'macos'
      }
    )
    const macFpB = createDeterministicFingerprint(
      'hardening-mac-b',
      { regionCode: 'JP' },
      {
        deviceOs: 'macos'
      }
    )
    const winFp = createDeterministicFingerprint(
      'hardening-win-a',
      { regionCode: 'US' },
      {
        deviceOs: 'windows'
      }
    )

    expect(resolveEffectiveWebgpuInfo(macFpA)).toEqual({
      vendor: 'apple',
      architecture: 'metal-3',
      device: '',
      description: ''
    })
    const winGpu = resolveEffectiveWebgpuInfo(winFp)
    expect(['nvidia', 'intel', 'amd']).toContain(winGpu.vendor)
    expect(winGpu.vendor).not.toBe('apple')

    function runExtendedRealm(profile: FingerprintProfile, opts?: { grantMediaPerm?: boolean }) {
      class MockNavigator {
        getBattery() {
          return Promise.resolve(new MockBatteryManager())
        }
      }
      class MockBatteryManager {
        get charging() {
          return false
        }
        get chargingTime() {
          return Infinity
        }
        get dischargingTime() {
          return 7200
        }
        get level() {
          return 0.43
        }
      }
      class MockMediaDeviceInfo {}
      class MockInputDeviceInfo extends MockMediaDeviceInfo {}
      class MockMediaDevices {
        enumerateDevices() {
          if (opts?.grantMediaPerm) {
            return Promise.resolve([
              {
                deviceId: 'host-obs-1',
                kind: 'videoinput',
                label: 'OBS Virtual Camera',
                groupId: 'g1'
              },
              { deviceId: 'host-bh-1', kind: 'audioinput', label: 'BlackHole 2ch', groupId: 'g2' }
            ])
          }
          return Promise.resolve([
            { deviceId: '', kind: 'audioinput', label: '', groupId: '' },
            { deviceId: '', kind: 'audioinput', label: '', groupId: '' },
            { deviceId: '', kind: 'videoinput', label: '', groupId: '' },
            { deviceId: '', kind: 'videoinput', label: '', groupId: '' },
            { deviceId: '', kind: 'audiooutput', label: '', groupId: '' }
          ])
        }
      }
      class MockGPUAdapterInfo {
        get vendor() {
          return 'apple'
        }
        get architecture() {
          return 'metal-3'
        }
        get device() {
          return 'real-host-device'
        }
        get description() {
          return 'Real Host Apple GPU'
        }
      }
      class MockGPUAdapter {
        info = new MockGPUAdapterInfo()
        requestAdapterInfo() {
          return Promise.resolve(new MockGPUAdapterInfo())
        }
      }
      class MockGPU {
        requestAdapter(options?: { forceNull?: boolean }) {
          if (options?.forceNull) return Promise.resolve(null)
          return Promise.resolve(new MockGPUAdapter())
        }
      }
      class MockAnalyserNode {
        silent = false
        getFloatFrequencyData(arr: Float32Array) {
          arr.fill(this.silent ? -Infinity : -48.5)
        }
        getByteFrequencyData(arr: Uint8Array) {
          arr.fill(this.silent ? 0 : 120)
        }
        getFloatTimeDomainData(arr: Float32Array) {
          arr.fill(this.silent ? 0 : 0.25)
        }
      }
      class MockBlob {
        parts: unknown[]
        type: string
        constructor(parts: unknown[] = [], init?: { type?: string }) {
          this.parts = parts
          this.type = init?.type ?? ''
        }
        toText(): string {
          return this.parts.map((p) => (p instanceof MockBlob ? p.toText() : String(p))).join('')
        }
      }
      let blobCounter = 0
      const createdBlobs = new Map<string, MockBlob>()
      class MockURL {
        static createObjectURL(obj: MockBlob) {
          blobCounter += 1
          const url = `blob:https://muse.ai/mock-${blobCounter}`
          createdBlobs.set(url, obj)
          return url
        }
        static revokeObjectURL(url: string) {
          createdBlobs.delete(url)
        }
      }
      const spawnedWorkers: Array<{ url: unknown; options: unknown; blobText?: string }> = []
      class MockWorker {
        constructor(url: unknown, options?: unknown) {
          const urlStr = String(url)
          spawnedWorkers.push({
            url,
            options,
            blobText: createdBlobs.get(urlStr)?.toText()
          })
        }
      }

      const sandbox: Record<string, unknown> = {
        Navigator: MockNavigator,
        BatteryManager: MockBatteryManager,
        MediaDeviceInfo: MockMediaDeviceInfo,
        InputDeviceInfo: MockInputDeviceInfo,
        MediaDevices: MockMediaDevices,
        GPUAdapterInfo: MockGPUAdapterInfo,
        GPUAdapter: MockGPUAdapter,
        GPU: MockGPU,
        AnalyserNode: MockAnalyserNode,
        Blob: MockBlob,
        URL: MockURL,
        Worker: MockWorker,
        Float32Array,
        Uint8Array,
        setTimeout
      }
      sandbox.window = sandbox
      sandbox.globalThis = sandbox
      sandbox.navigator = new MockNavigator()
      const context = vm.createContext(sandbox)
      vm.runInContext(buildFingerprintInitScript(profile), context)

      return {
        nav: sandbox.navigator as MockNavigator,
        mediaDevices: new MockMediaDevices(),
        gpu: new MockGPU(),
        analyser: new MockAnalyserNode(),
        MockMediaDeviceInfo,
        spawnedWorkers,
        evalInRealm: (expr: string) => vm.runInContext(expr, context)
      }
    }

    const macRealmA = runExtendedRealm(macFpA)
    const macRealmB = runExtendedRealm(macFpB)
    const macPermRealmA = runExtendedRealm(macFpA, { grantMediaPerm: true })
    const winPermRealm = runExtendedRealm(winFp, { grantMediaPerm: true })

    // 1. Battery API returns fixed desktop AC profile (100%, charging)
    const bat = await macRealmA.nav.getBattery()
    expect(bat.charging).toBe(true)
    expect(bat.chargingTime).toBe(0)
    expect(bat.dischargingTime).toBe(Infinity)
    expect(bat.level).toBe(1)
    expect(macRealmA.evalInRealm('Navigator.prototype.getBattery.toString()')).toBe(
      'function getBattery() { [native code] }'
    )

    // 2. MediaDevices hides 5 host devices -> 3 clean baseline devices pre-permission;
    //    post-permission hides OBS/BlackHole -> deterministic OS-coherent virtual devices,
    //    with ZERO own properties (WeakMap-backed MediaDeviceInfo.prototype getters).
    const preDevices = await macRealmA.mediaDevices.enumerateDevices()
    expect(preDevices).toHaveLength(3)
    expect(preDevices.map((d) => d.kind)).toEqual(['audioinput', 'videoinput', 'audiooutput'])
    expect(preDevices.every((d) => d instanceof macRealmA.MockMediaDeviceInfo)).toBe(true)
    expect(preDevices.every((d) => d.deviceId === '' && d.label === '' && d.groupId === '')).toBe(
      true
    )
    expect(preDevices.every((d) => Object.keys(d).length === 0)).toBe(true)
    expect(preDevices.every((d) => Object.getOwnPropertyNames(d).length === 0)).toBe(true)
    expect(
      macRealmA.evalInRealm(`(() => {
        try {
          Object.getOwnPropertyDescriptor(MediaDeviceInfo.prototype, 'deviceId').get.call({});
          return false;
        } catch (e) {
          return e instanceof TypeError;
        }
      })()`)
    ).toBe(true)

    const macPostA = await macPermRealmA.mediaDevices.enumerateDevices()
    const winPost = await winPermRealm.mediaDevices.enumerateDevices()
    // When media permission IS explicitly granted, real devices pass through untouched so
    // selecting a mic/cam in UI never fails with OverconstrainedError.
    expect(macPostA.map((d) => d.deviceId)).toEqual(['host-obs-1', 'host-bh-1'])
    expect(winPost.map((d) => d.deviceId)).toEqual(['host-obs-1', 'host-bh-1'])
    expect(JSON.parse(JSON.stringify(preDevices))).toEqual([
      { deviceId: '', kind: 'audioinput', label: '', groupId: '' },
      { deviceId: '', kind: 'videoinput', label: '', groupId: '' },
      { deviceId: '', kind: 'audiooutput', label: '', groupId: '' }
    ])

    // 3. WebGPU aligns Windows profile away from Apple Metal while preserving null adapters.
    const winAdapter = await winPermRealm.gpu.requestAdapter()
    expect(winAdapter).not.toBeNull()
    expect(winAdapter!.info.vendor).toBe(winGpu.vendor)
    expect(winAdapter!.info.architecture).toBe(winGpu.architecture)
    expect(winAdapter!.info.device).toBe('')
    expect(winAdapter!.info.description).toBe('')
    const winAdapterInfo = await winAdapter!.requestAdapterInfo()
    expect(winAdapterInfo.vendor).toBe(winGpu.vendor)
    expect(await winPermRealm.gpu.requestAdapter({ forceNull: true })).toBeNull()

    // 4. AnalyserNode preserves exact silence and perturbs non-silent signals differently per account.
    macRealmA.analyser.silent = true
    const silentFf = new Float32Array(32)
    const silentBf = new Uint8Array(32)
    const silentFt = new Float32Array(32)
    macRealmA.analyser.getFloatFrequencyData(silentFf)
    macRealmA.analyser.getByteFrequencyData(silentBf)
    macRealmA.analyser.getFloatTimeDomainData(silentFt)
    expect(Array.from(silentFf).every((v) => v === -Infinity)).toBe(true)
    expect(Array.from(silentBf).every((v) => v === 0)).toBe(true)
    expect(Array.from(silentFt).every((v) => v === 0)).toBe(true)

    macRealmA.analyser.silent = false
    macRealmB.analyser.silent = false
    const activeFfA = new Float32Array(32)
    const activeFfB = new Float32Array(32)
    const activeBfA = new Uint8Array(32)
    const activeBfB = new Uint8Array(32)
    const activeFtA = new Float32Array(32)
    const activeFtB = new Float32Array(32)
    macRealmA.analyser.getFloatFrequencyData(activeFfA)
    macRealmB.analyser.getFloatFrequencyData(activeFfB)
    macRealmA.analyser.getByteFrequencyData(activeBfA)
    macRealmB.analyser.getByteFrequencyData(activeBfB)
    macRealmA.analyser.getFloatTimeDomainData(activeFtA)
    macRealmB.analyser.getFloatTimeDomainData(activeFtB)
    expect(Array.from(activeFfA)).not.toEqual(Array.from(activeFfB))
    expect(Array.from(activeBfA)).not.toEqual(Array.from(activeBfB))
    expect(Array.from(activeFtA)).not.toEqual(Array.from(activeFtB))
    expect(macRealmA.evalInRealm('AnalyserNode.prototype.getFloatFrequencyData.length')).toBe(1)
    expect(macRealmA.evalInRealm('AnalyserNode.prototype.getByteFrequencyData.length')).toBe(1)
    expect(macRealmA.evalInRealm('AnalyserNode.prototype.getFloatTimeDomainData.length')).toBe(1)

    // 5. window.Worker & URL.createObjectURL are NOT hijacked, so class X extends Worker,
    //    Trusted Types, and "use strict" work 100% natively!
    const subclassCheck = winPermRealm.evalInRealm(`(() => {
      class CustomWorker extends Worker {
        customPing() { return 42; }
      }
      const w = new CustomWorker('https://muse.ai/worker.js');
      return {
        isCustom: w instanceof CustomWorker,
        isWorker: w instanceof Worker,
        ping: typeof w.customPing === 'function' ? w.customPing() : -1
      };
    })()`) as { isCustom: boolean; isWorker: boolean; ping: number }
    expect(subclassCheck).toEqual({ isCustom: true, isWorker: true, ping: 42 })

    // Verify the standalone CDP worker prelude sets platform/cores/memory/locale/WebGL cleanly.
    const workerPreludeSource = buildWorkerFingerprintPrelude(winFp)
    class MockWorkerNavigator {}
    class MockWorkerWebGL {
      getParameter(pname: number) {
        if (pname === 37445) return 'Apple'
        if (pname === 37446) return 'Apple Metal'
        return null
      }
    }
    const workerSandbox: Record<string, unknown> = {
      WorkerNavigator: MockWorkerNavigator,
      WebGLRenderingContext: MockWorkerWebGL
    }
    workerSandbox.globalThis = workerSandbox
    workerSandbox.navigator = new MockWorkerNavigator()
    const workerCtx = vm.createContext(workerSandbox)
    vm.runInContext(workerPreludeSource, workerCtx)
    const workerNav = workerSandbox.navigator as Record<string, unknown>
    expect(workerNav.platform).toBe('Win32')
    expect(workerNav.hardwareConcurrency).toBe(winFp.hardwareConcurrency)
    expect(workerNav.deviceMemory).toBe(clampRealChromeDeviceMemory(winFp.deviceMemory))
    expect(workerNav.language).toBe(winFp.locale)
    const workerGl = new MockWorkerWebGL()
    expect(workerGl.getParameter(37446)).toContain('Direct3D11')
  })

  it('propagates CDP overrides & worker prelude via Target.setAutoAttach without Runtime.enable, enforces default-deny permissions, and guards external popups', async () => {
    const macFp = createDeterministicFingerprint(
      'cdp-worker-mac',
      { regionCode: 'JP' },
      {
        deviceOs: 'macos'
      }
    )
    const commands: Array<{
      method: string
      params?: Record<string, unknown>
      sessionId?: string
    }> = []
    const listeners = new Set<CdpMessageListener>()
    const detachListeners = new Set<CdpDetachListener>()
    let attached = false
    let failLocaleOnChild = false
    let scriptCounter = 0

    const dbg: CdpDebuggerLike = {
      isAttached: () => attached,
      attach: () => {
        attached = true
      },
      detach: () => {
        attached = false
      },
      on: ((event: string, listener: CdpMessageListener | CdpDetachListener) => {
        if (event === 'detach') {
          detachListeners.add(listener as CdpDetachListener)
        } else if (event === 'message') {
          listeners.add(listener as CdpMessageListener)
        }
      }) as CdpDebuggerLike['on'],
      off: ((event: string, listener: CdpMessageListener | CdpDetachListener) => {
        if (event === 'detach') {
          detachListeners.delete(listener as CdpDetachListener)
        } else if (event === 'message') {
          listeners.delete(listener as CdpMessageListener)
        }
      }) as CdpDebuggerLike['off'],
      async sendCommand(method, params, sessionId) {
        commands.push({ method, params, sessionId })
        if (failLocaleOnChild && sessionId && method === 'Emulation.setLocaleOverride') {
          throw new Error('locale override unsupported on target')
        }
        if (method === 'Page.addScriptToEvaluateOnNewDocument' && !sessionId) {
          scriptCounter += 1
          return { identifier: `script-${scriptCounter}` }
        }
        return {}
      }
    }

    const res = await applyFingerprintViaCdp({ debugger: dbg }, macFp)
    expect(res.applied).toBe(true)
    expect(res.scriptIdentifier).toBe('script-1')
    expect(listeners.size).toBe(1)
    expect(detachListeners.size).toBe(1)
    expect(
      commands.some(
        (c) =>
          c.method === 'Emulation.setDeviceMetricsOverride' &&
          c.params?.width === 0 &&
          c.params?.height === 0 &&
          c.params?.deviceScaleFactor === macFp.screen.devicePixelRatio &&
          c.params?.screenWidth === macFp.screen.width &&
          c.params?.screenHeight === macFp.screen.height
      )
    ).toBe(true)
    expect(
      commands.some(
        (c) =>
          c.method === 'Target.setAutoAttach' &&
          c.params?.autoAttach === true &&
          c.params?.waitForDebuggerOnStart === true &&
          c.params?.flatten === true
      )
    ).toBe(true)
    expect(commands.some((c) => c.method === 'Runtime.enable')).toBe(false)

    // Simulate a DedicatedWorker attaching paused while Emulation.setLocaleOverride fails:
    // overrides + Runtime.evaluate(workerPrelude) must run and Runtime.runIfWaitingForDebugger MUST still execute!
    failLocaleOnChild = true
    for (const listener of listeners) {
      listener(
        {},
        'Target.attachedToTarget',
        {
          sessionId: 'worker-sess-1',
          targetInfo: { type: 'worker', url: 'https://muse.ai/worker.js' },
          waitingForDebugger: true
        },
        ''
      )
    }
    await new Promise((r) => setTimeout(r, 20))

    const workerCmds = commands.filter((c) => c.sessionId === 'worker-sess-1')
    expect(workerCmds.some((c) => c.method === 'Emulation.setTimezoneOverride')).toBe(true)
    expect(workerCmds.some((c) => c.method === 'Network.setUserAgentOverride')).toBe(true)
    expect(workerCmds.some((c) => c.method === 'Emulation.setUserAgentOverride')).toBe(true)
    expect(
      workerCmds.some(
        (c) =>
          c.method === 'Runtime.evaluate' &&
          typeof c.params?.expression === 'string' &&
          c.params.expression.includes('OffscreenCanvasRenderingContext2D') &&
          !c.params.expression.toLowerCase().includes('museisle')
      )
    ).toBe(true)
    expect(workerCmds.some((c) => c.method === 'Runtime.runIfWaitingForDebugger')).toBe(true)
    expect(workerCmds.some((c) => c.method === 'Runtime.enable')).toBe(false)

    // Re-applying with an updated geo profile removes the prior init script and reuses the single listener.
    const updatedFp = { ...macFp, timezone: 'America/New_York', locale: 'en-US' }
    const res2 = await applyFingerprintViaCdp({ debugger: dbg }, updatedFp)
    expect(res2.scriptIdentifier).toBe('script-2')
    expect(listeners.size).toBe(1)
    expect(detachListeners.size).toBe(1)
    expect(
      commands.some(
        (c) =>
          c.method === 'Page.removeScriptToEvaluateOnNewDocument' &&
          c.params?.identifier === 'script-1'
      )
    ).toBe(true)

    // Simulate a cross-origin OOPIF iframe (e.g. Turnstile / Google Sign-In) attaching paused:
    for (const listener of listeners) {
      listener(
        {},
        'Target.attachedToTarget',
        {
          sessionId: 'oopif-sess-1',
          targetInfo: { type: 'iframe', url: 'https://challenges.cloudflare.com/turnstile' },
          waitingForDebugger: true
        },
        ''
      )
    }
    await new Promise((r) => setTimeout(r, 20))

    const oopifCmds = commands.filter((c) => c.sessionId === 'oopif-sess-1')
    expect(
      oopifCmds.some(
        (c) =>
          c.method === 'Emulation.setTimezoneOverride' &&
          c.params?.timezoneId === 'America/New_York'
      )
    ).toBe(true)
    expect(oopifCmds.some((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument')).toBe(true)
    expect(oopifCmds.some((c) => c.method === 'Target.setAutoAttach')).toBe(true)
    expect(oopifCmds.some((c) => c.method === 'Runtime.runIfWaitingForDebugger')).toBe(true)
    expect(oopifCmds.some((c) => c.method === 'Runtime.enable')).toBe(false)

    // External detach (e.g. DevTools or renderer swap) clears registries so a subsequent re-apply starts clean.
    attached = false
    for (const dl of Array.from(detachListeners)) {
      dl({}, 'replaced_with_devtools')
    }
    expect(listeners.size).toBe(0)
    expect(detachListeners.size).toBe(0)
    const res3 = await applyFingerprintViaCdp({ debugger: dbg }, updatedFp)
    expect(res3.applied).toBe(true)
    expect(attached).toBe(true)
    expect(listeners.size).toBe(1)
    expect(detachListeners.size).toBe(1)

    // Default-deny session permissions: geolocation, media, clipboard-read, notifications, etc. MUST be denied.
    let checkHandler: ((wc: unknown, perm: string, origin: string) => boolean) | null = null
    let reqHandler: ((wc: unknown, perm: string, cb: (allow: boolean) => void) => void) | null =
      null
    let devHandler: ((details: unknown) => boolean) | null = null
    let displayHandler:
      ((req: unknown, cb: (streams: Record<string, never>) => void) => void) | null = null
    installSessionPermissionGuard({
      setPermissionCheckHandler: (h) => {
        checkHandler = h
      },
      setPermissionRequestHandler: (h) => {
        reqHandler = h
      },
      setDevicePermissionHandler: (h) => {
        devHandler = h
      },
      setDisplayMediaRequestHandler: (h) => {
        displayHandler = h
      }
    })

    for (const deniedPerm of [
      'geolocation',
      'media',
      'display-capture',
      'clipboard-read',
      'deprecated-sync-clipboard-read',
      'notifications',
      'hid',
      'usb',
      'serial',
      'midi',
      'openExternal',
      'idle-detection',
      'window-management',
      'fileSystem'
    ]) {
      expect(isAllowedAccountWebPermission(deniedPerm)).toBe(false)
      expect(checkHandler!(null, deniedPerm, 'https://muse.ai')).toBe(false)
      let granted: boolean | undefined
      reqHandler!(null, deniedPerm, (allow) => {
        granted = allow
      })
      expect(granted).toBe(false)
    }
    for (const allowedPerm of ['fullscreen', 'clipboard-sanitized-write', 'mediaKeySystem']) {
      expect(checkHandler!(null, allowedPerm, 'https://muse.ai')).toBe(true)
      let granted: boolean | undefined
      reqHandler!(null, allowedPerm, (allow) => {
        granted = allow
      })
      expect(granted).toBe(true)
    }
    expect(devHandler!({})).toBe(false)
    let displayStreams: Record<string, unknown> | undefined
    displayHandler!({}, (s) => {
      displayStreams = s
    })
    expect(displayStreams).toEqual({})

    // Loopback URLs (including ::ffff:0.0.0.0) must NEVER trigger external open or confirm dialog.
    expect(isLoopbackHostUrl('http://[::ffff:0.0.0.0]:7890')).toBe(true)
    expect(isSafeExternalHttpUrl('http://127.0.0.1:7890/')).toBe(false)
    const openedExternals: string[] = []
    let confirmCalls = 0
    const deniedLoopbackPopup = evaluatePopupOpenRequest('http://127.0.0.1:7890/api', {
      partition: 'persist:test',
      fingerprint: macFp,
      confirmExternalOpen: () => {
        confirmCalls += 1
        return true
      },
      openExternal: (u) => {
        openedExternals.push(u)
      }
    })
    expect(deniedLoopbackPopup.action).toBe('deny')
    expect(confirmCalls).toBe(0)
    expect(openedExternals).toHaveLength(0)

    // External non-loopback URLs require explicit confirmation before shell.openExternal runs.
    evaluatePopupOpenRequest('https://external.example.com/tracker', {
      partition: 'persist:test',
      fingerprint: macFp,
      confirmExternalOpen: async () => false,
      openExternal: (u) => {
        openedExternals.push(u)
      }
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(openedExternals).toHaveLength(0)

    evaluatePopupOpenRequest('https://external.example.com/approved', {
      partition: 'persist:test',
      fingerprint: macFp,
      confirmExternalOpen: async () => true,
      openExternal: (u) => {
        openedExternals.push(u)
      }
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(openedExternals).toEqual(['https://external.example.com/approved'])

    // OAuth popups created via did-create-window must inherit disable_non_proxied_udp, use dynamic
    // getFingerprint(), and re-apply CDP overrides on devtools-closed.
    const parentEvents = new Map<string, (...args: unknown[]) => void>()
    const popupEvents = new Map<string, (...args: unknown[]) => void>()
    const popupWebrtcPolicies: string[] = []
    const popupCdpTimezones: string[] = []
    let activePopupFp = macFp
    attachOAuthPopupGuard(
      {
        debugger: dbg,
        setWindowOpenHandler: () => undefined,
        on: (ev, cb) => {
          parentEvents.set(ev, cb)
        }
      },
      {
        partition: 'persist:test',
        fingerprint: macFp,
        getFingerprint: () => activePopupFp
      }
    )
    activePopupFp = updatedFp
    parentEvents.get('did-create-window')?.({
      webContents: {
        debugger: {
          isAttached: () => true,
          attach: () => undefined,
          detach: () => undefined,
          sendCommand: async (method: string, params?: Record<string, unknown>) => {
            if (
              method === 'Emulation.setTimezoneOverride' &&
              typeof params?.timezoneId === 'string'
            ) {
              popupCdpTimezones.push(params.timezoneId)
            }
            return {}
          }
        },
        setWindowOpenHandler: () => undefined,
        on: (ev: string, cb: (...args: unknown[]) => void) => {
          popupEvents.set(ev, cb)
        },
        setWebRTCIPHandlingPolicy: (p: string) => {
          popupWebrtcPolicies.push(p)
        }
      }
    })
    await new Promise((r) => setTimeout(r, 15))
    expect(popupWebrtcPolicies).toEqual(['disable_non_proxied_udp'])
    expect(popupCdpTimezones).toEqual(['America/New_York'])

    // Closing DevTools on the popup re-applies the latest fingerprint via CDP.
    activePopupFp = { ...updatedFp, timezone: 'Europe/London' }
    popupEvents.get('devtools-closed')?.()
    await new Promise((r) => setTimeout(r, 15))
    expect(popupCdpTimezones).toEqual(['America/New_York', 'Europe/London'])

    // Detach removes both message and detach listeners cleanly.
    detachFingerprintDebugger({ debugger: dbg })
    expect(listeners.size).toBe(0)
    expect(detachListeners.size).toBe(0)
  })

  it('leaves zero global symbols, aligns Chromium 156 GREASE & legacy Chrome UA migration, clamps window geometry, perturbs OffscreenCanvas 2D, and filters cross-OS SpeechSynthesis voices', async () => {
    const macFp = createDeterministicFingerprint(
      'audit-fix-mac',
      { regionCode: 'JP' },
      {
        deviceOs: 'macos'
      }
    )
    const macFpOther = createDeterministicFingerprint(
      'audit-fix-mac-other',
      { regionCode: 'JP' },
      {
        deviceOs: 'macos'
      }
    )
    const winFp = createDeterministicFingerprint(
      'audit-fix-win',
      { regionCode: 'US' },
      {
        deviceOs: 'windows'
      }
    )

    // 1. Zero global symbols and zero "museisle" marker string in both init script & worker prelude.
    const initScript = buildFingerprintInitScript(macFp)
    const workerPrelude = buildWorkerFingerprintPrelude(macFp)
    expect(initScript.toLowerCase()).not.toContain('museisle')
    expect(workerPrelude.toLowerCase()).not.toContain('museisle')

    // 2. Chromium 156 GREASE brand & idempotent legacy Chrome 134/135 migration.
    expect(macFp.userAgentMetadata.brands[0]).toEqual({
      brand: 'Not:A-Brand',
      version: DEFAULT_CHROME_GREASE_VERSION
    })
    expect(macFp.userAgentMetadata.fullVersionList?.[0]).toEqual({
      brand: 'Not:A-Brand',
      version: DEFAULT_CHROME_GREASE_FULL_VERSION
    })

    const legacyChrome134: FingerprintProfile = {
      ...winFp,
      profileSeed: 'legacy-134-seed',
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.6998.166 Safari/537.36',
      userAgentMetadata: {
        ...winFp.userAgentMetadata,
        brands: [
          { brand: 'Chromium', version: '134' },
          { brand: 'Google Chrome', version: '134' },
          { brand: 'Not:A-Brand', version: '24' }
        ],
        fullVersionList: [
          { brand: 'Chromium', version: '134.0.6998.166' },
          { brand: 'Google Chrome', version: '134.0.6998.166' },
          { brand: 'Not:A-Brand', version: '24.0.0.0' }
        ],
        fullVersion: '134.0.6998.166'
      }
    }
    const synced = syncFingerprintChromeVersion(legacyChrome134)
    expect(synced.changed).toBe(true)
    expect(synced.fingerprint.userAgent).toContain('Chrome/156.0.8078.')
    expect(synced.fingerprint.userAgent).toContain('Windows NT 10.0; Win64; x64')
    expect(synced.fingerprint.userAgentMetadata.brands[0]).toEqual({
      brand: 'Not:A-Brand',
      version: '8'
    })
    expect(synced.fingerprint.userAgentMetadata.fullVersionList?.[0]).toEqual({
      brand: 'Not:A-Brand',
      version: '8.0.0.0'
    })
    // OS, seed, screen, WebGL, geo remain 100% preserved.
    expect(synced.fingerprint.profileSeed).toBe(legacyChrome134.profileSeed)
    expect(synced.fingerprint.deviceOs).toBe(legacyChrome134.deviceOs)
    expect(synced.fingerprint.webgl).toEqual(legacyChrome134.webgl)
    expect(synced.fingerprint.screen).toEqual(legacyChrome134.screen)
    expect(synced.fingerprint.timezone).toBe(legacyChrome134.timezone)
    expect(syncFingerprintChromeVersion(synced.fingerprint).changed).toBe(false)

    // Non-Chrome custom UAs must not be touched.
    const customNonChrome = { ...winFp, userAgent: 'Mozilla/5.0 Firefox/135.0' }
    expect(syncFingerprintChromeVersion(customNonChrome).changed).toBe(false)

    // Store-level startup migration persists atomically and is idempotent.
    const dir = makeTempDir()
    const legacyAccount: MuseAccount = {
      id: 'acc-legacy-134',
      name: 'Legacy 134',
      roleNote: '',
      visibility: 'team',
      pinned: false,
      proxySlotId: null,
      strictProxyOnly: true,
      fingerprint: legacyChrome134,
      health: 'active',
      createdAt: 1700000000000,
      updatedAt: 1700000000000
    }
    writeFileSync(join(dir, 'accounts.json'), JSON.stringify([legacyAccount], null, 2))
    const store = new AppStore(dir)
    expect(await store.migrateStaleChromeVersions()).toBe(1)
    expect(await store.migrateStaleChromeVersions()).toBe(0)
    const afterMig = store.getAccount('acc-legacy-134')!
    expect(afterMig.fingerprint.userAgent).toContain('Chrome/156.0.8078.')
    expect(afterMig.fingerprint.userAgentMetadata.brands[0]).toEqual({
      brand: 'Not:A-Brand',
      version: '8'
    })

    // 3. Window geometry clamping, OffscreenCanvas 2D perturbation (main + Worker),
    //    SpeechSynthesis cross-OS filtering, and zero global symbols in mock realm.
    const makePixelGrid = (w: number, h: number) => {
      const data = new Uint8ClampedArray(w * h * 4)
      for (let y = 4; y < 20; y += 1) {
        for (let x = 4; x < 20; x += 1) {
          const i = (y * w + x) * 4
          data[i] = 100
          data[i + 1] = 140
          data[i + 2] = 180
          data[i + 3] = 255
        }
      }
      return data
    }

    function runAuditRealm(profile: FingerprintProfile) {
      class MockScreen {}
      class MockOffscreenCtx2D {
        private pixels: Uint8ClampedArray
        constructor(public canvas: MockOffscreenCanvas) {
          this.pixels = makePixelGrid(canvas.width, canvas.height)
        }
        drawImage(src: MockOffscreenCanvas) {
          this.pixels = new Uint8ClampedArray(src._ctx.pixels)
        }
        getImageData(_x: number, _y: number, _w: number, _h: number) {
          return { data: new Uint8ClampedArray(this.pixels) }
        }
        putImageData(img: { data: Uint8ClampedArray }) {
          this.pixels = new Uint8ClampedArray(img.data)
        }
        _rawPixels() {
          return this.pixels
        }
      }
      class MockOffscreenCanvas {
        _ctx: MockOffscreenCtx2D
        constructor(
          public width: number,
          public height: number
        ) {
          this._ctx = new MockOffscreenCtx2D(this)
        }
        getContext(type: string) {
          return type === '2d' ? this._ctx : null
        }
        async convertToBlob() {
          return { bytes: new Uint8Array(this._ctx._rawPixels()) }
        }
      }
      class MockSpeechSynthesis {
        getVoices() {
          return [
            { name: 'Samantha', voiceURI: 'com.apple.voice.compact.en-US.Samantha', lang: 'en-US' },
            { name: 'Tingting', voiceURI: 'com.apple.voice.compact.zh-CN.Tingting', lang: 'zh-CN' },
            {
              name: 'Microsoft Zira - English (United States)',
              voiceURI: 'Microsoft Zira',
              lang: 'en-US'
            },
            { name: 'Google US English', voiceURI: 'Google US English', lang: 'en-US' }
          ]
        }
      }

      const sandbox: Record<string, unknown> = {
        Screen: MockScreen,
        CanvasRenderingContext2D: MockOffscreenCtx2D,
        OffscreenCanvasRenderingContext2D: MockOffscreenCtx2D,
        OffscreenCanvas: MockOffscreenCanvas,
        SpeechSynthesis: MockSpeechSynthesis,
        Uint8ClampedArray,
        Uint8Array
      }
      // Simulate host BrowserWindow larger than spoofed 13" screen (outerHeight=1200 > 956)
      Object.defineProperties(sandbox, {
        innerWidth: { get: () => 1200, configurable: true, enumerable: true },
        innerHeight: { get: () => 800, configurable: true, enumerable: true },
        outerWidth: { get: () => 1800, set: () => undefined, configurable: true, enumerable: true },
        outerHeight: {
          get: () => 1200,
          set: () => undefined,
          configurable: true,
          enumerable: true
        },
        screenX: { get: () => 900, set: () => undefined, configurable: true, enumerable: true },
        screenLeft: { get: () => 900, set: () => undefined, configurable: true, enumerable: true },
        screenY: { get: () => 500, set: () => undefined, configurable: true, enumerable: true },
        screenTop: { get: () => 500, set: () => undefined, configurable: true, enumerable: true },
        devicePixelRatio: {
          get: () => 1,
          set: () => undefined,
          configurable: true,
          enumerable: true
        }
      })
      sandbox.window = sandbox
      sandbox.globalThis = sandbox
      sandbox.screen = new MockScreen()
      sandbox.speechSynthesis = new MockSpeechSynthesis()

      const ctx = vm.createContext(sandbox)
      vm.runInContext(buildFingerprintInitScript(profile), ctx)

      return {
        sandbox,
        makeOffscreen: () => new MockOffscreenCanvas(32, 32),
        speech: sandbox.speechSynthesis as MockSpeechSynthesis,
        evalInRealm: (code: string) => vm.runInContext(code, ctx)
      }
    }

    const macRealm = runAuditRealm(macFp)
    const macRealmOther = runAuditRealm(macFpOther)
    const winRealm = runAuditRealm(winFp)

    // Zero own symbols on window!
    expect(Object.getOwnPropertySymbols(macRealm.sandbox)).toEqual([])
    expect(macRealm.evalInRealm('Object.getOwnPropertySymbols(window)')).toEqual([])

    // Window geometry clamped cleanly inside spoofed screen and >= innerWidth/innerHeight!
    const effScreen = resolveEffectiveScreenMetrics(macFp)
    expect(macRealm.sandbox.outerWidth).toBeGreaterThanOrEqual(1200)
    expect(macRealm.sandbox.outerWidth).toBeLessThanOrEqual(effScreen.availWidth)
    expect(macRealm.sandbox.outerHeight).toBeGreaterThanOrEqual(800)
    expect(macRealm.sandbox.outerHeight).toBeLessThanOrEqual(effScreen.availHeight)
    expect(macRealm.sandbox.screenX).toBeGreaterThanOrEqual(effScreen.availLeft)
    expect(
      (macRealm.sandbox.screenX as number) + (macRealm.sandbox.outerWidth as number)
    ).toBeLessThanOrEqual(effScreen.availLeft + effScreen.availWidth)
    expect(macRealm.sandbox.screenY).toBeGreaterThanOrEqual(effScreen.availTop)
    expect(
      (macRealm.sandbox.screenY as number) + (macRealm.sandbox.outerHeight as number)
    ).toBeLessThanOrEqual(effScreen.availTop + effScreen.availHeight)
    expect(macRealm.sandbox.devicePixelRatio).toBe(effScreen.devicePixelRatio)

    // OffscreenCanvas 2D getImageData & convertToBlob are deterministic, idempotent, and account-distinct.
    const offA = macRealm.makeOffscreen()
    const offB = macRealmOther.makeOffscreen()
    const offPixelsA = offA.getContext('2d')!.getImageData(0, 0, 32, 32).data
    const offPixelsB = offB.getContext('2d')!.getImageData(0, 0, 32, 32).data
    expect(Buffer.from(offPixelsA).equals(Buffer.from(offPixelsB))).toBe(false)
    const blobOffA = await offA.convertToBlob()
    const blobOffB = await offB.convertToBlob()
    expect(Buffer.from(blobOffA.bytes).equals(Buffer.from(blobOffB.bytes))).toBe(false)
    expect(
      macRealm.evalInRealm('OffscreenCanvasRenderingContext2D.prototype.getImageData.length')
    ).toBe(4)
    expect(macRealm.evalInRealm('OffscreenCanvas.prototype.convertToBlob.length')).toBe(0)

    // 50 repeated OffscreenCanvas read/write cycles must never drift by more than 1.
    const offEdit = macRealm.makeOffscreen()
    const offEditCtx = offEdit.getContext('2d')!
    const origOff = new Uint8ClampedArray(offEditCtx._rawPixels())
    for (let i = 0; i < 50; i += 1) {
      offEditCtx.putImageData(offEditCtx.getImageData(0, 0, 32, 32))
    }
    const finalOff = offEditCtx._rawPixels()
    let maxOffDrift = 0
    for (let i = 0; i < origOff.length; i += 1) {
      maxOffDrift = Math.max(maxOffDrift, Math.abs(finalOff[i]! - origOff[i]!))
    }
    expect(maxOffDrift).toBeLessThanOrEqual(1)

    // Worker prelude OffscreenCanvas produces identical pixels to main-thread OffscreenCanvas and leaves zero global symbols!
    class WorkerOffscreenCtx2D {
      private pixels = makePixelGrid(32, 32)
      getImageData(_x: number, _y: number, _w: number, _h: number) {
        return { data: new Uint8ClampedArray(this.pixels) }
      }
    }
    const wSandbox: Record<string, unknown> = {
      OffscreenCanvasRenderingContext2D: WorkerOffscreenCtx2D,
      Uint8ClampedArray
    }
    wSandbox.globalThis = wSandbox
    const wCtx = vm.createContext(wSandbox)
    vm.runInContext(workerPrelude, wCtx)
    expect(Object.getOwnPropertySymbols(wSandbox)).toEqual([])
    const workerOffPixels = new WorkerOffscreenCtx2D().getImageData(0, 0, 32, 32).data
    expect(Buffer.from(workerOffPixels).equals(Buffer.from(offPixelsA))).toBe(true)

    // High-bit 32-bit unsigned noiseSeed (>= 0x80000000) must still perturb RGB channels (not negative alpha index!).
    const highBitFp = { ...macFp, noiseSeed: 0xfffffffd }
    const highBitRealm = runAuditRealm(highBitFp)
    const highBitPixels = highBitRealm
      .makeOffscreen()
      .getContext('2d')!
      .getImageData(0, 0, 32, 32).data
    let highBitRgbDiffs = 0
    for (let i = 0; i < highBitPixels.length; i += 4) {
      if (highBitPixels[i + 3] === 255) {
        if (
          highBitPixels[i] !== 100 ||
          highBitPixels[i + 1] !== 140 ||
          highBitPixels[i + 2] !== 180
        ) {
          highBitRgbDiffs += 1
        }
      }
    }
    expect(highBitRgbDiffs).toBeGreaterThanOrEqual(1)

    // SpeechSynthesis voice filtering: Windows profile hides macOS voices; macOS profile hides Microsoft voices.
    const winVoices = winRealm.speech.getVoices().map((v) => v.name)
    expect(winVoices).not.toContain('Samantha')
    expect(winVoices).not.toContain('Tingting')
    expect(winVoices).toContain('Microsoft Zira - English (United States)')
    expect(winVoices).toContain('Google US English')

    const macVoices = macRealm.speech.getVoices().map((v) => v.name)
    expect(macVoices).toContain('Samantha')
    expect(macVoices).toContain('Tingting')
    expect(macVoices).toContain('Google US English')
    expect(macVoices).not.toContain('Microsoft Zira - English (United States)')

    // 4. Subframe (same-origin iframe & cross-origin OOPIF) outerWidth/outerHeight must reflect the
    //    top-level browser window rather than the tiny 300x65 iframe's innerWidth/innerHeight.
    const sameOriginIframe: Record<string, unknown> = { Screen: class {} }
    Object.defineProperties(sameOriginIframe, {
      innerWidth: { get: () => 300, configurable: true, enumerable: true },
      innerHeight: { get: () => 65, configurable: true, enumerable: true },
      outerWidth: { get: () => 1800, set: () => undefined, configurable: true, enumerable: true },
      outerHeight: { get: () => 1200, set: () => undefined, configurable: true, enumerable: true },
      screenX: { get: () => 900, set: () => undefined, configurable: true, enumerable: true },
      screenY: { get: () => 500, set: () => undefined, configurable: true, enumerable: true }
    })
    sameOriginIframe.window = sameOriginIframe
    sameOriginIframe.self = sameOriginIframe
    sameOriginIframe.top = macRealm.sandbox
    sameOriginIframe.globalThis = sameOriginIframe
    vm.runInContext(buildFingerprintInitScript(macFp), vm.createContext(sameOriginIframe))
    expect(sameOriginIframe.outerWidth).toBe(macRealm.sandbox.outerWidth)
    expect(sameOriginIframe.outerHeight).toBe(macRealm.sandbox.outerHeight)
    expect(sameOriginIframe.screenX).toBe(macRealm.sandbox.screenX)
    expect(sameOriginIframe.screenY).toBe(macRealm.sandbox.screenY)

    const crossOriginTop = new Proxy(
      {},
      {
        get() {
          throw new Error(
            'SecurityError: Blocked a frame with origin from accessing a cross-origin frame.'
          )
        }
      }
    )
    const crossOriginIframe: Record<string, unknown> = { Screen: class {} }
    Object.defineProperties(crossOriginIframe, {
      innerWidth: { get: () => 300, configurable: true, enumerable: true },
      innerHeight: { get: () => 65, configurable: true, enumerable: true },
      outerWidth: {
        get: () => effScreen.availWidth + 400,
        set: () => undefined,
        configurable: true,
        enumerable: true
      },
      outerHeight: {
        get: () => effScreen.availHeight + 400,
        set: () => undefined,
        configurable: true,
        enumerable: true
      }
    })
    crossOriginIframe.window = crossOriginIframe
    crossOriginIframe.self = crossOriginIframe
    crossOriginIframe.top = crossOriginTop
    crossOriginIframe.globalThis = crossOriginIframe
    vm.runInContext(buildFingerprintInitScript(macFp), vm.createContext(crossOriginIframe))
    expect(crossOriginIframe.outerWidth).toBe(effScreen.availWidth)
    expect(crossOriginIframe.outerHeight).toBe(effScreen.availHeight)
  })
})
