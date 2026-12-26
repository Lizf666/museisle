import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ElectronIsolatedRuntime } from '../../src/main/isolation/views/accountRuntime'
import { buildMuseSiteAdapterScript } from '../../src/main/muse/museSiteAdapter'
import { AppStore } from '../../src/main/store/appStore'

interface MockElement {
  tagName: string
  visible?: boolean
  disabled?: boolean
  readOnly?: boolean
  textContent?: string
  innerText?: string
  attributes?: Record<string, string>
  insideSelectors?: string[]
  selectors: string[]
  getBoundingClientRect: () => { width: number; height: number }
  getAttribute: (name: string) => string | null
  closest: (selector: string) => MockElement | null
}

function makeElement(opts: {
  tagName?: string
  visible?: boolean
  disabled?: boolean
  textContent?: string
  attributes?: Record<string, string>
  insideSelectors?: string[]
  selectors: string[]
}): MockElement {
  const attrs = opts.attributes ?? {}
  const el: MockElement = {
    tagName: (opts.tagName ?? 'DIV').toUpperCase(),
    visible: opts.visible ?? true,
    disabled: opts.disabled ?? false,
    textContent: opts.textContent ?? '',
    innerText: opts.textContent ?? '',
    attributes: attrs,
    insideSelectors: opts.insideSelectors ?? [],
    selectors: opts.selectors,
    getBoundingClientRect: () =>
      el.visible ? { width: 120, height: 32 } : { width: 0, height: 0 },
    getAttribute: (name: string) => attrs[name] ?? null,
    closest: (selector: string) => {
      const tokens = selector.split(',').map((s) => s.trim())
      const matched = (el.insideSelectors ?? []).some((s) => tokens.includes(s))
      return matched ? el : null
    }
  }
  return el
}

function runAdapterInSandbox(initialHref: string, initialElements: MockElement[]) {
  let elements = initialElements.slice()
  const reportedStates: Array<{ liveState?: string; sessionTitle?: string; url?: string }> = []
  const reportedHealth: Array<{ healthy?: boolean; warning?: string }> = []
  const mutationCallbacks: Array<() => void> = []

  const urlObj = new URL(initialHref)
  const locationObj = {
    href: urlObj.href,
    hostname: urlObj.hostname,
    pathname: urlObj.pathname
  }

  const matchesSelector = (el: MockElement, sel: string): boolean => {
    const parts = sel.split(',').map((s) => s.trim())
    return parts.some((part) => el.selectors.includes(part))
  }

  const documentObj = {
    title: 'Muse',
    body: { tagName: 'BODY' },
    documentElement: { tagName: 'HTML' },
    querySelectorAll: (sel: string) => elements.filter((el) => matchesSelector(el, sel)),
    querySelector: (sel: string) => elements.find((el) => matchesSelector(el, sel)) ?? null
  }

  class FakeMutationObserver {
    constructor(cb: () => void) {
      mutationCallbacks.push(cb)
    }
    observe(): void {
      // no-op
    }
    disconnect(): void {
      // no-op
    }
  }

  const listeners = new Map<string, Array<() => void>>()
  const historyObj = {
    pushState: (_state: unknown, _title: string, nextUrl?: string) => {
      if (nextUrl) {
        const parsed = new URL(nextUrl, locationObj.href)
        locationObj.href = parsed.href
        locationObj.hostname = parsed.hostname
        locationObj.pathname = parsed.pathname
      }
    },
    replaceState: (_state: unknown, _title: string, nextUrl?: string) => {
      if (nextUrl) {
        const parsed = new URL(nextUrl, locationObj.href)
        locationObj.href = parsed.href
        locationObj.hostname = parsed.hostname
        locationObj.pathname = parsed.pathname
      }
    }
  }

  let commandHandler: ((cmd: Record<string, unknown>) => Promise<void> | void) | null = null
  const commandResponses: Array<Record<string, unknown>> = []

  const windowObj: Record<string, unknown> = {
    __museIsleTeamBridge: {
      reportState: (payload: { liveState?: string; sessionTitle?: string; url?: string }) => {
        reportedStates.push(payload)
      },
      reportAdapterHealth: (payload: { healthy?: boolean; warning?: string }) => {
        reportedHealth.push(payload)
      },
      reportManualActivity: () => undefined,
      onCommand: (handler: (cmd: Record<string, unknown>) => Promise<void> | void) => {
        commandHandler = handler
      },
      respondCommand: (res: Record<string, unknown>) => {
        commandResponses.push(res)
      }
    },
    addEventListener: (event: string, fn: () => void) => {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
    }
  }

  const context = vm.createContext({
    window: windowObj,
    document: documentObj,
    location: locationObj,
    history: historyObj,
    MutationObserver: FakeMutationObserver,
    setTimeout,
    clearTimeout,
    Date
  })

  const script = buildMuseSiteAdapterScript({
    manualObserverMode: 'off',
    observerDebounceMs: 15000
  })

  vm.runInContext(script, context)

  return {
    setElements(next: MockElement[]) {
      elements = next.slice()
    },
    triggerMutation() {
      for (const cb of mutationCallbacks) cb()
    },
    navigate(nextUrl: string) {
      historyObj.pushState({}, '', nextUrl)
    },
    sendCommand: async (cmd: Record<string, unknown>) => {
      await commandHandler?.(cmd)
    },
    reportedStates,
    reportedHealth,
    commandResponses
  }
}

