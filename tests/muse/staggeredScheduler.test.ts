import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MUSE_TEAM_BRIDGE_CHANNELS } from '@shared/ipc'
import type { MuseBridgeActivityEvent, TaskRecord } from '@shared/types'
import type {
  AccountRuntimeProvider,
  WebContentsLike
} from '../../src/main/isolation/views/runtimeProvider'
import { MuseBridge, type IpcMainLike } from '../../src/main/muse/museBridge'
import type { MuseReplyResult } from '../../src/main/muse/museSiteAdapter'
import {
  StaggeredTaskScheduler,
  type TaskExecutorLike
} from '../../src/main/muse/staggeredScheduler'
import {
  AccountNotFoundError,
  UNIFORM_NOT_FOUND_MESSAGE
} from '../../src/main/security/visibilityGuard'
import { AppStore } from '../../src/main/store/appStore'

const tempDirs: string[] = []
function makeStore(): AppStore {
  const dir = mkdtempSync(join(tmpdir(), 'museisle-sched-test-'))
  tempDirs.push(dir)
  return new AppStore(dir)
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function createMockIpcMain() {
  const handlers = new Map<
    string,
    Array<(event: { sender: { id: number } }, ...args: unknown[]) => void>
  >()

  const ipc: IpcMainLike = {
    on(channel, listener) {
      const list = handlers.get(channel) ?? []
      list.push(listener)
      handlers.set(channel, list)
    },
    removeListener(channel, listener) {
      const list = handlers.get(channel) ?? []
      handlers.set(
        channel,
        list.filter((fn) => fn !== listener)
      )
    }
  }

  const emit = (channel: string, senderId: number, ...args: unknown[]): void => {
    for (const fn of handlers.get(channel) ?? []) {
      fn({ sender: { id: senderId } }, ...args)
    }
  }

  return { ipc, emit }
}

describe('MuseBridge airgap & manual observer gating', () => {
  it('never injects adapter into standalone accounts and rejects inbound IPC from non-team WebContents', async () => {
    const store = makeStore()
    const teamAcc = await store.createAccount({ name: 'Team One', visibility: 'team' })
    const standaloneAcc = await store.createAccount({
      name: 'Private One',
      visibility: 'standalone'
    })

    const executedScripts: string[] = []
    const makeWc = (id: number): WebContentsLike => ({
      id,
      debugger: {
        isAttached: () => false,
        attach: () => undefined,
        detach: () => undefined,
        sendCommand: async () => ({})
      },
      isDestroyed: () => false,
      loadURL: async () => undefined,
      reload: () => undefined,
      getURL: () => 'https://muse.ai',
      getTitle: () => 'Muse',
      setUserAgent: () => undefined,
      openDevTools: () => undefined,
      close: () => undefined,
      executeJavaScript: async <T = unknown>(code: string) => {
        executedScripts.push(code)
        return undefined as T
      },
      send: () => undefined,
      setWindowOpenHandler: () => undefined,
      on: () => undefined
    })

    const liveUpdates: Array<{ accountId: string; patch: Record<string, unknown> }> = []
    const fakeRuntime = {
      updateLiveState: (accountId: string, patch: Record<string, unknown>) => {
        liveUpdates.push({ accountId, patch })
      },
      getAccountWebContents: () => undefined
    } as unknown as AccountRuntimeProvider

    const { ipc, emit } = createMockIpcMain()
    const activities: MuseBridgeActivityEvent[] = []
    const bridge = new MuseBridge({
      store,
      runtime: fakeRuntime,
      ipc,
      onActivity: (ev) => activities.push(ev)
    })
    bridge.start()

    const standaloneWc = makeWc(501)
    const teamWc = makeWc(502)

    // Standalone attach MUST be refused with zero executeJavaScript calls.
    expect(await bridge.attachTeamWebContents(standaloneAcc.id, standaloneWc)).toBe(false)
    expect(executedScripts).toHaveLength(0)

    // Inbound IPC from standalone WebContents is dropped silently.
    emit(MUSE_TEAM_BRIDGE_CHANNELS.reportState, standaloneWc.id, {
      liveState: 'streaming',
      sessionTitle: 'Secret'
    })
    expect(liveUpdates).toHaveLength(0)
    expect(activities).toHaveLength(0)

    // Team attach succeeds and injects adapter.
    expect(await bridge.attachTeamWebContents(teamAcc.id, teamWc)).toBe(true)
    expect(executedScripts).toHaveLength(1)

    // Manual observer defaults to 'off': manual activity IPC MUST be ignored.
    emit(MUSE_TEAM_BRIDGE_CHANNELS.reportManualActivity, teamWc.id, {
      sessionTitle: 'Manual Chat',
      summaryText: 'Hello',
      timestamp: Date.now()
    })
    expect(activities.filter((a) => a.kind === 'manual_activity')).toHaveLength(0)

    // Switching manualObserverMode to 'title_only' strips summaryText but records title.
    await store.updateMemorySettings({ manualObserverMode: 'title_only' })
    emit(MUSE_TEAM_BRIDGE_CHANNELS.reportManualActivity, teamWc.id, {
      sessionTitle: 'Architecture Review',
      summaryText: 'Detailed body that should not be stored in title_only mode',
      timestamp: Date.now()
    })
    const manualEvents = activities.filter((a) => a.kind === 'manual_activity')
    expect(manualEvents).toHaveLength(1)
    expect(manualEvents[0]!.sessionTitle).toBe('Architecture Review')
    expect(manualEvents[0]!.summaryText).toBeUndefined()

    // sendCommand against standalone throws uniform AccountNotFoundError('Account not found').
    await expect(bridge.sendCommand(standaloneAcc.id, 'get_state')).rejects.toThrowError(
      AccountNotFoundError
    )
    await expect(bridge.sendCommand('nonexistent-uuid', 'get_state')).rejects.toThrowError(
      UNIFORM_NOT_FOUND_MESSAGE
    )

    bridge.dispose()
  })
})

describe('StaggeredTaskScheduler: visibility airgap, serial queueing & anti-correlation stagger', () => {
  it('throws the exact uniform "Account not found" error for standalone and nonexistent IDs', async () => {
    const store = makeStore()
    const standalone = await store.createAccount({
      name: 'Private Vault',
      visibility: 'standalone'
    })

    const executor: TaskExecutorLike = {
      sendPromptAndWait: async () => ({ ok: true, replyText: 'ok', liveState: 'idle' })
    }
    const scheduler = new StaggeredTaskScheduler({ store, bridge: executor })

    let standaloneErr: unknown
    let missingErr: unknown
    try {
      await scheduler.enqueueTask({
        accountId: standalone.id,
        prompt: 'secret probe',
        source: 'mcp_direct'
      })
    } catch (err) {
      standaloneErr = err
    }
    try {
      await scheduler.enqueueTask({
        accountId: '00000000-0000-0000-0000-000000000000',
        prompt: 'missing probe',
        source: 'mcp_direct'
      })
    } catch (err) {
      missingErr = err
    }

    expect(standaloneErr).toBeInstanceOf(AccountNotFoundError)
    expect(missingErr).toBeInstanceOf(AccountNotFoundError)
    expect((standaloneErr as Error).message).toBe(UNIFORM_NOT_FOUND_MESSAGE)
    expect((missingErr as Error).message).toBe(UNIFORM_NOT_FOUND_MESSAGE)

    // listTasks filtering by standalone ID also throws uniform AccountNotFoundError.
    expect(() => scheduler.listTasks({ accountId: standalone.id })).toThrowError(
      UNIFORM_NOT_FOUND_MESSAGE
    )

    await scheduler.dispose()
  })

  it('enforces strict per-account serial execution (never overlaps tasks on the same Muse)', async () => {
    const store = makeStore()
    await store.updateSettings({
      isolation: { staggerMinMs: 0, staggerMaxMs: 0 } as never
    })
    const teamAcc = await store.createAccount({ name: 'Muse Serial', visibility: 'team' })

    let activeCount = 0
    let maxConcurrency = 0
    const order: string[] = []

    const executor: TaskExecutorLike = {
      async sendPromptAndWait(_accountId, prompt): Promise<MuseReplyResult> {
        activeCount += 1
        maxConcurrency = Math.max(maxConcurrency, activeCount)
        order.push(`start:${prompt}`)
        await new Promise((r) => setTimeout(r, 25))
        order.push(`end:${prompt}`)
        activeCount -= 1
        return { ok: true, replyText: `reply:${prompt}`, liveState: 'idle' }
      }
    }

    const completed: TaskRecord[] = []
    const scheduler = new StaggeredTaskScheduler({
      store,
      bridge: executor,
      onTaskCompleted: (task) => {
        completed.push(task)
      }
    })

    const t1 = await scheduler.enqueueTask({
      accountId: teamAcc.id,
      prompt: 'first',
      source: 'orchestrator'
    })
    const t2 = await scheduler.enqueueTask({
      accountId: teamAcc.id,
      prompt: 'second',
      source: 'orchestrator'
    })
    const t3 = await scheduler.enqueueTask({
      accountId: teamAcc.id,
      prompt: 'third',
      source: 'room',
      roomId: 'room_1'
    })

    const [r1, r2, r3] = await Promise.all([
      scheduler.waitForTask(t1.id),
      scheduler.waitForTask(t2.id),
      scheduler.waitForTask(t3.id)
    ])

    expect(maxConcurrency).toBe(1)
    expect(order).toEqual([
      'start:first',
      'end:first',
      'start:second',
      'end:second',
      'start:third',
      'end:third'
    ])
    expect(r1.status).toBe('completed')
    expect(r2.resultText).toBe('reply:second')
    expect(r3.resultText).toBe('reply:third')
    expect(completed).toHaveLength(3)
    expect(store.getTask(t2.id)?.status).toBe('completed')

    await scheduler.dispose()
  })

  it('applies randomized cross-account anti-correlation stagger delay within [staggerMinMs, staggerMaxMs]', async () => {
    const store = makeStore()
    await store.updateSettings({
      isolation: { staggerMinMs: 3000, staggerMaxMs: 12000 } as never
    })
    const accA = await store.createAccount({ name: 'Muse Alpha', visibility: 'team' })
    const accB = await store.createAccount({ name: 'Muse Beta', visibility: 'team' })
    const accC = await store.createAccount({ name: 'Muse Gamma', visibility: 'team' })

    const sleepCalls: number[] = []
    const now = 1_700_000_000_000

    const executor: TaskExecutorLike = {
      async sendPromptAndWait(_accountId, prompt): Promise<MuseReplyResult> {
        return { ok: true, replyText: `done:${prompt}`, liveState: 'idle' }
      }
    }

    const scheduler = new StaggeredTaskScheduler({
      store,
      bridge: executor,
      nowFn: () => now,
      randomFn: () => 0.5, // midpoint of [3000, 12000] = 7500ms
      sleepFn: async (ms) => {
        sleepCalls.push(ms)
      }
    })

    const tA = await scheduler.enqueueTask({
      accountId: accA.id,
      prompt: 'task A',
      source: 'room'
    })
    const tB = await scheduler.enqueueTask({
      accountId: accB.id,
      prompt: 'task B',
      source: 'room'
    })
    const tC = await scheduler.enqueueTask({
      accountId: accC.id,
      prompt: 'task C',
      source: 'room'
    })

    const [rA, rB, rC] = await Promise.all([
      scheduler.waitForTask(tA.id),
      scheduler.waitForTask(tB.id),
      scheduler.waitForTask(tC.id)
    ])

    // First account starts immediately (0ms stagger); second waits 7500ms; third waits 15000ms.
    expect(rA.staggerDelayMs).toBeUndefined()
    expect(rB.staggerDelayMs).toBe(7500)
    expect(rC.staggerDelayMs).toBe(15000)
    expect(sleepCalls).toEqual([7500, 15000])

    await scheduler.dispose()
  })

  it('supports cancelling a queued task cleanly', async () => {
    const store = makeStore()
    await store.updateSettings({
      isolation: { staggerMinMs: 0, staggerMaxMs: 0 } as never
    })
    const acc = await store.createAccount({ name: 'Muse Cancel', visibility: 'team' })

    let releaseFirst!: () => void
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })

    const executor: TaskExecutorLike = {
      async sendPromptAndWait(_accountId, prompt): Promise<MuseReplyResult> {
        if (prompt === 'long-running') {
          await firstBlocked
        }
        return { ok: true, replyText: prompt, liveState: 'idle' }
      }
    }

    const scheduler = new StaggeredTaskScheduler({ store, bridge: executor })
    const t1 = await scheduler.enqueueTask({
      accountId: acc.id,
      prompt: 'long-running',
      source: 'orchestrator'
    })
    const t2 = await scheduler.enqueueTask({
      accountId: acc.id,
      prompt: 'cancel-me',
      source: 'orchestrator'
    })

    const cancelled = await scheduler.cancelTask(t2.id)
    expect(cancelled?.status).toBe('cancelled')

    releaseFirst()
    const r1 = await scheduler.waitForTask(t1.id)
    expect(r1.status).toBe('completed')
    expect(store.getTask(t2.id)?.status).toBe('cancelled')

    await scheduler.dispose()
  })
})
