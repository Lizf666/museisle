/**
 * Main-process MuseBridge coordinator.
 *
 * Strictly listens to `MUSE_TEAM_BRIDGE_CHANNELS` and enforces `VisibilityGuard`:
 * - Every inbound IPC message from a WebContents is resolved to its bound `accountId`
 *   and verified via `assertTeamAccount` — any message from a `standalone` or unknown
 *   WebContents is dropped immediately.
 * - Injects `museSiteAdapter` ONLY into `team` WebContentsViews after `did-finish-load`.
 * - Dispatches atomic commands (`get_state`, `send_prompt`, `read_latest_reply`,
 *   `configure_observer`) with request/response correlation and timeouts.
 */

import { randomUUID } from 'node:crypto'
import { ipcMain } from 'electron'
import { MUSE_TEAM_BRIDGE_CHANNELS, type IsolationAlertEvent } from '@shared/ipc'
import type { AccountLiveState, ManualObserverMode, MuseBridgeActivityEvent } from '@shared/types'
import type {
  MuseTeamBridgeCommand,
  MuseTeamBridgeCommandResult
} from '../../preload/museTeamPreload'
import type { AccountRuntimeProvider, WebContentsLike } from '../isolation/views/runtimeProvider'
import { assertTeamAccount, canInjectMuseBridge } from '../security/visibilityGuard'
import type { AppStore } from '../store/appStore'
import {
  buildMuseSiteAdapterScript,
  parseMuseReplyResult,
  parseMuseSessionState,
  type MuseReplyResult,
  type MuseSessionState
} from './museSiteAdapter'

export interface IpcMainLike {
  on(
    channel: string,
    listener: (event: { sender: { id: number } }, ...args: unknown[]) => void
  ): void
  removeListener(
    channel: string,
    listener: (event: { sender: { id: number } }, ...args: unknown[]) => void
  ): void
}

export interface MuseBridgeOptions {
  store: AppStore
  runtime: AccountRuntimeProvider
  ipc?: IpcMainLike
  onActivity?: (event: MuseBridgeActivityEvent) => void
  onIsolationAlert?: (alert: IsolationAlertEvent) => void
}

interface PendingCommand {
  accountId: string
  resolve: (result: MuseTeamBridgeCommandResult) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

export class MuseBridge {
  private readonly store: AppStore
  private readonly runtime: AccountRuntimeProvider
  private readonly ipc: IpcMainLike
  private readonly onActivity?: (event: MuseBridgeActivityEvent) => void
  private readonly onIsolationAlert?: (alert: IsolationAlertEvent) => void

  private readonly accountByWebContentsId = new Map<number, string>()
  private readonly pendingCommands = new Map<string, PendingCommand>()
  private readonly listeners = new Map<
    string,
    (event: { sender: { id: number } }, ...args: unknown[]) => void
  >()
  private attached = false

  constructor(options: MuseBridgeOptions) {
    this.store = options.store
    this.runtime = options.runtime
    this.ipc = options.ipc ?? (ipcMain as unknown as IpcMainLike)
    this.onActivity = options.onActivity
    this.onIsolationAlert = options.onIsolationAlert
  }

