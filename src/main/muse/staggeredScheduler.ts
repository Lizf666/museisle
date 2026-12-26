/**
 * Per-account serial execution queue + cross-account anti-correlation stagger scheduler.
 *
 * Anti-chain-ban & Airgap invariants:
 * - Every dispatch enforces `assertTeamAccount` via `VisibilityGuard`, throwing uniform
 *   `AccountNotFoundError('Account not found')` for both `standalone` and nonexistent IDs.
 * - Per-account strict serial execution (at most 1 active task per Muse account).
 * - Cross-account randomized stagger delay (`staggerMinMs..staggerMaxMs`, default 3000–12000ms)
 *   whenever multiple distinct Muse accounts are dispatched close together, preventing
 *   synchronized automation fingerprints on `muse.ai`.
 * - Persists every task lifecycle transition via `AppStore` and notifies completion listeners
 *   (Memory Track A / UI push events).
 */

import { randomUUID } from 'node:crypto'
import type {
  AccountLiveState,
  MuseAccount,
  TaskRecord,
  TaskSource,
  TaskStatus
} from '@shared/types'
import type { AccountRuntimeProvider } from '../isolation/views/runtimeProvider'
import { assertTeamAccount, filterTeamTasks, isTeamAccount } from '../security/visibilityGuard'
import type { AppStore } from '../store/appStore'
import type { MuseBridge } from './museBridge'
import type { MuseReplyResult } from './museSiteAdapter'

export interface EnqueueMuseTaskInput {
  accountId: string
  prompt: string
  source: TaskSource
  title?: string
  parentTaskId?: string
  roomId?: string
  externalClientId?: string
  timeoutMs?: number
}

export interface MuseLiveStateView {
  accountId: string
  liveState: AccountLiveState
  sessionTitle?: string
  activeTaskId?: string
  queuedCount?: number
  adapterHealthy?: boolean
  adapterWarning?: string
}

export interface MuseTaskDispatcher {
  enqueueTask(input: EnqueueMuseTaskInput): Promise<TaskRecord>
  /** Alias matching backend `MuseDispatcherPort` naming convenience. */
  dispatchToMuse(input: EnqueueMuseTaskInput): Promise<TaskRecord>
  waitForTask(taskId: string, timeoutMs?: number): Promise<TaskRecord>
  getTask(taskId: string): TaskRecord | undefined
  cancelTask(taskId: string): Promise<TaskRecord | null>
  listTasks(filter?: { accountId?: string; status?: TaskStatus }): TaskRecord[]
  getLiveStates(): Record<string, MuseLiveStateView>
}

export interface TaskExecutorLike {
  sendPromptAndWait(accountId: string, prompt: string, timeoutMs?: number): Promise<MuseReplyResult>
}

export interface StaggeredTaskSchedulerOptions {
  store: AppStore
  bridge: MuseBridge | TaskExecutorLike
  runtime?: AccountRuntimeProvider
  defaultTaskTimeoutMs?: number
  /** Injectable RNG in `[0, 1)` for deterministic unit tests. */
  randomFn?: () => number
  /** Injectable sleep function for deterministic unit tests. */
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** Injectable clock for deterministic unit tests. */
  nowFn?: () => number
  onTaskUpdated?: (task: TaskRecord) => void
  onTaskCompleted?: (task: TaskRecord, account: MuseAccount) => void | Promise<void>
}

interface QueuedEntry {
  task: TaskRecord
  timeoutMs: number
  abortController: AbortController
}

const TERMINAL_STATUSES = new Set<TaskStatus>(['completed', 'failed', 'cancelled'])

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Cancelled'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new Error('Cancelled'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function deriveTaskTitle(prompt: string, explicitTitle?: string): string {
  const trimmedTitle = explicitTitle?.trim()
  if (trimmedTitle) return trimmedTitle.slice(0, 120)
  const firstLine = prompt
    .trim()
    .split(/\r?\n/)
    .find((line) => line.trim().length > 0)
  return (firstLine ?? 'Muse Task').trim().slice(0, 80)
}

export class StaggeredTaskScheduler implements MuseTaskDispatcher {
  private readonly store: AppStore
  private readonly bridge: TaskExecutorLike
  private readonly runtime?: AccountRuntimeProvider
  private readonly defaultTaskTimeoutMs: number
  private readonly randomFn: () => number
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>
  private readonly nowFn: () => number
  private readonly onTaskUpdated?: (task: TaskRecord) => void
  private readonly onTaskCompleted?: (
    task: TaskRecord,
    account: MuseAccount
  ) => void | Promise<void>

  private readonly accountQueues = new Map<string, QueuedEntry[]>()
  private readonly activeAccounts = new Set<string>()
  private readonly entriesById = new Map<string, QueuedEntry>()
  private readonly waiters = new Map<string, Set<(task: TaskRecord) => void>>()

