/**
 * Document-level fingerprint init script section 1: toString masking, navigator, screen, window metrics, WebGL.
 *
 * Responsibility: provide verbatim JS init fragment for navigator, screen geometry, and WebGL alignment
 * Features: device fingerprint isolation
 * Depends on: none
 */

export const FINGERPRINT_NAVIGATOR_SCREEN_SCRIPT = `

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
`
