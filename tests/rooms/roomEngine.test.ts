import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RoomMessage, TaskRecord } from '@shared/types'
import { MemoryStore } from '../../src/main/memory/memoryStore'
import type {
  MuseDispatcherPort,
  MuseDispatchInput,
  MuseLiveStateView
} from '../../src/main/orchestrator/dispatcherPort'
import type {
  OrchestratorEngine,
  RunDelegatedGoalResult
} from '../../src/main/orchestrator/orchestratorEngine'
import { parseRoomMentions, RoomEngine } from '../../src/main/rooms/roomEngine'
import { AppStore } from '../../src/main/store/appStore'

class StubDispatcher implements MuseDispatcherPort {
  readonly dispatches: MuseDispatchInput[] = []
  private readonly tasks = new Map<string, TaskRecord>()

  async dispatchToMuse(input: MuseDispatchInput): Promise<TaskRecord> {
    this.dispatches.push(input)
    const now = Date.now()
    const task: TaskRecord = {
      id: `rtask_${this.dispatches.length}`,
      source: input.source,
      accountId: input.accountId,
      roomId: input.roomId,
      title: input.title ?? input.prompt.slice(0, 50),
      prompt: input.prompt,
      status: 'completed',
      resultText: `Reply from ${input.accountId}: ${input.prompt}`,
      createdAt: now,
      completedAt: now,
      updatedAt: now
    }
    this.tasks.set(task.id, task)
    return task
  }

  async waitForTask(taskId: string): Promise<TaskRecord> {
    const t = this.tasks.get(taskId)
    if (!t) throw new Error(`Missing task ${taskId}`)
    return t
  }

  getTask(taskId: string): TaskRecord | undefined {
    return this.tasks.get(taskId)
  }

  async cancelTask(): Promise<TaskRecord | null> {
    return null
  }

  getLiveStates(): Record<string, MuseLiveStateView> {
    return {}
  }
}