  start(): void {
    if (this.attached) return
    this.attached = true

    this.registerIpc(MUSE_TEAM_BRIDGE_CHANNELS.reportState, (event, rawPayload) => {
      const accountId = this.resolveVerifiedTeamAccountId(event.sender.id)
      if (!accountId) return
      const payload = (rawPayload && typeof rawPayload === 'object' ? rawPayload : {}) as {
        liveState?: AccountLiveState
        sessionTitle?: string
        url?: string
      }

      this.runtime.updateLiveState(accountId, {
        liveState: payload.liveState,
        sessionTitle: payload.sessionTitle,
        url: payload.url
      })

      const kind: MuseBridgeActivityEvent['kind'] =
        payload.liveState === 'waiting_approval' ? 'approval_required' : 'session_state'
      this.onActivity?.({
        accountId,
        kind,
        liveState: payload.liveState,
        sessionTitle: payload.sessionTitle,
        timestamp: Date.now()
      })
    })

    this.registerIpc(MUSE_TEAM_BRIDGE_CHANNELS.reportManualActivity, (event, rawPayload) => {
      const accountId = this.resolveVerifiedTeamAccountId(event.sender.id)
      if (!accountId) return

      const memorySettings = this.store.getMemorySettings()
      if (memorySettings.manualObserverMode === 'off') {
        // Hard guard: discard manual activity when Track B observer is disabled.
        return
      }

      const payload = (rawPayload && typeof rawPayload === 'object' ? rawPayload : {}) as {
        sessionTitle?: string
        summaryText?: string
        timestamp?: number
      }

      this.onActivity?.({
        accountId,
        kind: 'manual_activity',
        sessionTitle: payload.sessionTitle,
        summaryText:
          memorySettings.manualObserverMode === 'summary' ? payload.summaryText : undefined,
        timestamp: typeof payload.timestamp === 'number' ? payload.timestamp : Date.now()
      })
    })

    this.registerIpc(MUSE_TEAM_BRIDGE_CHANNELS.reportAdapterHealth, (event, rawPayload) => {
      const accountId = this.resolveVerifiedTeamAccountId(event.sender.id)
      if (!accountId) return

      const payload = (rawPayload && typeof rawPayload === 'object' ? rawPayload : {}) as {
        healthy?: boolean
        warning?: string
      }
      const healthy = payload.healthy !== false

      this.runtime.updateLiveState(accountId, {
        adapterHealthy: healthy,
        adapterWarning: payload.warning
      })

      this.onActivity?.({
        accountId,
        kind: 'adapter_health',
        adapterHealthy: healthy,
        adapterWarning: payload.warning,
        timestamp: Date.now()
      })

      if (!healthy) {
        this.onIsolationAlert?.({
          severity: 'warning',
          accountId,
          code: 'adapter_degraded',
          message: payload.warning ?? 'Muse site adapter degraded; manual browsing unaffected',
          timestamp: Date.now()
        })
      }
    })

    this.registerIpc(MUSE_TEAM_BRIDGE_CHANNELS.commandResponse, (event, rawResult) => {
      const accountId = this.resolveVerifiedTeamAccountId(event.sender.id)
      if (!accountId) return
      const result = rawResult as MuseTeamBridgeCommandResult | undefined
      if (!result?.requestId) return
      const pending = this.pendingCommands.get(result.requestId)
      if (!pending || pending.accountId !== accountId) return
      this.pendingCommands.delete(result.requestId)
      clearTimeout(pending.timer)
      pending.resolve(result)
    })
  }

  /**
   * Bind a newly loaded `team` account WebContents and inject `museSiteAdapter`.
   * Strictly rejects `standalone` or unknown accounts (no collaboration script attached).
   */
  async attachTeamWebContents(accountId: string, webContents: WebContentsLike): Promise<boolean> {
    const account = this.store.getAccount(accountId)
    if (!canInjectMuseBridge(account)) {
      this.detachWebContents(webContents.id)
      return false
    }

    this.accountByWebContentsId.set(webContents.id, accountId)
    const memorySettings = this.store.getMemorySettings()
    const script = buildMuseSiteAdapterScript({
      manualObserverMode: memorySettings.manualObserverMode,
      observerDebounceMs: memorySettings.observerDebounceMs
    })

    try {
      await webContents.executeJavaScript(script, false)
      return true
    } catch (err) {
      const warning = `Failed to inject Muse adapter: ${err instanceof Error ? err.message : String(err)}`
      this.runtime.updateLiveState(accountId, {
        adapterHealthy: false,
        adapterWarning: warning
      })
      return false
    }
  }

  detachWebContents(webContentsId: number): void {
    const accountId = this.accountByWebContentsId.get(webContentsId)
    this.accountByWebContentsId.delete(webContentsId)
    if (!accountId) return

    for (const [reqId, pending] of this.pendingCommands.entries()) {
      if (pending.accountId === accountId) {
        this.pendingCommands.delete(reqId)
        clearTimeout(pending.timer)
        pending.reject(new Error('Muse view detached before command completed'))
      }
    }
  }

  async getSessionState(accountId: string, timeoutMs = 15_000): Promise<MuseSessionState> {
    const res = await this.sendCommand(accountId, 'get_state', undefined, timeoutMs)
    if (!res.ok) {
      throw new Error(res.error ?? 'Failed to query Muse session state')
    }
    return parseMuseSessionState(res.data)
  }

