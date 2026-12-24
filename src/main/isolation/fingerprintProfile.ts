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
 * Strictly avoids noisy JS Proxy traps and NEVER touches `__museIsleTeamBridge`.
 */
export function buildFingerprintInitScript(profile: FingerprintProfile): string {
  const config = {
    seed: profile.noiseSeed >>> 0,
    hardwareConcurrency: profile.hardwareConcurrency,
    deviceMemory: profile.deviceMemory,
    locale: profile.locale,
    languages: buildLanguagesList(profile.locale, profile.acceptLanguage),
    screen: {
      width: profile.screen.width,
      height: profile.screen.height,
      colorDepth: profile.screen.colorDepth,
      devicePixelRatio: profile.screen.devicePixelRatio
    }
  }

  return `(() => {
  const GUARD = Symbol.for('museisle.cdp.fp.v1');
  if (globalThis[GUARD]) return;
  Object.defineProperty(globalThis, GUARD, { value: true, configurable: false, enumerable: false });

  const cfg = ${JSON.stringify(config)};

  const defineGetter = (target, prop, value) => {
    if (!target) return;
    try {
      Object.defineProperty(target, prop, {
        get: () => value,
        configurable: true
      });
    } catch {
      // Ignore non-configurable properties in restricted realms.
    }
  };

  if (typeof Navigator !== 'undefined' && Navigator.prototype) {
    defineGetter(Navigator.prototype, 'hardwareConcurrency', cfg.hardwareConcurrency);
    defineGetter(Navigator.prototype, 'deviceMemory', cfg.deviceMemory);
    defineGetter(Navigator.prototype, 'language', cfg.locale);
    defineGetter(Navigator.prototype, 'languages', Object.freeze(cfg.languages.slice()));
  }

  // Subtle deterministic 1-bit canvas perturbation seeded strictly by profile.noiseSeed.
  // Operates only on readback outputs (getImageData / toDataURL) to avoid visual artifacts.
  const seed = cfg.seed >>> 0;
  const deltaR = ((seed & 1) === 0 ? 1 : -1);
  const deltaB = (((seed >> 1) & 1) === 0 ? 1 : -1);
  const stride = 97 + (seed % 53);

  const perturbImageData = (imageData) => {
    if (!imageData || !imageData.data || imageData.data.length < 4) return imageData;
    const data = imageData.data;
    const pixelCount = Math.floor(data.length / 4);
    if (pixelCount <= 0) return imageData;
    const idx = ((seed % pixelCount) * 4);
    if (data[idx + 3] > 0) {
      data[idx] = Math.max(0, Math.min(255, data[idx] + deltaR));
      const idx2 = (((seed + stride) % pixelCount) * 4);
      if (data[idx2 + 3] > 0) {
        data[idx2 + 2] = Math.max(0, Math.min(255, data[idx2 + 2] + deltaB));
      }
    }
    return imageData;
  };

  if (typeof CanvasRenderingContext2D !== 'undefined' && CanvasRenderingContext2D.prototype) {
    const origGetImageData = CanvasRenderingContext2D.prototype.getImageData;
    if (typeof origGetImageData === 'function') {
      CanvasRenderingContext2D.prototype.getImageData = function (...args) {
        const result = origGetImageData.apply(this, args);
        return perturbImageData(result);
      };
    }
  }

  if (typeof HTMLCanvasElement !== 'undefined' && HTMLCanvasElement.prototype) {
    const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
    if (typeof origToDataURL === 'function') {
      HTMLCanvasElement.prototype.toDataURL = function (...args) {
        try {
          if (this.width > 0 && this.height > 0 && this.width <= 1024 && this.height <= 1024) {
            const copy = document.createElement('canvas');
            copy.width = this.width;
            copy.height = this.height;
            const ctx = copy.getContext('2d');
            if (ctx) {
              ctx.drawImage(this, 0, 0);
              const img = CanvasRenderingContext2D.prototype.getImageData.call(ctx, 0, 0, 1, 1);
              ctx.putImageData(img, 0, 0);
              return origToDataURL.apply(copy, args);
            }
          }
        } catch {
          // Fall back to native toDataURL for tainted or WebGL canvases.
        }
        return origToDataURL.apply(this, args);
      };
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
