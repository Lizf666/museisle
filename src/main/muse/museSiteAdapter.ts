/**
 * Centralized, self-checking DOM adapter for `https://muse.ai`.
 *
 * CRITICAL AIRGAP INVARIANT:
 * This script is injected ONLY into `visibility === 'team'` WebContentsViews
 * after `did-finish-load` and expects `window.__museIsleTeamBridge` from
 * `museTeamPreload.ts`. It is NEVER injected into `standalone` accounts.
 *
 * Responsibility: parse adapter payloads and assemble the self-contained Muse team page script
 * Features: Muse session state, prompt submission, reply polling, passive manual observer
 * Depends on: types, museSiteAdapterScript
 */

import type { AccountLiveState, ManualObserverMode } from '@shared/types'
import {
  MUSE_ADAPTER_ACTIONS_JS,
  MUSE_ADAPTER_OBSERVER_AND_BRIDGE_JS,
  MUSE_ADAPTER_SELECTORS_AND_DOM_JS
} from './museSiteAdapterScript'

export interface MuseSessionState {
  loggedIn: boolean
  conversationTitle: string
  liveState: Extract<AccountLiveState, 'idle' | 'streaming' | 'waiting_approval' | 'error'>
  url: string
  adapterHealthy: boolean
  adapterWarning?: string
}

export interface MuseReplyResult {
  ok: boolean
  replyText: string
  liveState: Extract<AccountLiveState, 'idle' | 'streaming' | 'waiting_approval' | 'error'>
  sessionTitle?: string
  timedOut?: boolean
  error?: string
}

export interface MuseAdapterInitOptions {
  manualObserverMode: ManualObserverMode
  observerDebounceMs: number
}

const DEFAULT_OBSERVER_DEBOUNCE_MS = 15_000
const MIN_OBSERVER_DEBOUNCE_MS = 1000

export function parseMuseSessionState(raw: unknown): MuseSessionState {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const rawLive = obj.liveState
  const liveState: MuseSessionState['liveState'] =
    rawLive === 'streaming' || rawLive === 'waiting_approval' || rawLive === 'error'
      ? rawLive
      : 'idle'
  return {
    loggedIn: Boolean(obj.loggedIn),
    conversationTitle: typeof obj.conversationTitle === 'string' ? obj.conversationTitle : '',
    liveState,
    url: typeof obj.url === 'string' ? obj.url : '',
    adapterHealthy: obj.adapterHealthy !== false,
    adapterWarning: typeof obj.adapterWarning === 'string' ? obj.adapterWarning : undefined
  }
}

export function parseMuseReplyResult(raw: unknown): MuseReplyResult {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const rawLive = obj.liveState
  const liveState: MuseReplyResult['liveState'] =
    rawLive === 'streaming' || rawLive === 'waiting_approval' || rawLive === 'error'
      ? rawLive
      : 'idle'
  return {
    ok: Boolean(obj.ok),
    replyText: typeof obj.replyText === 'string' ? obj.replyText : '',
    liveState,
    sessionTitle: typeof obj.sessionTitle === 'string' ? obj.sessionTitle : undefined,
    timedOut: Boolean(obj.timedOut),
    error: typeof obj.error === 'string' ? obj.error : undefined
  }
}

/**
 * Build the self-contained page script injected into `team` Muse views after `did-finish-load`.
 * Gracefully degrades (reports `adapterHealthy: false`) if upstream DOM selectors change,
 * without ever breaking manual browsing.
 */
export function buildMuseSiteAdapterScript(options: MuseAdapterInitOptions): string {
  const initCfg = {
    mode: options.manualObserverMode,
    debounceMs: Math.max(
      MIN_OBSERVER_DEBOUNCE_MS,
      Math.round(options.observerDebounceMs || DEFAULT_OBSERVER_DEBOUNCE_MS)
    )
  }

  return `(() => {
  const bridge = window.__museIsleTeamBridge;
  if (!bridge) return { installed: false, reason: 'missing_team_bridge' };

  const KEY = '__museIsleSiteAdapterV1';
  const cfg = ${JSON.stringify(initCfg)};
  if (window[KEY] && typeof window[KEY].configureObserver === 'function') {
    window[KEY].configureObserver(cfg.mode, cfg.debounceMs);
    if (typeof window[KEY].syncNow === 'function') {
      window[KEY].syncNow();
    }
    return { installed: true, reused: true };
  }

${MUSE_ADAPTER_SELECTORS_AND_DOM_JS}

${MUSE_ADAPTER_ACTIONS_JS}

${MUSE_ADAPTER_OBSERVER_AND_BRIDGE_JS}
})();`
}