  /** Global reservation cursor for cross-account anti-correlation stagger pacing. */
  private nextCrossAccountSlotAt = 0
  private lastScheduledAccountId: string | null = null
  private disposed = false

  constructor(options: StaggeredTaskSchedulerOptions) {
    this.store = options.store
    this.bridge = options.bridge
    this.runtime = options.runtime
    this.defaultTaskTimeoutMs = options.defaultTaskTimeoutMs ?? 120_000
    this.randomFn = options.randomFn ?? Math.random
    this.sleepFn = options.sleepFn ?? defaultSleep
    this.nowFn = options.nowFn ?? Date.now
    this.onTaskUpdated = options.onTaskUpdated
    this.onTaskCompleted = options.onTaskCompleted
  }

  async enqueueTask(input: EnqueueMuseTaskInput): Promise<TaskRecord> {
    if (this.disposed) {
      throw new Error('Scheduler has been disposed')
    }

    // Hard visibility invariant: throws uniform `AccountNotFoundError('Account not found')`
    // for standalone or unknown account IDs.
    const account = assertTeamAccount(this.store.listAccounts(), input.accountId)

    if (account.health === 'quarantined' || account.health === 'banned') {
      throw new Error(`Account "${account.name}" is ${account.health} and cannot accept tasks`)
    }

    const prompt = input.prompt.trim()
    if (!prompt) {
      throw new Error('Prompt cannot be empty')
    }

    const now = this.nowFn()
    const task: TaskRecord = {
      id: `task_${randomUUID().slice(0, 12)}`,
      source: input.source,
      accountId: account.id,
      parentTaskId: input.parentTaskId,
      roomId: input.roomId,
      title: deriveTaskTitle(prompt, input.title),
      prompt,
      status: 'queued',
      createdAt: now,
      updatedAt: now
    }

    await this.store.upsertTask(task)
    this.onTaskUpdated?.(task)

    const entry: QueuedEntry = {
      task,
      timeoutMs: input.timeoutMs ?? this.defaultTaskTimeoutMs,
      abortController: new AbortController()
    }
    this.entriesById.set(task.id, entry)

    const queue = this.accountQueues.get(account.id) ?? []
    queue.push(entry)
    this.accountQueues.set(account.id, queue)
    this.updateQueueRuntimeStats(account.id)

    this.pumpAccountQueue(account.id)
    return { ...task }
  }

  dispatchToMuse(input: EnqueueMuseTaskInput): Promise<TaskRecord> {
    return this.enqueueTask(input)
  }