  async sendPromptAndWait(
    accountId: string,
    prompt: string,
    timeoutMs = 120_000
  ): Promise<MuseReplyResult> {
    const res = await this.sendCommand(
      accountId,
      'send_prompt',
      { prompt, timeoutMs },
      timeoutMs + 5_000
    )
    const parsed = parseMuseReplyResult(res.data)
    if (!res.ok && !parsed.error) {
      return {
        ...parsed,
        ok: false,
        error: res.error ?? 'Muse prompt execution failed'
      }
    }
    return parsed
  }

  async readLatestReply(accountId: string, timeoutMs = 15_000): Promise<MuseReplyResult> {
    const res = await this.sendCommand(accountId, 'read_latest_reply', undefined, timeoutMs)
    if (!res.ok) {
      throw new Error(res.error ?? 'Failed to read latest Muse reply')
    }
    return parseMuseReplyResult({ ok: true, ...(res.data as Record<string, unknown>) })
  }

  async updateObserverSettings(mode: ManualObserverMode, debounceMs: number): Promise<void> {
    const accounts = this.store.listAccounts()
    for (const account of accounts) {
      if (!canInjectMuseBridge(account)) continue
      const wc = this.runtime.getAccountWebContents(account.id)
      if (!wc || wc.isDestroyed()) continue
      await this.sendCommand(account.id, 'configure_observer', { mode, debounceMs }, 5_000).catch(
        () => undefined
      )
    }
  }

  async sendCommand(
    accountId: string,
    action: MuseTeamBridgeCommand['action'],
    payload?: Record<string, unknown>,
    timeoutMs = 30_000
  ): Promise<MuseTeamBridgeCommandResult> {
    // Throws uniform `AccountNotFoundError('Account not found')` for standalone or missing IDs.
    assertTeamAccount(this.store.listAccounts(), accountId)

    let wc = this.runtime.getAccountWebContents(accountId)
    if (!wc) {
      const snapshot = await this.runtime.ensureTeamAccountReady(accountId)
      if (
        snapshot.liveState === 'blocked' ||
        snapshot.network.proxyStatus === 'blocked_fail_closed'
      ) {
        throw new Error(
          snapshot.network.lastError ?? 'Muse account is blocked by Fail-Closed proxy guard'
        )
      }
      wc = this.runtime.getAccountWebContents(accountId)
    }
    if (!wc || wc.isDestroyed()) {
      throw new Error('Muse account view is not available')
    }

    if (!this.accountByWebContentsId.has(wc.id)) {
      await this.attachTeamWebContents(accountId, wc)
    }

    const requestId = randomUUID()
    const command: MuseTeamBridgeCommand = {
      requestId,
      action,
      payload
    }

    return new Promise<MuseTeamBridgeCommandResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCommands.delete(requestId)
        reject(new Error(`MuseBridge command "${action}" timed out after ${timeoutMs}ms`))
      }, timeoutMs)

      this.pendingCommands.set(requestId, {
        accountId,
        resolve,
        reject,
        timer
      })

      try {
        wc!.send(MUSE_TEAM_BRIDGE_CHANNELS.commandRequest, command)
      } catch (err) {
        this.pendingCommands.delete(requestId)
        clearTimeout(timer)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  dispose(): void {
    for (const [channel, listener] of this.listeners.entries()) {
      this.ipc.removeListener(channel, listener)
    }
    this.listeners.clear()
    this.attached = false

    for (const pending of this.pendingCommands.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error('MuseBridge disposed'))
    }
    this.pendingCommands.clear()
    this.accountByWebContentsId.clear()
  }

  private registerIpc(
    channel: string,
    handler: (event: { sender: { id: number } }, ...args: unknown[]) => void
  ): void {
    this.listeners.set(channel, handler)
    this.ipc.on(channel, handler)
  }

  private resolveVerifiedTeamAccountId(webContentsId: number): string | null {
    const accountId = this.accountByWebContentsId.get(webContentsId)
    if (!accountId) return null
    try {
      const account = assertTeamAccount(this.store.listAccounts(), accountId)
      return account.id
    } catch {
      // Account was deleted or flipped to `standalone`: immediately drop mapping and reject IPC.
      this.accountByWebContentsId.delete(webContentsId)
      return null
    }
  }
}
