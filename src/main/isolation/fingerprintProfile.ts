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
  off?(event: 'message', listener: CdpMessageListener): unknown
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
  platform: string
  hardwareConcurrency: number
  deviceMemory: number
  locale: string
  languages: string[]
  webgl: { vendor: string; renderer: string }
  webgpu: { vendor: string; architecture: string; device: string; description: string }
}): string {
  return `(() => {
  const GUARD = Symbol.for('museisle.cdp.worker.fp.v1');
  if (globalThis[GUARD]) return;
  Object.defineProperty(globalThis, GUARD, { value: true, configurable: false, enumerable: false });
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
 * - `AudioBuffer` (`getChannelData`, `copyFromChannel`) and `AnalyserNode` deterministic sub-audible
 *   perturbation (preserving exact silence)
 * - Battery API fixed desktop AC profile (`charging: true, level: 1`)
 * - `MediaDevices.enumerateDevices()` virtualized 3-device desktop baseline (hiding host OBS/BlackHole/etc.)
 * - WebGPU (`GPUAdapterInfo` / `GPU.requestAdapter`) alignment with OS/WebGL GPU
 * - Safe `blob:` Worker prelude syncing hardware/locale/OffscreenCanvas WebGL/WebGPU
 * - Clean `[native code]` masking for `Function.prototype.toString` without JS Proxy traps
 *
 * Strictly avoids noisy JS Proxy traps and NEVER touches `__museIsleTeamBridge`.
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
  const workerPrelude = buildWorkerPreludeScript({
    platform: mapPlatformToNavigatorPlatform(profile.userAgentMetadata.platform),
    hardwareConcurrency: config.hardwareConcurrency,
    deviceMemory: config.deviceMemory,
    locale: config.locale,
    languages: config.languages,
    webgl: config.webgl,
    webgpu: config.webgpu
  })

  return `(() => {
  const GUARD = Symbol.for('museisle.cdp.fp.v3');
  if (globalThis[GUARD]) return;
  Object.defineProperty(globalThis, GUARD, { value: true, configurable: false, enumerable: false });

  const cfg = ${JSON.stringify(config)};
  const workerPrelude = ${JSON.stringify(workerPrelude)};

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
  const audioStep = (((seed >>> 6) % 17) - 8) || 3;
  const audioOffset = audioStep * 1e-7;
  const freqDbOffset = audioStep * 1e-4;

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
    const makeHexId = (tag) => {
      let out = '';
      let h = (seed ^ 0x9e3779b9) >>> 0;
      for (let i = 0; i < tag.length; i += 1) {
        h = Math.imul(h ^ tag.charCodeAt(i), 0x01000193) >>> 0;
      }
      for (let i = 0; i < 8; i += 1) {
        h = Math.imul(h ^ (0x85ebca6b + i * 0x27d4eb2d), 0x01000193) >>> 0;
        out += h.toString(16).padStart(8, '0');
      }
      return out;
    };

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

    const audioGroupId = makeHexId('audio-group');
    const videoGroupId = makeHexId('video-group');
    const isMac = cfg.os === 'macos';
    const prePermSpecs = [
      { deviceId: '', kind: 'audioinput', label: '', groupId: '' },
      { deviceId: '', kind: 'videoinput', label: '', groupId: '' },
      { deviceId: '', kind: 'audiooutput', label: '', groupId: '' }
    ];
    const postPermSpecs = [
      {
        deviceId: makeHexId('audio-in'),
        kind: 'audioinput',
        label: isMac ? 'MacBook Microphone (Built-in)' : 'Microphone Array (Realtek(R) Audio)',
        groupId: audioGroupId
      },
      {
        deviceId: makeHexId('video-in'),
        kind: 'videoinput',
        label: isMac ? 'FaceTime HD Camera' : 'Integrated Webcam',
        groupId: videoGroupId
      },
      {
        deviceId: makeHexId('audio-out'),
        kind: 'audiooutput',
        label: isMac ? 'MacBook Speakers (Built-in)' : 'Speakers (Realtek(R) Audio)',
        groupId: audioGroupId
      }
    ];

    const origEnumerateDevices = MediaDevices.prototype.enumerateDevices;
    MediaDevices.prototype.enumerateDevices = markNative(function enumerateDevices() {
      const promise = origEnumerateDevices.apply(this, arguments);
      if (promise && typeof promise.then === 'function') {
        return promise.then((realList) => {
          const hasPermission =
            Array.isArray(realList) &&
            realList.some((d) => Boolean(d && (d.label || d.deviceId)));
          const specs = hasPermission ? postPermSpecs : prePermSpecs;
          return specs.map(makeVirtualDevice);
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

  // 10. Safe blob: Worker prelude (syncs hardwareConcurrency, deviceMemory, language(s),
  // OffscreenCanvas WebGL, and WebGPU into blob: Workers without breaking HTTP/relative Workers).
  if (
    typeof Worker === 'function' &&
    typeof URL === 'function' &&
    typeof URL.createObjectURL === 'function' &&
    typeof Blob === 'function'
  ) {
    const blobRegistry = new Map();
    const MAX_TRACKED_BLOBS = 64;
    const MAX_TRACKED_BLOB_BYTES = 4 * 1024 * 1024;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const origWorker = Worker;

    const isCandidateWorkerBlob = (obj) => {
      if (!obj || typeof obj !== 'object') return false;
      const isBlob =
        obj instanceof Blob || Object.prototype.toString.call(obj) === '[object Blob]';
      if (!isBlob) return false;
      if (typeof obj.size === 'number' && obj.size > MAX_TRACKED_BLOB_BYTES) return false;
      const mime = typeof obj.type === 'string' ? obj.type.toLowerCase().trim() : '';
      if (!mime) return true;
      return (
        mime.includes('javascript') ||
        mime.includes('ecmascript') ||
        mime.startsWith('text/plain')
      );
    };

    URL.createObjectURL = markNative(function createObjectURL(obj) {
      const url = origCreateObjectURL.apply(this, arguments);
      if (typeof url === 'string' && isCandidateWorkerBlob(obj)) {
        if (blobRegistry.size >= MAX_TRACKED_BLOBS) {
          const oldestKey = blobRegistry.keys().next().value;
          if (oldestKey !== undefined) blobRegistry.delete(oldestKey);
        }
        blobRegistry.set(url, obj);
      }
      return url;
    }, 'createObjectURL');

    if (typeof origRevokeObjectURL === 'function') {
      URL.revokeObjectURL = markNative(function revokeObjectURL(url) {
        if (typeof url === 'string') blobRegistry.delete(url);
        return origRevokeObjectURL.apply(this, arguments);
      }, 'revokeObjectURL');
    }

    const WrappedWorker = markNative(function Worker(scriptURL) {
      if (!new.target) {
        return origWorker.apply(this, arguments);
      }
      let resolvedUrl = scriptURL;
      let tempWrappedUrl = null;
      try {
        const urlStr = typeof scriptURL === 'string' ? scriptURL : String(scriptURL);
        if (urlStr.startsWith('blob:')) {
          const origBlob = blobRegistry.get(urlStr);
          if (origBlob) {
            const wrappedBlob = new Blob([workerPrelude, '\\n', origBlob], {
              type: origBlob.type || 'application/javascript'
            });
            tempWrappedUrl = origCreateObjectURL.call(URL, wrappedBlob);
            resolvedUrl = tempWrappedUrl;
          }
        }
      } catch {
        // Fall back cleanly to original scriptURL.
      }

      const worker =
        arguments.length > 1
          ? new origWorker(resolvedUrl, arguments[1])
          : new origWorker(resolvedUrl);

      if (tempWrappedUrl && typeof origRevokeObjectURL === 'function' && typeof setTimeout === 'function') {
        const urlToClean = tempWrappedUrl;
        setTimeout(() => {
          try {
            origRevokeObjectURL.call(URL, urlToClean);
          } catch {}
        }, 30000);
      }
      return worker;
    }, 'Worker');

    WrappedWorker.prototype = origWorker.prototype;
    try {
      const origWorkerProto = Object.getPrototypeOf(origWorker);
      if (
        origWorkerProto &&
        typeof origWorkerProto === 'function' &&
        origWorkerProto !== Function.prototype &&
        origWorkerProto.name
      ) {
        Object.setPrototypeOf(WrappedWorker, origWorkerProto);
      }
    } catch {}

    try {
      Object.defineProperty(globalThis, 'Worker', {
        value: WrappedWorker,
        writable: true,
        configurable: true,
        enumerable: false
      });
    } catch {
      // Ignore restricted realm.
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
const WORKER_OR_FRAME_TARGET_TYPES = new Set([
  'worker',
  'shared_worker',
  'service_worker',
  'iframe'
])

interface AutoAttachState {
  profile: FingerprintProfile
  source: string
  scriptIdentifier?: string
  timeoutMs: number
  listener: CdpMessageListener
}

const autoAttachRegistry = new WeakMap<CdpDebuggerLike, AutoAttachState>()
const scriptIdentifierRegistry = new WeakMap<CdpDebuggerLike, string>()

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
 * Commands executed:
 * - `Page.enable`
 * - `Emulation.setTimezoneOverride`
 * - `Emulation.setLocaleOverride`
 * - `Network.setUserAgentOverride` (with full `userAgentMetadata` Client Hints)
 * - `Page.addScriptToEvaluateOnNewDocument` (deterministic micro-perturbation script)
 * - `Target.setAutoAttach` (propagates UA/Client Hints/timezone/locale to Web Workers & OOPIFs
 *   without calling `Runtime.enable`)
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
      buildUserAgentOverrideParams(profile),
      timeoutMs
    )

    const prevScriptId = scriptIdentifierRegistry.get(dbg)
    if (prevScriptId) {
      await sendCdpCommandWithTimeout(
        dbg,
        'Page.removeScriptToEvaluateOnNewDocument',
        { identifier: prevScriptId },
        timeoutMs
      ).catch(() => undefined)
      scriptIdentifierRegistry.delete(dbg)
    }

    const source = buildFingerprintInitScript(profile)
    const addRes = (await sendCdpCommandWithTimeout(
      dbg,
      'Page.addScriptToEvaluateOnNewDocument',
      { source },
      timeoutMs
    )) as { identifier?: string } | undefined
    if (addRes?.identifier) {
      scriptIdentifierRegistry.set(dbg, addRes.identifier)
    }

    if (typeof dbg.on === 'function') {
      const existing = autoAttachRegistry.get(dbg)
      if (existing) {
        existing.profile = profile
        existing.source = source
        existing.scriptIdentifier = addRes?.identifier
        existing.timeoutMs = timeoutMs
      } else {
        const state: AutoAttachState = {
          profile,
          source,
          scriptIdentifier: addRes?.identifier,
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
              targetType,
              waitingForDebugger,
              state.timeoutMs
            )
          }
        }
        autoAttachRegistry.set(dbg, state)
        dbg.on('message', state.listener)
      }

      await sendCdpCommandWithTimeout(
        dbg,
        'Target.setAutoAttach',
        {
          autoAttach: true,
          waitForDebuggerOnStart: true,
          flatten: true
        },
        timeoutMs
      ).catch(() => undefined)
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
    const existing = autoAttachRegistry.get(host.debugger)
    if (existing) {
      try {
        host.debugger.off?.('message', existing.listener)
      } catch {
        // Ignore listener removal errors during teardown.
      }
      autoAttachRegistry.delete(host.debugger)
    }
    scriptIdentifierRegistry.delete(host.debugger)
    if (!host.isDestroyed?.() && host.debugger.isAttached()) {
      host.debugger.detach()
    }
  } catch {
    // Ignore detach errors during teardown.
  }
}