describe('RoomEngine', () => {
  let tempDir: string
  let appStore: AppStore
  let memoryStore: MemoryStore
  let dispatcher: StubDispatcher

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'museisle-room-test-'))
    appStore = new AppStore(tempDir)
    memoryStore = new MemoryStore(tempDir)
    dispatcher = new StubDispatcher()
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('dispatches @mentions and @all in manual_mention mode and records replies into room & memory', async () => {
    const architect = await appStore.createAccount({
      name: 'Architect',
      roleNote: 'System design',
      visibility: 'team'
    })
    const researcher = await appStore.createAccount({
      name: 'Researcher',
      roleNote: 'Paper & market research',
      visibility: 'team'
    })
    const standalone = await appStore.createAccount({
      name: 'PrivateOne',
      roleNote: 'Secret',
      visibility: 'standalone'
    })

    const stubOrch = {} as OrchestratorEngine
    const posted: RoomMessage[] = []
    const roomEngine = new RoomEngine({
      appStore,
      orchestratorEngine: stubOrch,
      dispatcher,
      memoryStore,
      onRoomMessage: (m) => posted.push(m)
    })

    // Standalone account is stripped automatically at room creation
    const room = await roomEngine.createRoom({
      name: 'Design Council',
      mode: 'manual_mention',
      memberAccountIds: [architect.id, researcher.id, standalone.id],
      orchestratorEnabled: false
    })
    expect(room.memberAccountIds).toEqual([architect.id, researcher.id])

    // Single @mention
    const res1 = await roomEngine.sendMessage(room.id, '@Architect Review the caching layer')
    expect(res1.taskIds).toHaveLength(1)
    expect(dispatcher.dispatches[0]!.accountId).toBe(architect.id)
    expect(dispatcher.dispatches[0]!.prompt).toBe('Review the caching layer')
    expect(res1.replies).toHaveLength(1)
    expect(res1.replies[0]!.role).toBe('muse')
    expect(res1.replies[0]!.authorName).toBe('Architect')

    // @all mention dispatches to both team members
    const res2 = await roomEngine.sendMessage(room.id, '@all Compare SQLite vs JSON')
    expect(res2.taskIds).toHaveLength(2)
    expect(res2.replies).toHaveLength(2)
    expect(posted.length).toBeGreaterThanOrEqual(5)
    expect(memoryStore.listDiaries().length).toBe(1)

    // parseRoomMentions handles @PrivateOne (not a member) -> empty
    const parsed = parseRoomMentions('@PrivateOne hello', [architect, researcher])
    expect(parsed.mentioned).toHaveLength(0)
  })

  it('runs orchestrator_led mode via OrchestratorEngine and posts Muse bubbles + synthesis', async () => {
    const analyst = await appStore.createAccount({
      name: 'Analyst',
      roleNote: 'Data analysis',
      visibility: 'team'
    })

    let capturedAllowedIds: readonly string[] | undefined
    const fakeOrch = {
      runDelegatedGoal: async (
        _goal: string,
        opts?: { allowedAccountIds?: readonly string[]; roomId?: string }
      ): Promise<RunDelegatedGoalResult> => {
        capturedAllowedIds = opts?.allowedAccountIds
        const task = await dispatcher.dispatchToMuse({
          accountId: analyst.id,
          prompt: 'Run cohort metrics',
          source: 'room',
          roomId: opts?.roomId
        })
        return {
          message: {
            id: 'orch_1',
            sessionId: `room:${opts?.roomId}`,
            role: 'assistant',
            content: 'Final Room Synthesis: Retention rose by 12%.',
            dispatchedTaskIds: [task.id],
            createdAt: Date.now()
          },
          dispatchedTaskIds: [task.id],
          iterations: 2
        }
      }
    } as unknown as OrchestratorEngine

    const roomEngine = new RoomEngine({
      appStore,
      orchestratorEngine: fakeOrch,
      dispatcher,
      memoryStore
    })

    const room = await roomEngine.createRoom({
      name: 'Strategy Room',
      mode: 'orchestrator_led',
      memberAccountIds: [analyst.id],
      orchestratorEnabled: true
    })

    const result = await roomEngine.sendMessage(room.id, 'Analyze Q4 retention trends')
    expect(capturedAllowedIds).toEqual([analyst.id])
    expect(result.taskIds).toEqual(['rtask_1'])
    expect(result.replies.some((r) => r.role === 'muse' && r.authorId === analyst.id)).toBe(true)
    expect(
      result.replies.some(
        (r) => r.role === 'orchestrator' && r.content.includes('Retention rose by 12%')
      )
    ).toBe(true)
  })

  it('immediately strips an account from all rooms when flipped to standalone', async () => {
    const teamA = await appStore.createAccount({ name: 'TeamA', visibility: 'team' })
    const teamB = await appStore.createAccount({ name: 'TeamB', visibility: 'team' })

    const roomEngine = new RoomEngine({
      appStore,
      orchestratorEngine: {} as OrchestratorEngine,
      dispatcher,
      memoryStore
    })

    const r1 = await roomEngine.createRoom({
      name: 'Room 1',
      memberAccountIds: [teamA.id, teamB.id]
    })
    const r2 = await roomEngine.createRoom({
      name: 'Room 2',
      memberAccountIds: [teamA.id]
    })

    expect(r1.memberAccountIds).toEqual([teamA.id, teamB.id])
    expect(r2.memberAccountIds).toEqual([teamA.id])

    await appStore.updateAccount(teamA.id, { visibility: 'standalone' })
    await roomEngine.handleAccountVisibilityChanged(teamA.id, 'standalone')

    expect(roomEngine.getRoom(r1.id)?.memberAccountIds).toEqual([teamB.id])
    expect(roomEngine.getRoom(r2.id)?.memberAccountIds).toEqual([])
  })
})
