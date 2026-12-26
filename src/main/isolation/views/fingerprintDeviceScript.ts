/**
 * Document-level fingerprint init script section 3: MediaDevices, WebGPU, AnalyserNode, and SpeechSynthesis.
 *
 * Responsibility: provide verbatim JS init fragment for MediaDevices, WebGPU, AnalyserNode, and SpeechSynthesis overrides
 * Features: device fingerprint isolation
 * Depends on: none
 */

export const FINGERPRINT_DEVICE_GPU_SPEECH_SCRIPT = `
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
