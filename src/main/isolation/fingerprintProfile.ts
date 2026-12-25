/**
 * Per-account frozen fingerprint application via Chrome DevTools Protocol (CDP).
 *
 * Security & Isolation Design:
 * - Applies Timezone, Locale, and User-Agent (+ full Client Hints metadata) at the CDP level
 *   so values are consistent across HTTP requests, JS `Intl`, `Date`, and `navigator.userAgentData`.
 * - Injects a minimal, deterministic micro-perturbation script via
 *   `Page.addScriptToEvaluateOnNewDocument` seeded strictly by `profile.noiseSeed`.
 * - Completely distinct from `MuseBridge`: never references or injects `__museIsleTeamBridge`,
 *   making it safe for BOTH `team` and `standalone` isolated views.
 */

import {
  clampRealChromeDeviceMemory,
  resolveEffectiveScreenMetrics,
  resolveEffectiveWebglProfile
} from '@shared/deviceProfiles'
import type { FingerprintProfile } from '@shared/types'

export interface CdpDebuggerLike {
  isAttached(): boolean
  attach(protocolVersion?: string): void
  detach(): void
  sendCommand(method: string, commandParams?: Record<string, unknown>): Promise<unknown>
}

export interface DebuggerHost {
  debugger: CdpDebuggerLike
  isDestroyed?: () => boolean
}

export interface FingerprintApplyResult {
  applied: boolean
  scriptIdentifier?: string
  error?: string
}

function mapPlatformToNavigatorPlatform(platform: string): string {
  const lower = platform.toLowerCase()
  if (lower.includes('win')) return 'Win32'
  if (lower.includes('mac') || lower.includes('darwin')) return 'MacIntel'
  if (lower.includes('linux')) return 'Linux x86_64'
  return 'Win32'
}

/**
 * Build a minimal, deterministic, Proxy-free init script for
 * `Page.addScriptToEvaluateOnNewDocument`.
 *
 * Covers:
 * - `navigator` (`hardwareConcurrency`, Chrome-capped `deviceMemory <= 8`, `language`, `languages`)
 * - `window.screen` (`width`, `height`, `availWidth`, `availHeight`, `availTop`, `availLeft`,
 *   `colorDepth`, `pixelDepth`) and `window.devicePixelRatio`
 * - WebGL1 & WebGL2 `UNMASKED_VENDOR_WEBGL` / `UNMASKED_RENDERER_WEBGL` coherent with device OS
 * - 2D Canvas readback (`getImageData`, `toDataURL`, `toBlob`) deterministic 1-bit micro-perturbation
 *   anchored on non-transparent content pixels
 * - `AudioBuffer` (`getChannelData`, `copyFromChannel`) deterministic sub-audible (`~1e-7`) offset
 * - Clean `[native code]` masking for `Function.prototype.toString` without JS Proxy traps
 *
 * Strictly avoids noisy JS Proxy traps and NEVER touches `__museIsleTeamBridge`.
 */
