/**
 * Self-contained Worker / ServiceWorker / SharedWorker fingerprint prelude template.
 *
 * Responsibility: build deterministic worker-context hardware, WebGL, OffscreenCanvas, and WebGPU overrides
 * Features: device fingerprint isolation (Worker / SharedWorker / ServiceWorker parity)
 * Depends on: none
 */

export interface WorkerFingerprintConfig {
  seed: number
  platform: string
  hardwareConcurrency: number
  deviceMemory: number
  locale: string
  languages: string[]
  webgl: { vendor: string; renderer: string }
  webgpu: { vendor: string; architecture: string; device: string; description: string }
}

const WORKER_PRELUDE_BODY = `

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

export function buildWorkerPreludeScript(workerConfig: WorkerFingerprintConfig): string {
  return `(() => {
  const cfg = ${JSON.stringify(workerConfig)};${WORKER_PRELUDE_BODY}`
}