  async waitForTask(taskId: string, timeoutMs?: number): Promise<TaskRecord> {
    const existing = this.getTask(taskId)
    if (!existing) {
      throw new Error(`Task not found: ${taskId}`)
    }
    if (TERMINAL_STATUSES.has(existing.status)) {
      return existing
    }

    return new Promise<TaskRecord>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined
      const onDone = (task: TaskRecord): void => {
        if (timer) clearTimeout(timer)
        resolve(task)
      }

      const set = this.waiters.get(taskId) ?? new Set()
      set.add(onDone)
      this.waiters.set(taskId, set)

      if (timeoutMs && timeoutMs > 0) {
        timer = setTimeout(() => {
          set.delete(onDone)
          if (set.size === 0) this.waiters.delete(taskId)
          reject(new Error(`Timed out waiting for task ${taskId} after ${timeoutMs}ms`))
        }, timeoutMs)
      }
    })
  }

  getTask(taskId: string): TaskRecord | undefined {
    const activeEntry = this.entriesById.get(taskId)
    const task = activeEntry ? { ...activeEntry.task } : this.store.getTask(taskId)
    if (!task) return undefined
    if (task.accountId === null) return task
    const accounts = this.store.listAccounts()
    const visible = filterTeamTasks([task], accounts)
    return visible[0]
  }

  listTasks(filter?: { accountId?: string; status?: TaskStatus }): TaskRecord[] {
    const accounts = this.store.listAccounts()
    let tasks = filterTeamTasks(this.store.listTasks(), accounts)
    if (filter?.accountId) {
      // Throws uniform AccountNotFoundError if caller probes a standalone accountId.
      assertTeamAccount(accounts, filter.accountId)
      tasks = tasks.filter((t) => t.accountId === filter.accountId)
    }
    if (filter?.status) {
      tasks = tasks.filter((t) => t.status === filter.status)
    }
    return tasks
  }

  getLiveStates(): Record<string, MuseLiveStateView> {
    const accounts = this.store.listAccounts()
    const result: Record<string, MuseLiveStateView> = {}
    for (const account of accounts) {
      if (!isTeamAccount(account)) continue
      const queuedCount = this.accountQueues.get(account.id)?.length ?? 0
      if (this.runtime) {
        const snap = this.runtime.getAccountRuntimeSnapshot(account.id)
        result[account.id] = {
          accountId: account.id,
          liveState: snap.liveState,
          sessionTitle: snap.sessionTitle,
          activeTaskId: snap.activeTaskId,
          queuedCount: snap.queuedCount ?? queuedCount,
          adapterHealthy: snap.adapterHealthy,
          adapterWarning: snap.adapterWarning
        }
      } else {
        result[account.id] = {
          accountId: account.id,
          liveState: this.activeAccounts.has(account.id) ? 'streaming' : 'idle',
          queuedCount
        }
      }
    }
    return result
  }

  async cancelTask(taskId: string): Promise<TaskRecord | null> {
    const entry = this.entriesById.get(taskId)
    if (!entry) {
      const stored = this.getTask(taskId)
      return stored ?? null
    }

    if (TERMINAL_STATUSES.has(entry.task.status)) {
      return { ...entry.task }
    }

    entry.abortController.abort()

    const accountId = entry.task.accountId
    if (accountId) {
      const queue = this.accountQueues.get(accountId)
      if (queue) {
        const idx = queue.findIndex((item) => item.task.id === taskId)
        if (idx >= 0) {
          queue.splice(idx, 1)
          if (queue.length === 0) this.accountQueues.delete(accountId)
        }
      }
    }

    const now = this.nowFn()
    entry.task = {
      ...entry.task,
      status: 'cancelled',
      completedAt: now,
      updatedAt: now
    }
    await this.store.upsertTask(entry.task)
    this.entriesById.delete(taskId)
    if (accountId) {
      this.updateQueueRuntimeStats(accountId)
    }
    this.notifyTaskFinalized(entry.task)
    return { ...entry.task }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const ids = Array.from(this.entriesById.keys())
    for (const id of ids) {
      await this.cancelTask(id).catch(() => undefined)
    }
  }

  // ---------------------------------------------------------------------------
  // Internal per-account serial loop & cross-account stagger timing
  // ---------------------------------------------------------------------------

  private pumpAccountQueue(accountId: string): void {
    if (this.activeAccounts.has(accountId)) return
    const queue = this.accountQueues.get(accountId)
    if (!queue || queue.length === 0) return

    this.activeAccounts.add(accountId)
    void this.runAccountLoop(accountId).finally(() => {
      this.activeAccounts.delete(accountId)
      this.updateQueueRuntimeStats(accountId)
      const remaining = this.accountQueues.get(accountId)
      if (!this.disposed && remaining && remaining.length > 0) {
        this.pumpAccountQueue(accountId)
      }
    })
  }

  private async runAccountLoop(accountId: string): Promise<void> {
    while (!this.disposed) {
      const queue = this.accountQueues.get(accountId)
      const entry = queue?.shift()
      if (!entry) {
        this.accountQueues.delete(accountId)
        return
      }
      if (queue && queue.length === 0) {
        this.accountQueues.delete(accountId)
      }

      if (entry.abortController.signal.aborted || entry.task.status === 'cancelled') {
        this.entriesById.delete(entry.task.id)
        continue
      }

      await this.executeEntry(accountId, entry)
    }
  }

  private async waitForStaggerWindow(accountId: string, entry: QueuedEntry): Promise<boolean> {
    const staggerDelayMs = this.reserveCrossAccountStaggerDelay(accountId)
    if (staggerDelayMs <= 0) return !entry.abortController.signal.aborted

    entry.task = { ...entry.task, staggerDelayMs, updatedAt: this.nowFn() }
    await this.store.upsertTask(entry.task)
    this.onTaskUpdated?.({ ...entry.task })

    try {
      await this.sleepFn(staggerDelayMs, entry.abortController.signal)
    } catch {
      // Cancelled while waiting in stagger window.
      return false
    }
    return !entry.abortController.signal.aborted
  }

  private async finalizePromptReply(
    accountId: string,
    account: MuseAccount,
    entry: QueuedEntry,
    result: Awaited<ReturnType<MuseBridge['sendPromptAndWait']>>
  ): Promise<void> {
    const completedAt = this.nowFn()
    if (result.liveState === 'waiting_approval') {
      entry.task = {
        ...entry.task,
        status: 'waiting_approval',
        resultText: result.replyText || undefined,
        updatedAt: completedAt
      }
      await this.store.upsertTask(entry.task)
      this.onTaskUpdated?.({ ...entry.task })
      this.runtime?.updateLiveState(accountId, {
        liveState: 'waiting_approval',
        activeTaskId: undefined,
        queuedCount: this.accountQueues.get(accountId)?.length ?? 0
      })
      this.entriesById.delete(entry.task.id)
      this.notifyTaskFinalized(entry.task)
      return
    }

    if (!result.ok) {
      await this.failEntry(entry, result.error ?? 'Muse did not produce a valid reply')
      return
    }

    entry.task = {
      ...entry.task,
      status: 'completed',
      resultText: result.replyText,
      completedAt,
      updatedAt: completedAt
    }
    await this.store.upsertTask(entry.task)
    this.entriesById.delete(entry.task.id)
    this.runtime?.updateLiveState(accountId, {
      liveState: 'idle',
      activeTaskId: undefined,
      queuedCount: this.accountQueues.get(accountId)?.length ?? 0
    })
    this.notifyTaskFinalized(entry.task)
    await this.onTaskCompleted?.({ ...entry.task }, account)
  }

  private async executeEntry(accountId: string, entry: QueuedEntry): Promise<void> {
    // Re-verify account is still a healthy `team` account before execution.
    let account: MuseAccount
    try {
      account = assertTeamAccount(this.store.listAccounts(), accountId)
    } catch (err) {
      await this.failEntry(entry, err instanceof Error ? err.message : 'Account not found')
      return
    }

    if (!(await this.waitForStaggerWindow(accountId, entry))) return

    const startedAt = this.nowFn()
    entry.task = { ...entry.task, status: 'running', startedAt, updatedAt: startedAt }
    await this.store.upsertTask(entry.task)
    this.onTaskUpdated?.({ ...entry.task })
    this.runtime?.updateLiveState(accountId, {
      liveState: 'streaming',
      activeTaskId: entry.task.id,
      queuedCount: this.accountQueues.get(accountId)?.length ?? 0
    })

    try {
      const result = await this.bridge.sendPromptAndWait(
        accountId,
        entry.task.prompt,
        entry.timeoutMs
      )
      if (entry.abortController.signal.aborted) return
      await this.finalizePromptReply(accountId, account, entry, result)
    } catch (err) {
      if (entry.abortController.signal.aborted) return
      await this.failEntry(entry, err instanceof Error ? err.message : String(err))
    }
  }

  private async failEntry(entry: QueuedEntry, errorMessage: string): Promise<void> {
    const now = this.nowFn()
    entry.task = {
      ...entry.task,
      status: 'failed',
      error: errorMessage,
      completedAt: now,
      updatedAt: now
    }
    await this.store.upsertTask(entry.task)
    this.entriesById.delete(entry.task.id)
    if (entry.task.accountId) {
      this.runtime?.updateLiveState(entry.task.accountId, {
        liveState: 'idle',
        activeTaskId: undefined,
        queuedCount: this.accountQueues.get(entry.task.accountId)?.length ?? 0
      })
    }
    this.notifyTaskFinalized(entry.task)
  }

  /**
   * Compute randomized cross-account stagger delay (`staggerMinMs..staggerMaxMs`)
   * when dispatching to a different account closely after another account's dispatch.
   */
  private reserveCrossAccountStaggerDelay(accountId: string): number {
    const { staggerMinMs, staggerMaxMs } = this.store.getSettings().isolation
    const min = Math.max(0, staggerMinMs)
    const max = Math.max(min, staggerMaxMs)
    const now = this.nowFn()

    const hasRecentOtherDispatch =
      this.lastScheduledAccountId !== null &&
      this.lastScheduledAccountId !== accountId &&
      now < this.nextCrossAccountSlotAt

    const randomJitter = (): number => {
      if (max <= 0) return 0
      if (max === min) return min
      const r = Math.min(0.999999, Math.max(0, this.randomFn()))
      return Math.round(min + r * (max - min))
    }

    if (!hasRecentOtherDispatch) {
      const gap = randomJitter()
      this.lastScheduledAccountId = accountId
      this.nextCrossAccountSlotAt = now + gap
      return 0
    }

    const scheduledAt = this.nextCrossAccountSlotAt
    const delayMs = Math.max(0, scheduledAt - now)
    this.lastScheduledAccountId = accountId
    this.nextCrossAccountSlotAt = scheduledAt + randomJitter()
    return delayMs
  }

  private updateQueueRuntimeStats(accountId: string): void {
    this.runtime?.updateLiveState(accountId, {
      queuedCount: this.accountQueues.get(accountId)?.length ?? 0
    })
  }

  private notifyTaskFinalized(task: TaskRecord): void {
    const snapshot = { ...task }
    this.onTaskUpdated?.(snapshot)
    const set = this.waiters.get(task.id)
    if (!set) return
    this.waiters.delete(task.id)
    for (const cb of set) {
      cb(snapshot)
    }
  }
}