describe('museSiteAdapter state & health detection', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    vi.useRealTimers()
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('does not trigger waiting_approval or degraded warning on non-chat integration pages', () => {
    vi.useFakeTimers()
    const gmailAllowButton = makeElement({
      tagName: 'BUTTON',
      textContent: 'Allow Gmail access',
      attributes: { 'aria-label': 'Allow Gmail access' },
      selectors: ['button[aria-label*="Allow" i]']
    })

    const env = runAdapterInSandbox('https://muse.ai/integrations/gmail', [gmailAllowButton])
    vi.advanceTimersByTime(6000)

    expect(env.reportedStates.at(-1)?.liveState).toBe('idle')
    expect(env.reportedHealth.at(-1)).toEqual({ healthy: true, warning: undefined })
  })

  it('ignores generic Allow buttons when no chat composer is present', () => {
    vi.useFakeTimers()
    const genericAllow = makeElement({
      tagName: 'BUTTON',
      textContent: 'Allow notifications',
      attributes: { 'aria-label': 'Allow notifications' },
      selectors: ['button[aria-label*="Allow" i]']
    })

    const env = runAdapterInSandbox('https://muse.ai/', [genericAllow])
    expect(env.reportedStates.at(-1)?.liveState).toBe('idle')
    // During hydration grace period it stays healthy until grace window finishes
    expect(env.reportedHealth.at(-1)?.healthy).toBe(true)

    vi.advanceTimersByTime(4500)
    expect(env.reportedStates.at(-1)?.liveState).toBe('idle')
    expect(env.reportedHealth.at(-1)?.healthy).toBe(false)
    expect(env.reportedHealth.at(-1)?.warning).toContain('composer input not detected')
  })

  it('recovers adapter health automatically when SPA composer mounts after hydration', () => {
    vi.useFakeTimers()
    const env = runAdapterInSandbox('https://muse.ai/chat/abc', [])

    // Initial grace window avoids flashing a degraded banner immediately on did-finish-load
    expect(env.reportedHealth.at(-1)).toEqual({ healthy: true, warning: undefined })

    // Grace period expires with still no composer -> degrades cleanly
    vi.advanceTimersByTime(4500)
    expect(env.reportedHealth.at(-1)?.healthy).toBe(false)

    // Composer finally mounts -> MutationObserver syncs health back to healthy and clears warning
    const composer = makeElement({
      tagName: 'TEXTAREA',
      selectors: ['textarea[placeholder]', 'textarea']
    })
    env.setElements([composer])
    env.triggerMutation()
    vi.advanceTimersByTime(500)

    expect(env.reportedHealth.at(-1)).toEqual({ healthy: true, warning: undefined })
    expect(env.reportedStates.at(-1)?.liveState).toBe('idle')
  })

  it('detects genuine chat approval prompts and clears waiting_approval once resolved', () => {
    vi.useFakeTimers()
    const composer = makeElement({
      tagName: 'TEXTAREA',
      selectors: ['textarea[placeholder]', 'textarea']
    })
    const approveBtn = makeElement({
      tagName: 'BUTTON',
      textContent: 'Approve',
      attributes: { 'aria-label': 'Approve' },
      selectors: ['button[aria-label*="Approve" i]']
    })

    const env = runAdapterInSandbox('https://muse.ai/chat/session-1', [composer, approveBtn])
    expect(env.reportedStates.at(-1)?.liveState).toBe('waiting_approval')
    expect(env.reportedHealth.at(-1)).toEqual({ healthy: true, warning: undefined })

    // User clicks approve and button disappears -> liveState returns to idle
    env.setElements([composer])
    env.triggerMutation()
    vi.advanceTimersByTime(500)

    expect(env.reportedStates.at(-1)?.liveState).toBe('idle')
  })

  it('ignores approval-looking buttons inside navigation chrome or cookie banners', () => {
    vi.useFakeTimers()
    const composer = makeElement({
      tagName: 'TEXTAREA',
      selectors: ['textarea[placeholder]', 'textarea']
    })
    const cookieAllow = makeElement({
      tagName: 'BUTTON',
      textContent: 'Allow',
      attributes: { 'aria-label': 'Allow' },
      insideSelectors: ['[class*="cookie" i]'],
      selectors: ['button[aria-label*="Allow" i]']
    })

    const env = runAdapterInSandbox('https://muse.ai/chat/session-2', [composer, cookieAllow])
    expect(env.reportedStates.at(-1)?.liveState).toBe('idle')
  })

  it('clears stale adapterWarning in ElectronIsolatedRuntime when adapterHealthy recovers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'museisle-adapter-test-'))
    tempDirs.push(dir)
    const store = new AppStore(dir)
    const account = await store.createAccount({
      name: 'muse-o',
      visibility: 'team'
    })

    const runtime = new ElectronIsolatedRuntime({ store })
    runtime.updateLiveState(account.id, {
      adapterHealthy: false,
      adapterWarning: 'Muse composer input not detected; manual browsing remains unaffected.'
    })

    let snap = runtime.getAccountRuntimeSnapshot(account.id)
    expect(snap.adapterHealthy).toBe(false)
    expect(snap.adapterWarning).toBe(
      'Muse composer input not detected; manual browsing remains unaffected.'
    )

    runtime.updateLiveState(account.id, {
      adapterHealthy: true,
      adapterWarning: undefined
    })

    snap = runtime.getAccountRuntimeSnapshot(account.id)
    expect(snap.adapterHealthy).toBe(true)
    expect(snap.adapterWarning).toBeUndefined()
  })
})