export function buildFingerprintInitScript(profile: FingerprintProfile): string {
  const screen = resolveEffectiveScreenMetrics(profile)
  const webgl = resolveEffectiveWebglProfile(profile)
  const config = {
    seed: profile.noiseSeed >>> 0,
    hardwareConcurrency: profile.hardwareConcurrency,
    deviceMemory: clampRealChromeDeviceMemory(profile.deviceMemory),
    locale: profile.locale,
    languages: buildLanguagesList(profile.locale, profile.acceptLanguage),
    screen,
    webgl
  }

  return `(() => {
  const GUARD = Symbol.for('museisle.cdp.fp.v2');
  if (globalThis[GUARD]) return;
  Object.defineProperty(globalThis, GUARD, { value: true, configurable: false, enumerable: false });

  const cfg = ${JSON.stringify(config)};

  // Lightweight Function.prototype.toString masking (no JS Proxy).
  const nativeMap = new WeakMap();
  const origFnToString = Function.prototype.toString;
  const markNative = (fn, name) => {
    if (typeof fn === 'function') {
      nativeMap.set(fn, 'function ' + name + '() { [native code] }');
    }
    return fn;
  };
  const wrappedToString = function toString() {
    if (nativeMap.has(this)) return nativeMap.get(this);
    return origFnToString.call(this);
  };
  markNative(wrappedToString, 'toString');
  try {
    Object.defineProperty(Function.prototype, 'toString', {
      value: wrappedToString,
      writable: true,
      configurable: true,
      enumerable: false
    });
  } catch {
    // Ignore restricted realm.
  }

  const defineGetter = (target, prop, value) => {
    if (!target) return;
    try {
      const origDesc = Object.getOwnPropertyDescriptor(target, prop);
      const origGet = origDesc && typeof origDesc.get === 'function' ? origDesc.get : null;
      const getter = function () {
        // Preserve native TypeError: Illegal invocation when invoked on prototype or invalid receiver.
        if (origGet) origGet.call(this);
        return value;
      };
      try {
        Object.defineProperty(getter, 'name', { value: 'get ' + prop, configurable: true });
      } catch {}
      markNative(getter, 'get ' + prop);
      Object.defineProperty(target, prop, {
        get: getter,
        configurable: true,
        enumerable: true
      });
    } catch {
      // Ignore non-configurable properties in restricted realms.
    }
  };

  // 1. Navigator hardware & language consistency.
  if (typeof Navigator !== 'undefined' && Navigator.prototype) {
    defineGetter(Navigator.prototype, 'hardwareConcurrency', cfg.hardwareConcurrency);
    defineGetter(Navigator.prototype, 'deviceMemory', cfg.deviceMemory);
    defineGetter(Navigator.prototype, 'language', cfg.locale);
    defineGetter(Navigator.prototype, 'languages', Object.freeze(cfg.languages.slice()));
  }

  // 2. Screen geometry consistency (matching OS menu bar / taskbar offsets).
  if (typeof Screen !== 'undefined' && Screen.prototype) {
    defineGetter(Screen.prototype, 'width', cfg.screen.width);
    defineGetter(Screen.prototype, 'height', cfg.screen.height);
    defineGetter(Screen.prototype, 'availWidth', cfg.screen.availWidth);
    defineGetter(Screen.prototype, 'availHeight', cfg.screen.availHeight);
    defineGetter(Screen.prototype, 'availTop', cfg.screen.availTop);
    defineGetter(Screen.prototype, 'availLeft', cfg.screen.availLeft);
    defineGetter(Screen.prototype, 'colorDepth', cfg.screen.colorDepth);
    defineGetter(Screen.prototype, 'pixelDepth', cfg.screen.pixelDepth);
  }
  if (typeof window !== 'undefined' && cfg.screen.devicePixelRatio) {
    try {
      // Native Chrome exposes window.devicePixelRatio as a writable data property, not a getter.
      Object.defineProperty(window, 'devicePixelRatio', {
        value: cfg.screen.devicePixelRatio,
        writable: true,
        configurable: true,
        enumerable: true
      });
    } catch {
      // Ignore restricted realm.
    }
  }

  // 3. WebGL1 & WebGL2 unmasked vendor/renderer alignment (prevents Windows UA + Apple GPU mismatch).
  const UNMASKED_VENDOR_WEBGL = 37445;
  const UNMASKED_RENDERER_WEBGL = 37446;
  const patchWebGLProto = (ctor) => {
    if (!ctor || !ctor.prototype || typeof ctor.prototype.getParameter !== 'function') return;
    const origGetParameter = ctor.prototype.getParameter;
    ctor.prototype.getParameter = markNative(function getParameter(pname) {
      // Always invoke native first so invalid receivers throw native Illegal invocation
      // and unenabled WEBGL_debug_renderer_info still returns null per spec.
      const orig = origGetParameter.apply(this, arguments);
      if (typeof orig === 'string') {
        if (pname === UNMASKED_VENDOR_WEBGL) return cfg.webgl.vendor;
        if (pname === UNMASKED_RENDERER_WEBGL) return cfg.webgl.renderer;
      }
      return orig;
    }, 'getParameter');
  };
  if (typeof WebGLRenderingContext !== 'undefined') patchWebGLProto(WebGLRenderingContext);
  if (typeof WebGL2RenderingContext !== 'undefined') patchWebGLProto(WebGL2RenderingContext);

  // 4. Deterministic 1-bit 2D Canvas perturbation seeded strictly by profile.noiseSeed.
  // Anchors on actual non-transparent pixels so canvases with transparent (0,0) corners still differentiate.
  const seed = cfg.seed >>> 0;
  const delta1 = (seed & 1) === 0 ? 1 : -1;
  const delta2 = ((seed >> 1) & 1) === 0 ? 1 : -1;
  const channel1 = (seed >> 2) % 3;
  const channel2 = (channel1 + 1 + ((seed >> 4) & 1)) % 3;
  const stride = 97 + (seed % 53);

  const nudgeByte = (val, delta) => {
    if (val === 0) return 1;
    if (val === 255) return 254;
    return val + delta;
  };

  const findVisiblePixel = (data, pixelCount, startPixel) => {
    if (pixelCount <= 0) return -1;
    const step = pixelCount > 4096 ? Math.max(1, Math.floor(pixelCount / 4096)) : 1;
    for (let i = 0; i < pixelCount; i += step) {
      const p = (startPixel + i) % pixelCount;
      if (data[p * 4 + 3] > 0) return p;
    }
    if (step > 1) {
      for (let i = 0; i < pixelCount; i += 1) {
        const p = (startPixel + i) % pixelCount;
        if (data[p * 4 + 3] > 0) return p;
      }
    }
    return -1;
  };

  const perturbImageData = (imageData) => {
    if (!imageData || !imageData.data || imageData.data.length < 4) return false;
    const data = imageData.data;
    const pixelCount = Math.floor(data.length / 4);
    const p1 = findVisiblePixel(data, pixelCount, seed % pixelCount);
    if (p1 < 0) return false;
    data[p1 * 4 + channel1] = nudgeByte(data[p1 * 4 + channel1], delta1);
    if (pixelCount > 1) {
      const p2 = findVisiblePixel(data, pixelCount, (p1 + stride) % pixelCount);
      if (p2 >= 0) {
        data[p2 * 4 + channel2] = nudgeByte(data[p2 * 4 + channel2], delta2);
      }
    }
    return true;
  };

  const origGetImageData =
    typeof CanvasRenderingContext2D !== 'undefined' && CanvasRenderingContext2D.prototype
      ? CanvasRenderingContext2D.prototype.getImageData
      : null;

  if (origGetImageData) {
    CanvasRenderingContext2D.prototype.getImageData = markNative(function getImageData(sx, sy, sw, sh) {
      const result = origGetImageData.apply(this, arguments);
      perturbImageData(result);
      return result;
    }, 'getImageData');
  }

  const buildPerturbedCanvasCopy = (canvas) => {
    if (!origGetImageData || !canvas || canvas.width <= 0 || canvas.height <= 0) return null;
    if (canvas.width > 1024 || canvas.height > 1024) return null;
    const copy = document.createElement('canvas');
    copy.width = canvas.width;
    copy.height = canvas.height;
    const ctx = copy.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(canvas, 0, 0);
    const img = origGetImageData.call(ctx, 0, 0, copy.width, copy.height);
    if (!perturbImageData(img)) return null;
    ctx.putImageData(img, 0, 0);
    return copy;
  };

  if (typeof HTMLCanvasElement !== 'undefined' && HTMLCanvasElement.prototype) {
    const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
    if (typeof origToDataURL === 'function') {
      HTMLCanvasElement.prototype.toDataURL = markNative(function toDataURL() {
        try {
          const copy = buildPerturbedCanvasCopy(this);
          if (copy) return origToDataURL.apply(copy, arguments);
        } catch {
          // Fall back to native toDataURL for tainted or WebGL canvases.
        }
        return origToDataURL.apply(this, arguments);
      }, 'toDataURL');
    }

    const origToBlob = HTMLCanvasElement.prototype.toBlob;
    if (typeof origToBlob === 'function') {
      HTMLCanvasElement.prototype.toBlob = markNative(function toBlob(callback) {
        try {
          const copy = buildPerturbedCanvasCopy(this);
          if (copy) return origToBlob.apply(copy, arguments);
        } catch {
          // Fall back to native toBlob for tainted or WebGL canvases.
        }
        return origToBlob.apply(this, arguments);
      }, 'toBlob');
    }
  }

  // 5. Deterministic, idempotent AudioContext micro-perturbation (~1e-7, sub-audible).
  if (typeof AudioBuffer !== 'undefined' && AudioBuffer.prototype) {
    const perturbedChannels = new WeakSet();
    const audioStep = (((seed >>> 6) % 17) - 8) || 3;
    const audioOffset = audioStep * 1e-7;
    const origGetChannelData = AudioBuffer.prototype.getChannelData;

    if (typeof origGetChannelData === 'function') {
      const wrappedGetChannelData = markNative(function getChannelData(channel) {
        const data = origGetChannelData.apply(this, arguments);
        if (data && data.length >= 16 && !perturbedChannels.has(data)) {
          const chSalt = (Number(channel) || 0) * 31;
          const idxA = (seed + chSalt) % data.length;
          if (Number.isFinite(data[idxA])) {
            data[idxA] = data[idxA] + audioOffset;
          }
          // Classic OfflineAudioContext probes slice [4500..5000]; apply deterministic offset there too.
          if (data.length > 4500) {
            const windowSize = Math.min(500, data.length - 4500);
            const idxB = 4500 + ((seed + chSalt + stride) % windowSize);
            if (idxB !== idxA && Number.isFinite(data[idxB])) {
              data[idxB] = data[idxB] - audioOffset * 0.5;
            }
          }
          perturbedChannels.add(data);
        }
        return data;
      }, 'getChannelData');
      AudioBuffer.prototype.getChannelData = wrappedGetChannelData;

      if (typeof AudioBuffer.prototype.copyFromChannel === 'function') {
        const origCopyFromChannel = AudioBuffer.prototype.copyFromChannel;
        AudioBuffer.prototype.copyFromChannel = markNative(function copyFromChannel(
          destination,
          channelNumber
        ) {
          try {
            wrappedGetChannelData.call(this, channelNumber);
          } catch {
            // Let native copyFromChannel throw exact DOMException on invalid channel index.
          }
          return origCopyFromChannel.apply(this, arguments);
        }, 'copyFromChannel');
      }
    }
  }
})();`
}

