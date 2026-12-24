/**
 * Centralized, self-checking DOM adapter for `https://muse.ai`.
 *
 * CRITICAL AIRGAP INVARIANT:
 * This script is injected ONLY into `visibility === 'team'` WebContentsViews
 * after `did-finish-load` and expects `window.__museIsleTeamBridge` from
 * `museTeamPreload.ts`. It is NEVER injected into `standalone` accounts.
 *
 * Implements the 4 minimal atomic capabilities:
 * 1. `getSessionState()` -> `{ loggedIn, conversationTitle, liveState, url }`
 * 2. `sendPrompt(text)` -> resilient multi-selector composer input + submit
 * 3. `waitForReplyComplete(timeoutMs)` -> polls `streaming -> idle | waiting_approval`
 * 4. Passive low-frequency manual observer (`off` | `title_only` | `summary`, default `off`, 15s debounce)
 */

import type { AccountLiveState, ManualObserverMode } from '@shared/types'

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
    debounceMs: Math.max(1000, Math.round(options.observerDebounceMs || 15000))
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

  const STATE_SYNC_DEBOUNCE_MS = 350;
  const HYDRATION_GRACE_MS = 4000;
  const COMPOSER_SELECTORS = [
    'textarea[data-testid*="prompt"]',
    'textarea[data-testid*="composer"]',
    'textarea[placeholder]',
    '[role="textbox"][contenteditable="true"]',
    '[role="textbox"][contenteditable="plaintext-only"]',
    'div[contenteditable="true"]',
    'div[contenteditable="plaintext-only"]',
    'textarea'
  ];
  const SUBMIT_SELECTORS = [
    'button[type="submit"]',
    'button[data-testid*="send"]',
    'button[aria-label*="Send" i]',
    'button[aria-label*="发送"]'
  ];
  const STOP_SELECTORS = [
    'button[aria-label*="Stop" i]',
    'button[aria-label*="停止"]',
    'button[data-testid*="stop"]',
    '[data-streaming="true"]'
  ];
  const APPROVAL_TESTID_SELECTORS = [
    'button[data-testid*="approve" i]',
    'button[data-testid*="allow-tool" i]',
    'button[data-testid*="tool-approve" i]',
    'button[data-testid*="permission-approve" i]'
  ];
  const APPROVAL_LABEL_SELECTORS = [
    'button[aria-label*="Approve" i]',
    'button[aria-label*="Allow" i]',
    'button[aria-label*="批准"]',
    'button[aria-label*="允许"]'
  ];
  const APPROVAL_EXACT_LABEL_RE = /^(approve|approve once|approve all|allow|allow once|allow always|allow this time|批准|批准本次|允许|允许本次|始终允许)$/i;
  const CHROME_OR_CONSENT_SELECTOR = 'nav, aside, header, footer, [role="navigation"], [id*="cookie" i], [class*="cookie" i], [class*="consent" i], [data-testid*="cookie" i], [data-testid*="consent" i]';
  const NON_CHAT_PATH_RE = /^\\/(settings|integrations|connectors|connections|apps|plugins|skills|tools|marketplace|billing|pricing|account|profile|preferences|team|members|oauth|auth|login|signin|signup|register|onboarding|welcome|help|docs|support|privacy|terms)(\\/|$)/i;
  const ASSISTANT_MSG_SELECTORS = [
    '[data-message-author-role="assistant"]',
    '[data-role="assistant"]',
    'article[data-testid*="assistant"]',
    '.assistant-message',
    '[class*="assistant"][class*="message"]'
  ];

  const isVisible = (el) => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const isDisabled = (el) => {
    if (!el) return true;
    if (el.disabled || el.readOnly) return true;
    if (typeof el.getAttribute === 'function' && el.getAttribute('aria-disabled') === 'true') return true;
    return false;
  };
  const isInsideSelector = (el, selector) => {
    if (!el || typeof el.closest !== 'function') return false;
    try {
      return Boolean(el.closest(selector));
    } catch {
      return false;
    }
  };
  const isNonChatContext = () => {
    try {
      const host = (location && location.hostname ? String(location.hostname) : '').toLowerCase();
      if (host && host !== 'muse.ai' && !host.endsWith('.muse.ai')) return true;
      const pathname = location && location.pathname ? String(location.pathname) : '';
      if (NON_CHAT_PATH_RE.test(pathname)) return true;
      return false;
    } catch {
      return false;
    }
  };
  const findFirst = (selectors) => {
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (isVisible(el)) return el;
      }
    }
    return null;
  };
  const findComposer = () => {
    for (const sel of COMPOSER_SELECTORS) {
      for (const el of document.querySelectorAll(sel)) {
        if (!isVisible(el) || isDisabled(el)) continue;
        if (isInsideSelector(el, 'header, nav, aside, footer')) continue;
        return el;
      }
    }
    return null;
  };
  const findStreamingIndicator = () => {
    for (const sel of STOP_SELECTORS) {
      for (const el of document.querySelectorAll(sel)) {
        if (!isVisible(el)) continue;
        if (el.tagName === 'BUTTON' && isDisabled(el)) continue;
        if (isInsideSelector(el, CHROME_OR_CONSENT_SELECTOR)) continue;
        return el;
      }
    }
    return null;
  };
  const findApprovalAction = (composer, nonChat) => {
    if (nonChat) return null;
    for (const sel of APPROVAL_TESTID_SELECTORS) {
      for (const el of document.querySelectorAll(sel)) {
        if (!isVisible(el) || isDisabled(el)) continue;
        if (isInsideSelector(el, CHROME_OR_CONSENT_SELECTOR)) continue;
        return el;
      }
    }
    if (!composer) return null;
    for (const sel of APPROVAL_LABEL_SELECTORS) {
      for (const el of document.querySelectorAll(sel)) {
        if (!isVisible(el) || isDisabled(el)) continue;
        if (isInsideSelector(el, CHROME_OR_CONSENT_SELECTOR)) continue;
        const aria = (typeof el.getAttribute === 'function' ? el.getAttribute('aria-label') || '' : '').trim();
        const text = (el.textContent || '').trim();
        if (APPROVAL_EXACT_LABEL_RE.test(aria) || (text && APPROVAL_EXACT_LABEL_RE.test(text))) {
          return el;
        }
      }
    }
    return null;
  };
  const findAssistantNodes = () => {
    for (const sel of ASSISTANT_MSG_SELECTORS) {
      const nodes = Array.from(document.querySelectorAll(sel)).filter((n) => (n.textContent || '').trim().length > 0);
      if (nodes.length > 0) return nodes;
    }
    return [];
  };
  const latestReplyText = () => {
    const nodes = findAssistantNodes();
    if (nodes.length === 0) return '';
    return (nodes[nodes.length - 1].innerText || nodes[nodes.length - 1].textContent || '').trim();
  };
  const readTitle = () => {
    const h = document.querySelector('main h1, header h1, [data-testid*="title"]');
    return ((h && h.textContent) || document.title || '').trim().slice(0, 160);
  };

  let observerMode = cfg.mode;
  let observerDebounceMs = cfg.debounceMs;
  let observerTimer = null;
  let lastReportedDigest = '';
  let routeObservedAt = Date.now();
  let lastHref = location.href;
  let stateSyncTimer = null;
  let graceFollowupTimer = null;
  let lastStateDigest = '';
  let lastHealthDigest = '';

  const refreshRouteClock = () => {
    const href = location.href;
    if (href !== lastHref) {
      lastHref = href;
      routeObservedAt = Date.now();
    }
  };

  const getSessionState = (options) => {
    try {
      refreshRouteClock();
      const respectGrace = Boolean(options && options.respectGrace);
      const nonChat = isNonChatContext();
      const composer = findComposer();
      const loginForm = document.querySelector('input[type="password"], a[href*="login"], a[href*="signin"]');
      const loggedIn = Boolean(composer) || !loginForm;
      const streaming = !nonChat && Boolean(findStreamingIndicator());
      const waitingApproval = Boolean(findApprovalAction(composer, nonChat));
      const liveState = waitingApproval ? 'waiting_approval' : streaming ? 'streaming' : 'idle';
      const inHydrationGrace = respectGrace && !composer && (Date.now() - routeObservedAt) < HYDRATION_GRACE_MS;
      const adapterHealthy = Boolean(composer) || !loggedIn || nonChat || inHydrationGrace;
      const adapterWarning = adapterHealthy
        ? undefined
        : 'Muse composer input not detected; manual browsing remains unaffected.';
      return {
        loggedIn,
        conversationTitle: readTitle(),
        liveState,
        url: location.href,
        adapterHealthy,
        adapterWarning
      };
    } catch (err) {
      return {
        loggedIn: false,
        conversationTitle: document.title || '',
        liveState: 'error',
        url: location.href,
        adapterHealthy: false,
        adapterWarning: String(err && err.message ? err.message : err)
      };
    }
  };

  const sendPrompt = (text) => {
    const composer = findComposer();
    if (!composer) {
      return { ok: false, error: 'Composer input element not found on muse.ai' };
    }
    composer.focus();
    if (composer.tagName === 'TEXTAREA' || composer.tagName === 'INPUT') {
      const proto = composer.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(composer, text);
      else composer.value = text;
      composer.dispatchEvent(new Event('input', { bubbles: true }));
      composer.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      composer.textContent = text;
      composer.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
    }
    const submitBtn = findFirst(SUBMIT_SELECTORS);
    if (submitBtn && !submitBtn.disabled) {
      submitBtn.click();
    } else {
      composer.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true })
      );
    }
    return { ok: true };
  };

  const waitForReplyComplete = async (timeoutMs = 120000) => {
    const deadline = Date.now() + Math.max(1000, timeoutMs);
    const baseline = latestReplyText();
    let sawChange = false;
    let stableTicks = 0;
    let lastText = baseline;

    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 400));
      const state = getSessionState();
      const current = latestReplyText();
      if (current && current !== baseline) sawChange = true;
      if (state.liveState === 'waiting_approval') {
        return { ok: true, replyText: current, liveState: 'waiting_approval', sessionTitle: state.conversationTitle };
      }
      if (state.liveState === 'streaming') {
        sawChange = true;
        stableTicks = 0;
        lastText = current;
        continue;
      }
      if (sawChange) {
        if (current === lastText) stableTicks += 1;
        else { stableTicks = 0; lastText = current; }
        if (stableTicks >= 3) {
          return { ok: true, replyText: current, liveState: 'idle', sessionTitle: state.conversationTitle };
        }
      }
    }
    const finalState = getSessionState();
    return {
      ok: Boolean(latestReplyText() && latestReplyText() !== baseline),
      replyText: latestReplyText(),
      liveState: finalState.liveState,
      sessionTitle: finalState.conversationTitle,
      timedOut: true,
      error: 'Timed out waiting for Muse reply completion'
    };
  };

  const emitManualObservation = () => {
    if (observerMode === 'off') return;
    const title = readTitle();
    const summaryText = observerMode === 'summary' ? latestReplyText().slice(0, 600) : undefined;
    const digest = observerMode + '|' + title + '|' + (summaryText || '');
    if (!title && !summaryText) return;
    if (digest === lastReportedDigest) return;
    lastReportedDigest = digest;
    bridge.reportManualActivity({ sessionTitle: title, summaryText, timestamp: Date.now() });
  };

  const scheduleManualObservation = () => {
    if (observerMode === 'off') return;
    if (observerTimer) clearTimeout(observerTimer);
    observerTimer = setTimeout(emitManualObservation, observerDebounceMs);
  };

  const syncStateAndHealth = (respectGrace = true) => {
    const st = getSessionState({ respectGrace });
    const stateDigest = st.liveState + '|' + st.conversationTitle + '|' + st.url;
    if (stateDigest !== lastStateDigest) {
      lastStateDigest = stateDigest;
      bridge.reportState({ liveState: st.liveState, sessionTitle: st.conversationTitle, url: st.url });
    }
    const healthDigest = String(st.adapterHealthy) + '|' + (st.adapterWarning || '');
    if (healthDigest !== lastHealthDigest) {
      lastHealthDigest = healthDigest;
      bridge.reportAdapterHealth({ healthy: st.adapterHealthy, warning: st.adapterWarning });
    }
    if (respectGrace && !findComposer() && !isNonChatContext()) {
      const remaining = HYDRATION_GRACE_MS - (Date.now() - routeObservedAt);
      if (remaining > 0 && !graceFollowupTimer) {
        graceFollowupTimer = setTimeout(() => {
          graceFollowupTimer = null;
          syncStateAndHealth(true);
        }, remaining + 120);
      }
    }
    return st;
  };

  const scheduleStateSync = () => {
    if (stateSyncTimer) clearTimeout(stateSyncTimer);
    stateSyncTimer = setTimeout(() => {
      stateSyncTimer = null;
      syncStateAndHealth(true);
    }, STATE_SYNC_DEBOUNCE_MS);
  };

  const handleRouteChange = () => {
    refreshRouteClock();
    if (graceFollowupTimer) {
      clearTimeout(graceFollowupTimer);
      graceFollowupTimer = null;
    }
    scheduleStateSync();
  };

  if (typeof window.addEventListener === 'function') {
    window.addEventListener('popstate', handleRouteChange);
    window.addEventListener('hashchange', handleRouteChange);
  }
  if (typeof history !== 'undefined' && history) {
    for (const method of ['pushState', 'replaceState']) {
      const orig = history[method];
      if (typeof orig === 'function') {
        try {
          history[method] = function (...args) {
            const ret = orig.apply(this, args);
            handleRouteChange();
            return ret;
          };
        } catch {
          // Ignore non-configurable history properties
        }
      }
    }
  }

  const mo = new MutationObserver(() => {
    scheduleStateSync();
    if (observerMode !== 'off') scheduleManualObservation();
  });
  const observeTarget = document.body || document.documentElement;
  if (observeTarget) {
    mo.observe(observeTarget, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-label', 'disabled', 'aria-disabled', 'data-streaming', 'contenteditable', 'hidden']
    });
  }

  bridge.onCommand(async (cmd) => {
    try {
      if (cmd.action === 'get_state') {
        const st = syncStateAndHealth(false);
        bridge.respondCommand({ requestId: cmd.requestId, ok: true, data: st });
        return;
      }
      if (cmd.action === 'send_prompt') {
        const text = String((cmd.payload && cmd.payload.prompt) || '');
        const waitMs = Number((cmd.payload && cmd.payload.timeoutMs) || 120000);
        const sent = sendPrompt(text);
        if (!sent.ok) {
          bridge.respondCommand({ requestId: cmd.requestId, ok: false, error: sent.error });
          return;
        }
        bridge.reportState({ liveState: 'streaming', sessionTitle: readTitle(), url: location.href });
        const reply = await waitForReplyComplete(waitMs);
        bridge.reportState({ liveState: reply.liveState, sessionTitle: reply.sessionTitle, url: location.href });
        bridge.respondCommand({ requestId: cmd.requestId, ok: reply.ok, data: reply, error: reply.error });
        return;
      }
      if (cmd.action === 'read_latest_reply') {
        const st = getSessionState();
        bridge.respondCommand({
          requestId: cmd.requestId,
          ok: true,
          data: { replyText: latestReplyText(), liveState: st.liveState, sessionTitle: st.conversationTitle }
        });
        return;
      }
      if (cmd.action === 'configure_observer') {
        const nextMode = cmd.payload && cmd.payload.mode;
        if (nextMode === 'off' || nextMode === 'title_only' || nextMode === 'summary') {
          observerMode = nextMode;
        }
        if (cmd.payload && typeof cmd.payload.debounceMs === 'number') {
          observerDebounceMs = Math.max(1000, Math.round(cmd.payload.debounceMs));
        }
        if (observerMode === 'off' && observerTimer) {
          clearTimeout(observerTimer);
          observerTimer = null;
        }
        bridge.respondCommand({ requestId: cmd.requestId, ok: true });
        return;
      }
      bridge.respondCommand({ requestId: cmd.requestId, ok: false, error: 'Unknown action: ' + cmd.action });
    } catch (err) {
      bridge.respondCommand({
        requestId: cmd.requestId,
        ok: false,
        error: String(err && err.message ? err.message : err)
      });
    }
  });

  const initial = syncStateAndHealth(true);

  window[KEY] = {
    getSessionState,
    sendPrompt,
    waitForReplyComplete,
    syncNow: () => syncStateAndHealth(true),
    configureObserver: (mode, debounceMs) => {
      observerMode = mode;
      observerDebounceMs = Math.max(1000, Math.round(debounceMs || 15000));
      if (observerMode === 'off' && observerTimer) {
        clearTimeout(observerTimer);
        observerTimer = null;
      }
    }
  };
  return { installed: true, initial };
})();`
}
