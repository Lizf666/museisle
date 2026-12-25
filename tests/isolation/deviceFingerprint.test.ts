import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CHROME_134_VERSIONS,
  MACOS_DEVICE_PRESETS,
  WINDOWS_DEVICE_PRESETS,
  clampRealChromeDeviceMemory,
  inferDeviceOsFromFingerprint,
  resolveEffectiveScreenMetrics,
  resolveEffectiveWebglProfile
} from '@shared/deviceProfiles'
import type { FingerprintProfile, MuseAccount } from '@shared/types'
import {
  applyFingerprintViaCdp,
  buildFingerprintInitScript,
  type CdpDebuggerLike
} from '../../src/main/isolation/fingerprintProfile'
import { installSessionHeaderGuard } from '../../src/main/isolation/oauthGuard'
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
  it('contains distinct, internally coherent macOS (20) and Windows (16) presets aligned with Chrome 134', () => {
    expect(MACOS_DEVICE_PRESETS.length).toBeGreaterThanOrEqual(18)
    expect(WINDOWS_DEVICE_PRESETS.length).toBeGreaterThanOrEqual(16)
    expect(CHROME_134_VERSIONS.every((v) => v.startsWith('134.0.6998.'))).toBe(true)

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
    expect(macFp.userAgent).toContain('Chrome/134.0.6998.')
    expect(macFp.userAgentMetadata.platform).toBe('macOS')
    expect(macFp.userAgentMetadata.architecture).toBe('arm')
    expect(macFp.webgl?.vendor).toBe('Google Inc. (Apple)')
    expect(macFp.deviceMemory).toBeLessThanOrEqual(8)

    const winFp = createDeterministicFingerprint('seed-win-auto', undefined, {
      hostPlatform: 'win32'
    })
    expect(winFp.deviceOs).toBe('windows')
    expect(winFp.userAgent).toContain('Windows NT 10.0; Win64; x64')
    expect(winFp.userAgent).toContain('Chrome/134.0.6998.')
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
    expect(rerolledMac.fingerprint.devicePresetId).not.toBe(switchedToMac.fingerprint.devicePresetId)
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
    const macFpA = createDeterministicFingerprint('realm-mac-a', { regionCode: 'JP' }, {
      deviceOs: 'macos'
    })
    const macFpB = createDeterministicFingerprint('realm-mac-b', { regionCode: 'JP' }, {
      deviceOs: 'macos'
    })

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
    const macFp = createDeterministicFingerprint('cdp-mac-hints', { regionCode: 'JP' }, {
      deviceOs: 'macos'
    })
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
    handler!(
      { url: 'https://accounts.google.com/signin', requestHeaders: {} },
      (out) => {
        googleHeaders = out.requestHeaders ?? {}
      }
    )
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
})
