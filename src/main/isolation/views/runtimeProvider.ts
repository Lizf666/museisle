/**
 * Pluggable runtime provider contract for isolated account views.
 *
 * Wave 2 implements `ElectronIsolatedRuntime` (`kind: 'electron-isolated'`).
 * Future external browser kernels (e.g. Camoufox / Playwright-backed containers)
 * can implement `AccountRuntimeProvider` (`kind: 'external-browser'`) without
 * changing Orchestrator, Rooms, Memory, or MCP layers.
 *
 * Responsibility: define narrow Electron/browser interfaces for isolated account runtime providers
 * Features: multi-account runtime abstraction, unit-testability
 * Depends on: fingerprintProfile, oauthGuard
 */

import type {
  AccountLiveState,
  AccountRuntimeSnapshot,
  ExitIpCollisionCheck,
  MuseAccount,
  NetworkAuditSnapshot,
  ProxySlot,
  RuntimeStatusSnapshot,
  SplitViewLayout,
  ViewBounds
} from '@shared/types'
import type { CdpDebuggerLike } from './fingerprintProfile'
import type { SessionHeaderGuardTarget, WindowOpenHandlerResult } from './oauthGuard'

export type RuntimeProviderKind = 'electron-isolated' | 'external-browser'

export interface SessionLike extends SessionHeaderGuardTarget {
  setProxy(config: { mode?: string; proxyRules?: string; proxyBypassRules?: string }): Promise<void>
  closeAllConnections(): Promise<void>
  clearStorageData?(options?: Record<string, unknown>): Promise<void>
  clearCache?(): Promise<void>
  clearAuthCache?(): Promise<void>
  setPermissionRequestHandler?(
    handler: ((wc: unknown, permission: string, callback: (allow: boolean) => void) => void) | null
  ): void
}

export interface WebContentsLike {
  id: number
  debugger: CdpDebuggerLike
  isDestroyed(): boolean
  loadURL(url: string): Promise<void>
  reload(): void
  getURL(): string
  getTitle(): string
  setUserAgent(userAgent: string): void
  setWebRTCIPHandlingPolicy?(policy: string): void
  openDevTools(options?: { mode?: 'right' | 'bottom' | 'undocked' | 'detach' }): void
  isDevToolsOpened?(): boolean
  close(): void
  executeJavaScript<T = unknown>(code: string, userGesture?: boolean): Promise<T>
  send(channel: string, ...args: unknown[]): void
  setWindowOpenHandler(
    handler: (details: {
      url: string
      frameName?: string
      disposition?: string
    }) => WindowOpenHandlerResult
  ): void
  on(event: string, listener: (...args: unknown[]) => void): void
  removeListener?(event: string, listener: (...args: unknown[]) => void): void
}

export interface WebContentsViewLike {
  webContents: WebContentsLike
  setBounds(bounds: ViewBounds): void
  setVisible?(visible: boolean): void
}

export interface BrowserWindowLike {
  isDestroyed(): boolean
  contentView: {
    addChildView(view: WebContentsViewLike): void
    removeChildView(view: WebContentsViewLike): void
  }
}

export interface AccountRuntimeProvider {
  readonly kind: RuntimeProviderKind

  attachWindow(window: BrowserWindowLike | null): void

  activateAccount(
    accountId: string,
    bounds: ViewBounds,
    slot?: 'primary' | 'secondary'
  ): Promise<AccountRuntimeSnapshot>

  setBounds(bounds: { primary?: ViewBounds; secondary?: ViewBounds }): void

  hideAll(): Promise<void>

  setSplitLayout(layout: SplitViewLayout): Promise<SplitViewLayout>

  reloadAccount(accountId: string): Promise<void>

  navigateAccount(accountId: string, url: string): Promise<void>

  openDevTools(accountId: string): Promise<void>

  destroyAccountView(accountId: string): Promise<void>

  /**
   * Tear down and recreate (if warm/attached) an account's view after a
   * `team` <-> `standalone` visibility transition so preload state is guaranteed accurate.
   */
  handleVisibilityChanged(accountId: string): Promise<void>

  /**
   * Ensure a `team` account has an initialized, proxy-verified view ready for task execution
   * (without necessarily showing it in the foreground).
   */
  ensureTeamAccountReady(accountId: string): Promise<AccountRuntimeSnapshot>

  /**
   * Immediately freeze the account's view into `BLOCKING_PROXY_RULE`, stop its loopback bridge,
   * quarantine its proxy slot, and mark account health as `quarantined`.
   */
  quarantineAccountProxy(
    accountId: string,
    reason?: string
  ): Promise<{ account: MuseAccount; proxySlot?: ProxySlot; affectedAccountIds?: string[] }>

  /** Destroy view and wipe the account's isolated Electron partition storage and cache. */
  purgeAccountPartition(accountId: string): Promise<void>

  /** Request OS-level microphone permission up front (macOS TCC prompt; no-op elsewhere). */
  requestOsMicrophone(): Promise<boolean>

  getNetworkAudit(accountId: string): Promise<NetworkAuditSnapshot>

  checkAccountCollision(accountId: string): Promise<ExitIpCollisionCheck>

  getAccountRuntimeSnapshot(accountId: string): AccountRuntimeSnapshot

  getRuntimeStatus(): RuntimeStatusSnapshot

  getAccountWebContents(accountId: string): WebContentsLike | undefined

  updateLiveState(
    accountId: string,
    patch: {
      liveState?: AccountLiveState
      sessionTitle?: string
      url?: string
      adapterHealthy?: boolean
      adapterWarning?: string
      activeTaskId?: string | undefined
      queuedCount?: number
    }
  ): void

  dispose(): Promise<void>
}
