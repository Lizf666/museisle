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
  inferDeviceOsFromFingerprint,
  resolveEffectiveScreenMetrics,
  resolveEffectiveWebglProfile,
  resolveEffectiveWebgpuInfo
} from '@shared/deviceProfiles'
import type { FingerprintProfile } from '@shared/types'

export type CdpMessageListener = (
  event: unknown,
  method: string,
  params: Record<string, unknown>,
  sessionId: string
) => void

export type CdpDetachListener = (event: unknown, reason: string) => void

export interface CdpDebuggerLike {
  isAttached(): boolean
  attach(protocolVersion?: string): void
  detach(): void
  sendCommand(
    method: string,
    commandParams?: Record<string, unknown>,
    sessionId?: string
  ): Promise<unknown>
  on?(event: 'message', listener: CdpMessageListener): unknown
  on?(event: 'detach', listener: CdpDetachListener): unknown
  off?(event: 'message', listener: CdpMessageListener): unknown
  off?(event: 'detach', listener: CdpDetachListener): unknown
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

function buildWorkerPreludeScript(workerConfig: {
  seed: number
  platform: string
  hardwareConcurrency: number
  deviceMemory: number
  locale: string
  languages: string[]
  webgl: { vendor: string; renderer: string }
  webgpu: { vendor: string; architecture: string; device: string; description: string }
}): string {
  return `(() => {
  const cfg = ${JSON.stringify(workerConfig)};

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
  } catch {}

  const defineGetter = (target, prop, value) => {
    if (!target) return;
    try {
      const origDesc = Object.getOwnPropertyDescriptor(target, prop);
      const origGet = origDesc && typeof origDesc.get === 'function' ? origDesc.get : null;
      const getter = function () {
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
    } catch {}
  };

  const navProto =
    typeof WorkerNavigator !== 'undefined' && WorkerNavigator.prototype
      ? WorkerNavigator.prototype
      : typeof Navigator !== 'undefined' && Navigator.prototype
        ? Navigator.prototype
        : null;
  if (navProto) {
    defineGetter(navProto, 'platform', cfg.platform);
    defineGetter(navProto, 'hardwareConcurrency', cfg.hardwareConcurrency);
    defineGetter(navProto, 'deviceMemory', cfg.deviceMemory);
    defineGetter(navProto, 'language', cfg.locale);
    defineGetter(navProto, 'languages', Object.freeze(cfg.languages.slice()));
  }

  const UNMASKED_VENDOR_WEBGL = 37445;
  const UNMASKED_RENDERER_WEBGL = 37446;
  const patchWebGLProto = (ctor) => {
    if (!ctor || !ctor.prototype || typeof ctor.prototype.getParameter !== 'function') return;
    const origGetParameter = ctor.prototype.getParameter;
    ctor.prototype.getParameter = markNative(function getParameter(pname) {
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

  // OffscreenCanvas 2D deterministic, idempotent 1-bit LSB perturbation (matches main-thread Canvas).
  const seed = cfg.seed >>> 0;
  const channel1 = (seed >>> 2) % 3;
  const channel2 = (channel1 + 1 + ((seed >>> 4) & 1)) % 3;
  const stride = 97 + (seed % 53);
  const forceLsbBit = (val, targetBit) => {
    if ((val & 1) === targetBit) return val;
    if (val === 255) return 254;
    if (val === 0) return 1;
    return targetBit === 1 ? val + 1 : val - 1;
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
    data[p1 * 4 + channel1] = forceLsbBit(data[p1 * 4 + channel1], 1);
    if (pixelCount > 1) {
      const p2 = findVisiblePixel(data, pixelCount, (p1 + stride) % pixelCount);
      if (p2 >= 0 && p2 !== p1) {
        data[p2 * 4 + channel2] = forceLsbBit(data[p2 * 4 + channel2], 0);
      }
    }
    return true;
  };

  const origOffscreenGetImageData =
    typeof OffscreenCanvasRenderingContext2D !== 'undefined' &&
    OffscreenCanvasRenderingContext2D.prototype
      ? OffscreenCanvasRenderingContext2D.prototype.getImageData
      : null;
  if (typeof origOffscreenGetImageData === 'function') {
    OffscreenCanvasRenderingContext2D.prototype.getImageData = markNative(
      function getImageData(sx, sy, sw, sh) {
        const result = origOffscreenGetImageData.apply(this, arguments);
        perturbImageData(result);
        return result;
      },
      'getImageData'
    );
  }
  if (
    typeof OffscreenCanvas !== 'undefined' &&
    OffscreenCanvas.prototype &&
    typeof OffscreenCanvas.prototype.convertToBlob === 'function'
  ) {
    const origConvertToBlob = OffscreenCanvas.prototype.convertToBlob;
    OffscreenCanvas.prototype.convertToBlob = markNative(function convertToBlob() {
      try {
        if (
          origOffscreenGetImageData &&
          this &&
          this.width > 0 &&
          this.height > 0 &&
          this.width <= 1024 &&
          this.height <= 1024
        ) {
          const copy = new OffscreenCanvas(this.width, this.height);
          const ctx = copy.getContext('2d');
          if (ctx) {
            ctx.drawImage(this, 0, 0);
            const img = origOffscreenGetImageData.call(ctx, 0, 0, copy.width, copy.height);
            if (perturbImageData(img)) {
              ctx.putImageData(img, 0, 0);
              return origConvertToBlob.apply(copy, arguments);
            }
          }
        }
      } catch {
        // Fall back to native convertToBlob for tainted, WebGL, or detached OffscreenCanvases.
      }
      return origConvertToBlob.apply(this, arguments);
    }, 'convertToBlob');
  }

  const patchedGpuProtos = new WeakSet();
  const patchGpuProto = (proto) => {
    if (!proto || proto === Object.prototype || patchedGpuProtos.has(proto)) return;
    patchedGpuProtos.add(proto);
    defineGetter(proto, 'vendor', cfg.webgpu.vendor);
    defineGetter(proto, 'architecture', cfg.webgpu.architecture);
    defineGetter(proto, 'device', cfg.webgpu.device);
    defineGetter(proto, 'description', cfg.webgpu.description);
  };
  if (typeof GPUAdapterInfo !== 'undefined' && GPUAdapterInfo.prototype) {
    patchGpuProto(GPUAdapterInfo.prototype);
  }
  if (typeof GPU !== 'undefined' && GPU.prototype && typeof GPU.prototype.requestAdapter === 'function') {
    const origRequestAdapter = GPU.prototype.requestAdapter;
    GPU.prototype.requestAdapter = markNative(function requestAdapter() {
      const promise = origRequestAdapter.apply(this, arguments);
      if (promise && typeof promise.then === 'function') {
        return promise.then((adapter) => {
          if (adapter && typeof adapter === 'object') {
            try {
              const info = adapter.info;
              if (info && typeof info === 'object') {
                const proto = Object.getPrototypeOf(info);
                if (proto && proto !== Object.prototype) {
                  patchGpuProto(proto);
                } else {
                  defineGetter(info, 'vendor', cfg.webgpu.vendor);
                  defineGetter(info, 'architecture', cfg.webgpu.architecture);
                  defineGetter(info, 'device', cfg.webgpu.device);
                  defineGetter(info, 'description', cfg.webgpu.description);
                }
              }
            } catch {}
          }
          return adapter;
        });
      }
      return promise;
    }, 'requestAdapter');
  }
})();`
}

/**
 * Build a self-contained Worker/ServiceWorker/SharedWorker fingerprint prelude evaluated
 * via CDP `Runtime.evaluate` on paused worker targets (without calling `Runtime.enable`
 * and without hijacking `window.Worker` or `URL.createObjectURL`).
 */
export function buildWorkerFingerprintPrelude(profile: FingerprintProfile): string {
  const webgl = resolveEffectiveWebglProfile(profile)
  const webgpu = resolveEffectiveWebgpuInfo(profile)
  const languages = buildLanguagesList(profile.locale, profile.acceptLanguage)
  const deviceMemory = clampRealChromeDeviceMemory(profile.deviceMemory)
  return buildWorkerPreludeScript({
    seed: profile.noiseSeed >>> 0,
    platform: mapPlatformToNavigatorPlatform(profile.userAgentMetadata.platform),
    hardwareConcurrency: profile.hardwareConcurrency,
    deviceMemory,
    locale: profile.locale,
    languages,
    webgl,
    webgpu
  })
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
 * - 2D Canvas readback (`getImageData`, `toDataURL`, `toBlob`) deterministic, mathematically
 *   idempotent 1-bit LSB encoding (zero cumulative drift across repeated read/write edit cycles)
 * - `AudioBuffer` (`getChannelData`, `copyFromChannel`) and `AnalyserNode` deterministic sub-audible
 *   perturbation (preserving exact silence)
 * - Battery API fixed desktop AC profile (`charging: true, level: 1`)
 * - `MediaDevices.enumerateDevices()` pre-permission 3-device baseline (zero own properties;
 *   passes real devices through if permission is explicitly granted so selection never throws OverconstrainedError)
 * - WebGPU (`GPUAdapterInfo` / `GPU.requestAdapter`) alignment with OS/WebGL GPU
 * - Clean `[native code]` masking for `Function.prototype.toString` without JS Proxy traps
 *
 * Strictly avoids noisy JS Proxy traps, never hijacks `window.Worker` / `URL.createObjectURL`,
 * and NEVER touches `__museIsleTeamBridge`.
 */
export function buildFingerprintInitScript(profile: FingerprintProfile): string {
  const os = inferDeviceOsFromFingerprint(profile)
  const screen = resolveEffectiveScreenMetrics(profile)
  const webgl = resolveEffectiveWebglProfile(profile)
  const webgpu = resolveEffectiveWebgpuInfo(profile)
  const languages = buildLanguagesList(profile.locale, profile.acceptLanguage)
  const deviceMemory = clampRealChromeDeviceMemory(profile.deviceMemory)
  const config = {
    seed: profile.noiseSeed >>> 0,
    os,
    hardwareConcurrency: profile.hardwareConcurrency,
    deviceMemory,
    locale: profile.locale,
    languages,
    screen,
    webgl,
    webgpu
  }

  return `(() => {
  const cfg = ${JSON.stringify(config)};

  // Lightweight Function.prototype.toString masking (no JS Proxy, zero global symbols).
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

  // 2. Screen & window geometry consistency (matching OS menu bar / taskbar offsets).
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
    // When CDP Emulation.setDeviceMetricsOverride already applied the target DPR natively,
    // keep the untouched C++ property; otherwise install a compatible fallback.
    if (window.devicePixelRatio !== cfg.screen.devicePixelRatio) {
      try {
        const dprDesc = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio');
        if (dprDesc && typeof dprDesc.get === 'function') {
          const origDprGet = dprDesc.get;
          const dprGetter = function () {
            origDprGet.call(this);
            return cfg.screen.devicePixelRatio;
          };
          try {
            Object.defineProperty(dprGetter, 'name', { value: 'get devicePixelRatio', configurable: true });
          } catch {}
          markNative(dprGetter, 'get devicePixelRatio');
          Object.defineProperty(window, 'devicePixelRatio', {
            get: dprGetter,
            set: dprDesc.set,
            configurable: true,
            enumerable: true
          });
        } else {
          Object.defineProperty(window, 'devicePixelRatio', {
            value: cfg.screen.devicePixelRatio,
            writable: true,
            configurable: true,
            enumerable: true
          });
        }
      } catch {
        // Ignore restricted realm.
      }
    }

    // Clamp window outerWidth/outerHeight/screenX/screenY so the window is never reported as
    // physically larger than the spoofed monitor or smaller than innerWidth/innerHeight.
    const readWindowProp = (prop) => {
      const desc = Object.getOwnPropertyDescriptor(window, prop);
      if (desc && typeof desc.get === 'function') {
        const origGet = desc.get;
        return () => {
          try {
            return Number(origGet.call(window)) || 0;
          } catch {
            return 0;
          }
        };
      }
      if (desc && typeof desc.value === 'number') {
        return () => Number(window[prop]) || 0;
      }
      return null;
    };

    const readInnerWidth = readWindowProp('innerWidth');
    const readInnerHeight = readWindowProp('innerHeight');
    const readOrigOuterWidth = readWindowProp('outerWidth');
    const readOrigOuterHeight = readWindowProp('outerHeight');
    const readOrigScreenX = readWindowProp('screenX') || readWindowProp('screenLeft');
    const readOrigScreenY = readWindowProp('screenY') || readWindowProp('screenTop');

    const chromeFrameW = cfg.os === 'macos' ? 0 : 16;
    const chromeFrameH = cfg.os === 'macos' ? 87 : 88;
    const isTopFrame = (() => {
      try {
        return window.self === window.top;
      } catch {
        return false;
      }
    })();

    const readSameOriginTopMetric = (prop) => {
      if (isTopFrame) return null;
      try {
        if (window.top && window.top !== window) {
          const val = window.top[prop];
          if (typeof val === 'number' && Number.isFinite(val)) return val;
        }
      } catch {
        // Cross-origin OOPIF cannot read window.top; fall back to clamping native outer dimensions.
      }
      return null;
    };

    const computeOuterWidth = () => {
      if (!isTopFrame) {
        const topVal = readSameOriginTopMetric('outerWidth');
        if (topVal !== null) return topVal;
        const ow = readOrigOuterWidth ? Math.max(0, readOrigOuterWidth()) : cfg.screen.availWidth;
        return Math.min(cfg.screen.availWidth, ow || cfg.screen.availWidth);
      }
      const iw = readInnerWidth ? Math.max(0, readInnerWidth()) : 0;
      if (iw <= 0) {
        const ow = readOrigOuterWidth ? Math.max(0, readOrigOuterWidth()) : cfg.screen.availWidth;
        return Math.min(cfg.screen.availWidth, ow || cfg.screen.availWidth);
      }
      const desired = iw + chromeFrameW;
      if (iw <= cfg.screen.availWidth) {
        return Math.min(cfg.screen.availWidth, Math.max(iw, desired));
      }
      if (iw <= cfg.screen.width) {
        return Math.min(cfg.screen.width, Math.max(iw, desired));
      }
      return iw;
    };

    const computeOuterHeight = () => {
      if (!isTopFrame) {
        const topVal = readSameOriginTopMetric('outerHeight');
        if (topVal !== null) return topVal;
        const oh = readOrigOuterHeight ? Math.max(0, readOrigOuterHeight()) : cfg.screen.availHeight;
        return Math.min(cfg.screen.availHeight, oh || cfg.screen.availHeight);
      }
      const ih = readInnerHeight ? Math.max(0, readInnerHeight()) : 0;
      if (ih <= 0) {
        const oh = readOrigOuterHeight ? Math.max(0, readOrigOuterHeight()) : cfg.screen.availHeight;
        return Math.min(cfg.screen.availHeight, oh || cfg.screen.availHeight);
      }
      const desired = ih + chromeFrameH;
      if (ih <= cfg.screen.availHeight) {
        return Math.min(cfg.screen.availHeight, Math.max(ih, desired));
      }
      if (ih <= cfg.screen.height) {
        return Math.min(cfg.screen.height, Math.max(ih, desired));
      }
      return ih;
    };

    const computeScreenX = () => {
      if (!isTopFrame) {
        const topVal = readSameOriginTopMetric('screenX');
        if (topVal !== null) return topVal;
      }
      const minX = cfg.screen.availLeft;
      const maxX = Math.max(minX, cfg.screen.availLeft + cfg.screen.availWidth - computeOuterWidth());
      const raw = readOrigScreenX ? readOrigScreenX() : minX;
      return Math.max(minX, Math.min(maxX, raw));
    };

    const computeScreenY = () => {
      if (!isTopFrame) {
        const topVal = readSameOriginTopMetric('screenY');
        if (topVal !== null) return topVal;
      }
      const minY = cfg.screen.availTop;
      const maxY = Math.max(minY, cfg.screen.availTop + cfg.screen.availHeight - computeOuterHeight());
      const raw = readOrigScreenY ? readOrigScreenY() : minY;
      return Math.max(minY, Math.min(maxY, raw));
    };

    const defineWindowMetric = (prop, computeFn) => {
      const origDesc = Object.getOwnPropertyDescriptor(window, prop);
      if (!origDesc && !readInnerWidth && !readInnerHeight) return;
      try {
        const origGet = origDesc && typeof origDesc.get === 'function' ? origDesc.get : null;
        const getter = function () {
          if (origGet) origGet.call(this);
          return computeFn();
        };
        try {
          Object.defineProperty(getter, 'name', { value: 'get ' + prop, configurable: true });
        } catch {}
        markNative(getter, 'get ' + prop);
        Object.defineProperty(window, prop, {
          get: getter,
          set: origDesc && typeof origDesc.set === 'function' ? origDesc.set : undefined,
          configurable: true,
          enumerable: true
        });
      } catch {
        // Ignore restricted realm.
      }
    };

    defineWindowMetric('outerWidth', computeOuterWidth);
    defineWindowMetric('outerHeight', computeOuterHeight);
    defineWindowMetric('screenX', computeScreenX);
    defineWindowMetric('screenLeft', computeScreenX);
    defineWindowMetric('screenY', computeScreenY);
    defineWindowMetric('screenTop', computeScreenY);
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
  const delta2 = ((seed >>> 1) & 1) === 0 ? 1 : -1;
  const channel1 = (seed >>> 2) % 3;
  const channel2 = (channel1 + 1 + ((seed >>> 4) & 1)) % 3;
  const stride = 97 + (seed % 53);
  const audioStep = (((seed >>> 6) % 17) - 8) || 3;
  const audioOffset = audioStep * 1e-7;
  const freqDbOffset = audioStep * 1e-4;

  const nudgeByte = (val, delta) => {
    if (val === 0) return 1;
    if (val === 255) return 254;
    return val + delta;
  };

  // Mathematically idempotent 1-bit LSB quantization: f(f(x)) === f(x).
  // Repeated getImageData -> putImageData edit cycles can never drift more than 1/255.
  const forceLsbBit = (val, targetBit) => {
    if ((val & 1) === targetBit) return val;
    if (val === 255) return 254;
    if (val === 0) return 1;
    return targetBit === 1 ? val + 1 : val - 1;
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
    // Lock p1 to odd (bit=1) and p2 to even (bit=0) so every uniform color is perturbed
    // deterministically by seed while remaining 100% idempotent on repeated read-write cycles.
    data[p1 * 4 + channel1] = forceLsbBit(data[p1 * 4 + channel1], 1);
    if (pixelCount > 1) {
      const p2 = findVisiblePixel(data, pixelCount, (p1 + stride) % pixelCount);
      if (p2 >= 0 && p2 !== p1) {
        data[p2 * 4 + channel2] = forceLsbBit(data[p2 * 4 + channel2], 0);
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

  // 4b. OffscreenCanvas 2D idempotent perturbation (keeps main-thread HTMLCanvasElement,
  //     main-thread OffscreenCanvas, and Worker OffscreenCanvas 100% consistent).
  const origOffscreenGetImageData =
    typeof OffscreenCanvasRenderingContext2D !== 'undefined' &&
    OffscreenCanvasRenderingContext2D.prototype
      ? OffscreenCanvasRenderingContext2D.prototype.getImageData
      : null;
  if (typeof origOffscreenGetImageData === 'function') {
    OffscreenCanvasRenderingContext2D.prototype.getImageData = markNative(
      function getImageData(sx, sy, sw, sh) {
        const result = origOffscreenGetImageData.apply(this, arguments);
        perturbImageData(result);
        return result;
      },
      'getImageData'
    );
  }
  if (
    typeof OffscreenCanvas !== 'undefined' &&
    OffscreenCanvas.prototype &&
    typeof OffscreenCanvas.prototype.convertToBlob === 'function'
  ) {
    const origConvertToBlob = OffscreenCanvas.prototype.convertToBlob;
    OffscreenCanvas.prototype.convertToBlob = markNative(function convertToBlob() {
      try {
        if (
          origOffscreenGetImageData &&
          this &&
          this.width > 0 &&
          this.height > 0 &&
          this.width <= 1024 &&
          this.height <= 1024
        ) {
          const copy = new OffscreenCanvas(this.width, this.height);
          const ctx = copy.getContext('2d');
          if (ctx) {
            ctx.drawImage(this, 0, 0);
            const img = origOffscreenGetImageData.call(ctx, 0, 0, copy.width, copy.height);
            if (perturbImageData(img)) {
              ctx.putImageData(img, 0, 0);
              return origConvertToBlob.apply(copy, arguments);
            }
          }
        }
      } catch {
        // Fall back to native convertToBlob for tainted, WebGL, or detached OffscreenCanvases.
      }
      return origConvertToBlob.apply(this, arguments);
    }, 'convertToBlob');
  }

  // 5. Deterministic, idempotent AudioContext micro-perturbation (~1e-7, sub-audible).
  if (typeof AudioBuffer !== 'undefined' && AudioBuffer.prototype) {
    const perturbedChannels = new WeakSet();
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

  // 6. Battery API fixed desktop AC profile (prevents same-laptop multi-account battery correlation).
  const patchedBatteryProtos = new WeakSet();
  const patchBatteryProto = (proto) => {
    if (!proto || proto === Object.prototype || patchedBatteryProtos.has(proto)) return;
    patchedBatteryProtos.add(proto);
    defineGetter(proto, 'charging', true);
    defineGetter(proto, 'chargingTime', 0);
    defineGetter(proto, 'dischargingTime', Infinity);
    defineGetter(proto, 'level', 1);
  };
  if (typeof BatteryManager !== 'undefined' && BatteryManager.prototype) {
    patchBatteryProto(BatteryManager.prototype);
  }
  if (
    typeof Navigator !== 'undefined' &&
    Navigator.prototype &&
    typeof Navigator.prototype.getBattery === 'function'
  ) {
    const origGetBattery = Navigator.prototype.getBattery;
    Navigator.prototype.getBattery = markNative(function getBattery() {
      const promise = origGetBattery.apply(this, arguments);
      if (promise && typeof promise.then === 'function') {
        return promise.then((mgr) => {
          if (mgr && typeof mgr === 'object') {
            const proto = Object.getPrototypeOf(mgr);
            if (proto && proto !== Object.prototype) {
              patchBatteryProto(proto);
            } else {
              defineGetter(mgr, 'charging', true);
              defineGetter(mgr, 'chargingTime', 0);
              defineGetter(mgr, 'dischargingTime', Infinity);
              defineGetter(mgr, 'level', 1);
            }
          }
          return mgr;
        });
      }
      return promise;
    }, 'getBattery');
  }

  // 7. MediaDevices virtualization (hides host cameras/mics/OBS/BlackHole devices across accounts).
  if (
    typeof MediaDevices !== 'undefined' &&
    MediaDevices.prototype &&
    typeof MediaDevices.prototype.enumerateDevices === 'function'
  ) {
    const virtualDeviceData = new WeakMap();
    const hasMediaDeviceProto =
      typeof MediaDeviceInfo !== 'undefined' && Boolean(MediaDeviceInfo.prototype);

    if (hasMediaDeviceProto) {
      const patchDeviceGetter = (prop) => {
        try {
          const origDesc = Object.getOwnPropertyDescriptor(MediaDeviceInfo.prototype, prop);
          const origGet = origDesc && typeof origDesc.get === 'function' ? origDesc.get : null;
          const getter = function () {
            const virtual = virtualDeviceData.get(this);
            if (virtual) return virtual[prop];
            if (origGet) return origGet.call(this);
            throw new TypeError('Illegal invocation');
          };
          try {
            Object.defineProperty(getter, 'name', { value: 'get ' + prop, configurable: true });
          } catch {}
          markNative(getter, 'get ' + prop);
          Object.defineProperty(MediaDeviceInfo.prototype, prop, {
            get: getter,
            configurable: true,
            enumerable: true
          });
        } catch {}
      };
      patchDeviceGetter('deviceId');
      patchDeviceGetter('kind');
      patchDeviceGetter('label');
      patchDeviceGetter('groupId');

      const origToJSON =
        typeof MediaDeviceInfo.prototype.toJSON === 'function'
          ? MediaDeviceInfo.prototype.toJSON
          : null;
      try {
        Object.defineProperty(MediaDeviceInfo.prototype, 'toJSON', {
          value: markNative(function toJSON() {
            const virtual = virtualDeviceData.get(this);
            if (virtual) {
              return {
                deviceId: virtual.deviceId,
                kind: virtual.kind,
                label: virtual.label,
                groupId: virtual.groupId
              };
            }
            if (origToJSON) return origToJSON.apply(this, arguments);
            throw new TypeError('Illegal invocation');
          }, 'toJSON'),
          writable: true,
          enumerable: true,
          configurable: true
        });
      } catch {}

      if (typeof InputDeviceInfo !== 'undefined' && InputDeviceInfo.prototype) {
        const origGetCaps =
          typeof InputDeviceInfo.prototype.getCapabilities === 'function'
            ? InputDeviceInfo.prototype.getCapabilities
            : null;
        try {
          Object.defineProperty(InputDeviceInfo.prototype, 'getCapabilities', {
            value: markNative(function getCapabilities() {
              const virtual = virtualDeviceData.get(this);
              if (virtual && (virtual.kind === 'audioinput' || virtual.kind === 'videoinput')) {
                return {};
              }
              if (origGetCaps) return origGetCaps.apply(this, arguments);
              throw new TypeError('Illegal invocation');
            }, 'getCapabilities'),
            writable: true,
            enumerable: true,
            configurable: true
          });
        } catch {}
      }
    }

    const makeVirtualDevice = (spec) => {
      if (hasMediaDeviceProto) {
        const proto =
          (spec.kind === 'audioinput' || spec.kind === 'videoinput') &&
          typeof InputDeviceInfo !== 'undefined' &&
          InputDeviceInfo.prototype
            ? InputDeviceInfo.prototype
            : MediaDeviceInfo.prototype;
        const dev = Object.create(proto);
        virtualDeviceData.set(dev, spec);
        return dev;
      }
      return {
        deviceId: spec.deviceId,
        kind: spec.kind,
        label: spec.label,
        groupId: spec.groupId,
        toJSON() {
          return {
            deviceId: spec.deviceId,
            kind: spec.kind,
            label: spec.label,
            groupId: spec.groupId
          };
        }
      };
    };

    const prePermSpecs = [
      { deviceId: '', kind: 'audioinput', label: '', groupId: '' },
      { deviceId: '', kind: 'videoinput', label: '', groupId: '' },
      { deviceId: '', kind: 'audiooutput', label: '', groupId: '' }
    ];

    const origEnumerateDevices = MediaDevices.prototype.enumerateDevices;
    MediaDevices.prototype.enumerateDevices = markNative(function enumerateDevices() {
      const promise = origEnumerateDevices.apply(this, arguments);
      if (promise && typeof promise.then === 'function') {
        return promise.then((realList) => {
          const hasPermission =
            Array.isArray(realList) &&
            realList.some((d) => Boolean(d && (d.label || d.deviceId)));
          // If media permission was explicitly granted, pass real devices through so
          // getUserMedia({ deviceId: { exact } }) never fails with OverconstrainedError.
          if (hasPermission) return realList;
          return prePermSpecs.map(makeVirtualDevice);
        });
      }
      return promise;
    }, 'enumerateDevices');
  }

  // 8. WebGPU adapter info alignment (prevents Windows profile on macOS from leaking Apple Metal).
  const patchedWebgpuProtos = new WeakSet();
  const patchWebgpuProto = (proto) => {
    if (!proto || proto === Object.prototype || patchedWebgpuProtos.has(proto)) return;
    patchedWebgpuProtos.add(proto);
    defineGetter(proto, 'vendor', cfg.webgpu.vendor);
    defineGetter(proto, 'architecture', cfg.webgpu.architecture);
    defineGetter(proto, 'device', cfg.webgpu.device);
    defineGetter(proto, 'description', cfg.webgpu.description);
  };
  const alignWebgpuInfo = (info) => {
    if (!info || typeof info !== 'object') return info;
    const proto = Object.getPrototypeOf(info);
    if (proto && proto !== Object.prototype) {
      patchWebgpuProto(proto);
    } else {
      defineGetter(info, 'vendor', cfg.webgpu.vendor);
      defineGetter(info, 'architecture', cfg.webgpu.architecture);
      defineGetter(info, 'device', cfg.webgpu.device);
      defineGetter(info, 'description', cfg.webgpu.description);
    }
    return info;
  };
  if (typeof GPUAdapterInfo !== 'undefined' && GPUAdapterInfo.prototype) {
    patchWebgpuProto(GPUAdapterInfo.prototype);
  }
  if (typeof GPU !== 'undefined' && GPU.prototype && typeof GPU.prototype.requestAdapter === 'function') {
    const origRequestAdapter = GPU.prototype.requestAdapter;
    GPU.prototype.requestAdapter = markNative(function requestAdapter() {
      const promise = origRequestAdapter.apply(this, arguments);
      if (promise && typeof promise.then === 'function') {
        return promise.then((adapter) => {
          if (adapter && typeof adapter === 'object') {
            try {
              if (adapter.info) alignWebgpuInfo(adapter.info);
            } catch {}
          }
          return adapter;
        });
      }
      return promise;
    }, 'requestAdapter');
  }
  if (
    typeof GPUAdapter !== 'undefined' &&
    GPUAdapter.prototype &&
    typeof GPUAdapter.prototype.requestAdapterInfo === 'function'
  ) {
    const origRequestAdapterInfo = GPUAdapter.prototype.requestAdapterInfo;
    GPUAdapter.prototype.requestAdapterInfo = markNative(function requestAdapterInfo() {
      const promise = origRequestAdapterInfo.apply(this, arguments);
      if (promise && typeof promise.then === 'function') {
        return promise.then((info) => alignWebgpuInfo(info));
      }
      return promise;
    }, 'requestAdapterInfo');
  }

  // 9. Audio AnalyserNode deterministic perturbation (preserves exact silence).
  if (typeof AnalyserNode !== 'undefined' && AnalyserNode.prototype) {
    const findActiveBin = (arr, start, predicate) => {
      const len = arr.length;
      if (len <= 0) return -1;
      for (let i = 0; i < len; i += 1) {
        const idx = (start + i) % len;
        if (predicate(arr[idx])) return idx;
      }
      return -1;
    };

    if (typeof AnalyserNode.prototype.getFloatFrequencyData === 'function') {
      const origGetFloatFreq = AnalyserNode.prototype.getFloatFrequencyData;
      AnalyserNode.prototype.getFloatFrequencyData = markNative(function getFloatFrequencyData(array) {
        const res = origGetFloatFreq.apply(this, arguments);
        if (array && typeof array.length === 'number' && array.length >= 4) {
          const isFiniteSignal = (v) => Number.isFinite(v) && v > -1000;
          const idxA = findActiveBin(array, seed % array.length, isFiniteSignal);
          if (idxA >= 0) {
            array[idxA] = array[idxA] + freqDbOffset;
            const idxB = findActiveBin(array, (idxA + stride) % array.length, isFiniteSignal);
            if (idxB >= 0 && idxB !== idxA) {
              array[idxB] = array[idxB] - freqDbOffset * 0.5;
            }
          }
        }
        return res;
      }, 'getFloatFrequencyData');
    }

    if (typeof AnalyserNode.prototype.getByteFrequencyData === 'function') {
      const origGetByteFreq = AnalyserNode.prototype.getByteFrequencyData;
      AnalyserNode.prototype.getByteFrequencyData = markNative(function getByteFrequencyData(array) {
        const res = origGetByteFreq.apply(this, arguments);
        if (array && typeof array.length === 'number' && array.length >= 4) {
          const isNonZero = (v) => v > 0;
          const idxA = findActiveBin(array, seed % array.length, isNonZero);
          if (idxA >= 0) {
            array[idxA] = nudgeByte(array[idxA], delta1);
            const idxB = findActiveBin(array, (idxA + stride) % array.length, isNonZero);
            if (idxB >= 0 && idxB !== idxA) {
              array[idxB] = nudgeByte(array[idxB], delta2);
            }
          }
        }
        return res;
      }, 'getByteFrequencyData');
    }

    if (typeof AnalyserNode.prototype.getFloatTimeDomainData === 'function') {
      const origGetFloatTime = AnalyserNode.prototype.getFloatTimeDomainData;
      AnalyserNode.prototype.getFloatTimeDomainData = markNative(function getFloatTimeDomainData(array) {
        const res = origGetFloatTime.apply(this, arguments);
        if (array && typeof array.length === 'number' && array.length >= 4) {
          const isActiveSample = (v) => Number.isFinite(v) && v !== 0;
          const idxA = findActiveBin(array, seed % array.length, isActiveSample);
          if (idxA >= 0) {
            array[idxA] = array[idxA] + audioOffset;
            const idxB = findActiveBin(array, (idxA + stride) % array.length, isActiveSample);
            if (idxB >= 0 && idxB !== idxA) {
              array[idxB] = array[idxB] - audioOffset * 0.5;
            }
          }
        }
        return res;
      }, 'getFloatTimeDomainData');
    }
  }

  // 10. SpeechSynthesis voice list OS-coherence guard (hides macOS Siri/Tingting voices on Windows profiles and vice versa).
  if (
    typeof SpeechSynthesis !== 'undefined' &&
    SpeechSynthesis.prototype &&
    typeof SpeechSynthesis.prototype.getVoices === 'function'
  ) {
    const origGetVoices = SpeechSynthesis.prototype.getVoices;
    SpeechSynthesis.prototype.getVoices = markNative(function getVoices() {
      const voices = origGetVoices.apply(this, arguments);
      if (!Array.isArray(voices) || voices.length === 0) return voices;
      if (cfg.os === 'windows') {
        return voices.filter((voice) => {
          if (!voice) return false;
          const uri = typeof voice.voiceURI === 'string' ? voice.voiceURI.toLowerCase() : '';
          if (uri.startsWith('com.apple.')) return false;
          const name = typeof voice.name === 'string' ? voice.name : '';
          return name.startsWith('Microsoft ') || name.startsWith('Google ');
        });
      }
      if (cfg.os === 'macos') {
        return voices.filter((voice) => {
          if (!voice) return false;
          const name = typeof voice.name === 'string' ? voice.name : '';
          return !name.startsWith('Microsoft ');
        });
      }
      return voices;
    }, 'getVoices');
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
const WORKER_TARGET_TYPES = new Set(['worker', 'shared_worker', 'service_worker'])
const WORKER_OR_FRAME_TARGET_TYPES = new Set([
  'worker',
  'shared_worker',
  'service_worker',
  'iframe'
])

interface AutoAttachState {
  profile: FingerprintProfile
  source: string
  workerSource: string
  scriptIdentifier?: string
  timeoutMs: number
  listener: CdpMessageListener
  detachListener: CdpDetachListener
}

const autoAttachRegistry = new WeakMap<CdpDebuggerLike, AutoAttachState>()
const scriptIdentifierRegistry = new WeakMap<CdpDebuggerLike, string>()

function cleanupDebuggerRegistry(dbg: CdpDebuggerLike): void {
  const existing = autoAttachRegistry.get(dbg)
  if (existing) {
    try {
      dbg.off?.('message', existing.listener)
    } catch {
      // Ignore listener removal errors during teardown.
    }
    try {
      dbg.off?.('detach', existing.detachListener)
    } catch {
      // Ignore listener removal errors during teardown.
    }
    autoAttachRegistry.delete(dbg)
  }
  scriptIdentifierRegistry.delete(dbg)
}

function buildUserAgentOverrideParams(profile: FingerprintProfile): Record<string, unknown> {
  return {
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
  }
}

function buildDeviceMetricsOverrideParams(profile: FingerprintProfile): Record<string, unknown> {
  const screen = resolveEffectiveScreenMetrics(profile)
  return {
    // width=0, height=0 disables viewport override so the WebContentsView keeps resizing naturally
    // while Chromium's CSS media queries (device-width/device-height/resolution) and DPR match the profile.
    width: 0,
    height: 0,
    deviceScaleFactor: screen.devicePixelRatio,
    mobile: false,
    screenWidth: screen.width,
    screenHeight: screen.height,
    positionX: screen.availLeft,
    positionY: screen.availTop
  }
}

async function sendCdpCommandWithTimeout(
  dbg: CdpDebuggerLike,
  method: string,
  commandParams?: Record<string, unknown>,
  timeoutMs = DEFAULT_CDP_COMMAND_TIMEOUT_MS,
  sessionId?: string
): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const callPromise =
      sessionId !== undefined
        ? dbg.sendCommand(method, commandParams ?? {}, sessionId)
        : commandParams !== undefined
          ? dbg.sendCommand(method, commandParams)
          : dbg.sendCommand(method)
    return await Promise.race([
      callPromise,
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

async function handleAttachedChildTarget(
  dbg: CdpDebuggerLike,
  childSessionId: string,
  profile: FingerprintProfile,
  initScriptSource: string,
  workerPreludeSource: string,
  targetType: string,
  waitingForDebugger: boolean,
  timeoutMs: number
): Promise<void> {
  const childTimeoutMs = Math.min(timeoutMs, 2_000)
  try {
    if (WORKER_OR_FRAME_TARGET_TYPES.has(targetType)) {
      const uaOverrideParams = buildUserAgentOverrideParams(profile)
      const tasks: Promise<unknown>[] = [
        sendCdpCommandWithTimeout(
          dbg,
          'Emulation.setTimezoneOverride',
          { timezoneId: profile.timezone },
          childTimeoutMs,
          childSessionId
        ),
        sendCdpCommandWithTimeout(
          dbg,
          'Emulation.setLocaleOverride',
          { locale: profile.locale },
          childTimeoutMs,
          childSessionId
        ),
        sendCdpCommandWithTimeout(
          dbg,
          'Network.setUserAgentOverride',
          uaOverrideParams,
          childTimeoutMs,
          childSessionId
        ),
        sendCdpCommandWithTimeout(
          dbg,
          'Emulation.setUserAgentOverride',
          uaOverrideParams,
          childTimeoutMs,
          childSessionId
        )
      ]
      if (WORKER_TARGET_TYPES.has(targetType)) {
        // Inject worker hardware/platform/WebGL/WebGPU/OffscreenCanvas overrides natively via CDP BEFORE
        // the worker script executes, without calling Runtime.enable or hijacking window.Worker.
        tasks.push(
          sendCdpCommandWithTimeout(
            dbg,
            'Runtime.evaluate',
            { expression: workerPreludeSource, silent: true },
            childTimeoutMs,
            childSessionId
          )
        )
      }
      if (targetType === 'iframe') {
        tasks.push(
          sendCdpCommandWithTimeout(
            dbg,
            'Page.addScriptToEvaluateOnNewDocument',
            { source: initScriptSource },
            childTimeoutMs,
            childSessionId
          ),
          sendCdpCommandWithTimeout(
            dbg,
            'Target.setAutoAttach',
            {
              autoAttach: true,
              waitForDebuggerOnStart: true,
              flatten: true
            },
            childTimeoutMs,
            childSessionId
          )
        )
      }
      await Promise.allSettled(tasks)
    }
  } finally {
    // Always resume paused child targets; NEVER call Runtime.enable (preserves anti-CDP stealth).
    if (waitingForDebugger) {
      await sendCdpCommandWithTimeout(
        dbg,
        'Runtime.runIfWaitingForDebugger',
        {},
        childTimeoutMs,
        childSessionId
      ).catch(() => undefined)
    }
  }
}

/**
 * Attach CDP debugger (if needed) and apply the account's frozen `FingerprintProfile`.
 *
 * Commands executed (pipelined in a single FIFO CDP batch to minimize popup attach latency):
 * - `Page.enable`
 * - `Emulation.setTimezoneOverride`
 * - `Emulation.setLocaleOverride`
 * - `Emulation.setDeviceMetricsOverride` (`width: 0, height: 0` so CSS media queries & DPR match while viewport resizes naturally)
 * - `Network.setUserAgentOverride` (with full `userAgentMetadata` Client Hints)
 * - `Page.addScriptToEvaluateOnNewDocument` (deterministic micro-perturbation script)
 * - `Target.setAutoAttach` (propagates UA/Client Hints/timezone/locale and worker prelude
 *   to Web Workers, ServiceWorkers & OOPIFs without calling `Runtime.enable`)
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
      cleanupDebuggerRegistry(dbg)
      dbg.attach('1.3')
    }

    const source = buildFingerprintInitScript(profile)
    const workerSource = buildWorkerFingerprintPrelude(profile)
    const prevScriptId = scriptIdentifierRegistry.get(dbg)

    let autoAttachState: AutoAttachState | undefined
    if (typeof dbg.on === 'function') {
      const existing = autoAttachRegistry.get(dbg)
      if (existing) {
        existing.profile = profile
        existing.source = source
        existing.workerSource = workerSource
        existing.timeoutMs = timeoutMs
        autoAttachState = existing
      } else {
        const state: AutoAttachState = {
          profile,
          source,
          workerSource,
          timeoutMs,
          listener: (_event, method, params) => {
            if (method !== 'Target.attachedToTarget') return
            const childSessionId = typeof params?.sessionId === 'string' ? params.sessionId : ''
            if (!childSessionId) return
            const targetInfo = (params?.targetInfo ?? {}) as { type?: string }
            const targetType = typeof targetInfo.type === 'string' ? targetInfo.type : ''
            const waitingForDebugger = Boolean(params?.waitingForDebugger)
            void handleAttachedChildTarget(
              dbg,
              childSessionId,
              state.profile,
              state.source,
              state.workerSource,
              targetType,
              waitingForDebugger,
              state.timeoutMs
            )
          },
          detachListener: () => {
            cleanupDebuggerRegistry(dbg)
          }
        }
        autoAttachRegistry.set(dbg, state)
        dbg.on('message', state.listener)
        dbg.on('detach', state.detachListener)
        autoAttachState = state
      }
    }

    // Pipeline all CDP commands in strict FIFO order within a single IPC turn so newly created
    // OAuth popups receive timezone, locale, screen/DPR, UA, and init script before navigation completes.
    const pageEnableTask = sendCdpCommandWithTimeout(
      dbg,
      'Page.enable',
      undefined,
      timeoutMs
    ).catch(() => undefined)
    const tzTask = sendCdpCommandWithTimeout(
      dbg,
      'Emulation.setTimezoneOverride',
      { timezoneId: profile.timezone },
      timeoutMs
    )
    const localeTask = sendCdpCommandWithTimeout(
      dbg,
      'Emulation.setLocaleOverride',
      { locale: profile.locale },
      timeoutMs
    ).catch(() => {
      // Older Chromium builds may ignore duplicate locale overrides on the same target.
    })
    const metricsTask = sendCdpCommandWithTimeout(
      dbg,
      'Emulation.setDeviceMetricsOverride',
      buildDeviceMetricsOverrideParams(profile),
      timeoutMs
    ).catch(() => undefined)
    const uaTask = sendCdpCommandWithTimeout(
      dbg,
      'Network.setUserAgentOverride',
      buildUserAgentOverrideParams(profile),
      timeoutMs
    )
    const removePrevTask = prevScriptId
      ? (() => {
          scriptIdentifierRegistry.delete(dbg)
          return sendCdpCommandWithTimeout(
            dbg,
            'Page.removeScriptToEvaluateOnNewDocument',
            { identifier: prevScriptId },
            timeoutMs
          ).catch(() => undefined)
        })()
      : Promise.resolve()
    const addScriptTask = sendCdpCommandWithTimeout(
      dbg,
      'Page.addScriptToEvaluateOnNewDocument',
      { source },
      timeoutMs
    )
    const autoAttachTask =
      typeof dbg.on === 'function'
        ? sendCdpCommandWithTimeout(
            dbg,
            'Target.setAutoAttach',
            {
              autoAttach: true,
              waitForDebuggerOnStart: true,
              flatten: true
            },
            timeoutMs
          ).catch(() => undefined)
        : Promise.resolve()

    const [, , , , , , addResRaw] = await Promise.all([
      pageEnableTask,
      tzTask,
      localeTask,
      metricsTask,
      uaTask,
      removePrevTask,
      addScriptTask,
      autoAttachTask
    ])

    const addRes = addResRaw as { identifier?: string } | undefined
    if (addRes?.identifier) {
      scriptIdentifierRegistry.set(dbg, addRes.identifier)
      if (autoAttachState) {
        autoAttachState.scriptIdentifier = addRes.identifier
      }
    }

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
    cleanupDebuggerRegistry(host.debugger)
    if (!host.isDestroyed?.() && host.debugger.isAttached()) {
      host.debugger.detach()
    }
  } catch {
    // Ignore detach errors during teardown.
  }
}