export function buildLanguagesList(locale: string, acceptLanguage: string): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  const push = (tag: string): void => {
    const trimmed = tag.trim()
    if (!trimmed) return
    const key = trimmed.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    result.push(trimmed)
  }

  push(locale)
  for (const part of acceptLanguage.split(',')) {
    const tag = part.split(';')[0]?.trim()
    if (tag) push(tag)
  }
  const baseLang = locale.split('-')[0]
  if (baseLang) push(baseLang)
  return result.length > 0 ? result : ['en-US', 'en']
}

const DEFAULT_CDP_COMMAND_TIMEOUT_MS = 5_000

async function sendCdpCommandWithTimeout(
  dbg: CdpDebuggerLike,
  method: string,
  commandParams?: Record<string, unknown>,
  timeoutMs = DEFAULT_CDP_COMMAND_TIMEOUT_MS
): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      commandParams !== undefined ? dbg.sendCommand(method, commandParams) : dbg.sendCommand(method),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`CDP command timed out after ${timeoutMs}ms: ${method}`))
        }, timeoutMs)
      })
    ])
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
  }
}

/**
 * Attach CDP debugger (if needed) and apply the account's frozen `FingerprintProfile`.
 *
 * Commands executed:
 * - `Page.enable`
 * - `Emulation.setTimezoneOverride`
 * - `Emulation.setLocaleOverride`
 * - `Network.setUserAgentOverride` (with full `userAgentMetadata` Client Hints)
 * - `Page.addScriptToEvaluateOnNewDocument` (deterministic micro-perturbation script)
 */
