/**
 * Document-level fingerprint init script section 2: Canvas, OffscreenCanvas, AudioBuffer, and Battery API.
 *
 * Responsibility: provide verbatim JS init fragment for idempotent Canvas/OffscreenCanvas/Audio/Battery overrides
 * Features: device fingerprint isolation
 * Depends on: none
 */

export const FINGERPRINT_CANVAS_AUDIO_SCRIPT = `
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
`