export async function applyFingerprintViaCdp(
  host: DebuggerHost,
  profile: FingerprintProfile,
  options?: { commandTimeoutMs?: number }
): Promise<FingerprintApplyResult> {
  if (host.isDestroyed?.()) {
    return { applied: false, error: 'WebContents already destroyed' }
  }

  const dbg = host.debugger
  const timeoutMs = options?.commandTimeoutMs ?? DEFAULT_CDP_COMMAND_TIMEOUT_MS
  try {
    if (!dbg.isAttached()) {
      dbg.attach('1.3')
    }

    await sendCdpCommandWithTimeout(dbg, 'Page.enable', undefined, timeoutMs).catch(() => undefined)

    await sendCdpCommandWithTimeout(
      dbg,
      'Emulation.setTimezoneOverride',
      { timezoneId: profile.timezone },
      timeoutMs
    )

    await sendCdpCommandWithTimeout(
      dbg,
      'Emulation.setLocaleOverride',
      { locale: profile.locale },
      timeoutMs
    ).catch(() => {
      // Older Chromium builds may ignore duplicate locale overrides on the same target.
    })

    await sendCdpCommandWithTimeout(
      dbg,
      'Network.setUserAgentOverride',
      {
        userAgent: profile.userAgent,
        acceptLanguage: profile.acceptLanguage,
        platform: mapPlatformToNavigatorPlatform(profile.userAgentMetadata.platform),
        userAgentMetadata: {
          brands: profile.userAgentMetadata.brands,
          fullVersionList: profile.userAgentMetadata.fullVersionList,
          fullVersion: profile.userAgentMetadata.fullVersion,
          platform: profile.userAgentMetadata.platform,
          platformVersion: profile.userAgentMetadata.platformVersion,
          architecture: profile.userAgentMetadata.architecture,
          model: profile.userAgentMetadata.model,
          mobile: profile.userAgentMetadata.mobile,
          bitness: profile.userAgentMetadata.bitness ?? '64',
          wow64: profile.userAgentMetadata.wow64 ?? false
        }
      },
      timeoutMs
    )

    const source = buildFingerprintInitScript(profile)
    const addRes = (await sendCdpCommandWithTimeout(
      dbg,
      'Page.addScriptToEvaluateOnNewDocument',
      { source },
      timeoutMs
    )) as { identifier?: string } | undefined

    return {
      applied: true,
      scriptIdentifier: addRes?.identifier
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return {
      applied: false,
      error: message
    }
  }
}

export function detachFingerprintDebugger(host: DebuggerHost): void {
  try {
    if (!host.isDestroyed?.() && host.debugger.isAttached()) {
      host.debugger.detach()
    }
  } catch {
    // Ignore detach errors during teardown.
  }
}
