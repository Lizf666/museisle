import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type {
  MemorySettings,
  MuseAccount,
  MuseBridgeActivityEvent,
  TaskRecord
} from '@shared/types'
import { createDeterministicFingerprint } from '../../src/main/store/appStore'
import { MemoryStore } from '../../src/main/memory/memoryStore'
import { DiarySummarizer } from '../../src/main/memory/diarySummarizer'
import type { OpenAiCompatClient } from '../../src/main/orchestrator/openaiClient'

function makeAccount(overrides: Partial<MuseAccount> & { id: string; name: string }): MuseAccount {
  const now = Date.now()
  return {
    roleNote: 'General research',
    visibility: 'team',
    pinned: false,
    proxySlotId: null,
    strictProxyOnly: true,
    fingerprint: createDeterministicFingerprint(overrides.id),
    health: 'active',
    createdAt: now,
    updatedAt: now,
    ...overrides
  }
}

function makeTask(overrides: Partial<TaskRecord> & { id: string; accountId: string }): TaskRecord {
  const now = Date.now()
  return {
    source: 'orchestrator',
    title: 'Analyze architecture',
    prompt: 'Analyze the architecture and report risks',
    status: 'completed',
    resultText: 'Identified 3 key risks in proxy isolation.',
    createdAt: now,
    completedAt: now,
    updatedAt: now,
    ...overrides
  }
}

describe('MemoryStore & DiarySummarizer', () => {
  let tempDir: string
  let store: MemoryStore

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'museisle-mem-test-'))
    store = new MemoryStore(tempDir)
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('records Track A dispatched tasks for team accounts into daily diary and rolling 20-item muse archive', () => {
    const teamAcc = makeAccount({
      id: 'muse_alpha',
      name: 'Muse Architect',
      roleNote: 'Code review and system architecture',
      visibility: 'team'
    })

    const fixedTime = new Date(2026, 11, 22, 14, 30, 0).getTime()
    for (let i = 1; i <= 23; i++) {
      const recorded = store.recordDispatchedTask(
        makeTask({
          id: `task_${i}`,
          accountId: teamAcc.id,
          title: `Task #${i}`,
          resultText: `Completed deliverable #${i}`,
          completedAt: fixedTime + i * 1000,
          updatedAt: fixedTime + i * 1000
        }),
        teamAcc
      )
      expect(recorded).toBe(true)
    }

    const diary = store.readDiary('2026-12-22')
    expect(diary).toContain('Task #1')
    expect(diary).toContain('Task #23')
    expect(diary).toContain('Muse Architect')

    const archive = store.readMuseArchive(teamAcc.id, [teamAcc])
    expect(archive).toContain('Code review and system architecture')
    // Rolling window retains only last 20 entries (Task #4 .. Task #23)
    expect(archive).not.toContain('Task #1 ')
    expect(archive).not.toContain('Task #3 ')
    expect(archive).toContain('Task #4')
    expect(archive).toContain('Task #23')
  })

  it('strictly refuses all Track A and Track B writes for standalone accounts (zero files created)', () => {
    const standalone = makeAccount({
      id: 'muse_secret',
      name: 'Private Muse',
      visibility: 'standalone'
    })

    const taskRecorded = store.recordDispatchedTask(
      makeTask({ id: 'task_secret', accountId: standalone.id }),
      standalone
    )
    expect(taskRecorded).toBe(false)

    const summarySettings: MemorySettings = {
      manualObserverMode: 'summary',
      observerDebounceMs: 15000,
      autoDailySummary: true,
      contextTokenBudget: 2500
    }
    const manualEvent: MuseBridgeActivityEvent = {
      accountId: standalone.id,
      kind: 'manual_activity',
      sessionTitle: 'Private diary note',
      summaryText: 'Top secret personal thoughts',
      timestamp: Date.now()
    }
    expect(store.recordManualActivity(manualEvent, standalone, summarySettings)).toBe(false)
    expect(store.appendCoreMemory('Private secret', { account: standalone })).toBe(false)

    // Verify no archive or diary files were created
    expect(existsSync(store.getMuseArchivePath(standalone.id))).toBe(false)
    expect(store.listDiaries()).toHaveLength(0)
  })

  it('Track B manual observer defaults to off (strict no-op) and honors title_only vs summary for team accounts', () => {
    const teamAcc = makeAccount({
      id: 'muse_research',
      name: 'Muse Research',
      visibility: 'team'
    })
    const ts = new Date(2026, 11, 22, 10, 15, 0).getTime()
    const event: MuseBridgeActivityEvent = {
      accountId: teamAcc.id,
      kind: 'manual_activity',
      sessionTitle: 'Fingerprint Comparison',
      summaryText: 'Compared WebRTC and CDP overrides across browsers',
      timestamp: ts
    }

    const offSettings: MemorySettings = {
      manualObserverMode: 'off',
      observerDebounceMs: 15000,
      autoDailySummary: true,
      contextTokenBudget: 2500
    }
    expect(store.recordManualActivity(event, teamAcc, offSettings)).toBe(false)
    expect(store.readDiary('2026-12-22')).toBe('')

    const titleOnlySettings: MemorySettings = { ...offSettings, manualObserverMode: 'title_only' }
    expect(store.recordManualActivity(event, teamAcc, titleOnlySettings)).toBe(true)
    const diaryTitleOnly = store.readDiary('2026-12-22')
    expect(diaryTitleOnly).toContain('Fingerprint Comparison')
    expect(diaryTitleOnly).not.toContain('Compared WebRTC')

    const summarySettings: MemorySettings = { ...offSettings, manualObserverMode: 'summary' }
    expect(store.recordManualActivity(event, teamAcc, summarySettings)).toBe(true)
    const diarySummary = store.readDiary('2026-12-22')
    expect(diarySummary).toContain('Compared WebRTC and CDP overrides')
  })

  it('purges all memory files and tagged entries when an account switches team -> standalone', () => {
    const alpha = makeAccount({ id: 'muse_a', name: 'Alpha', visibility: 'team' })
    const beta = makeAccount({ id: 'muse_b', name: 'Beta', visibility: 'team' })
    const ts = new Date(2026, 11, 22, 11, 0, 0).getTime()

    store.recordDispatchedTask(
      makeTask({
        id: 't1',
        accountId: alpha.id,
        title: 'Alpha confidential work',
        completedAt: ts,
        updatedAt: ts
      }),
      alpha
    )
    store.recordDispatchedTask(
      makeTask({
        id: 't2',
        accountId: beta.id,
        title: 'Beta public work',
        completedAt: ts,
        updatedAt: ts
      }),
      beta
    )
    store.appendCoreMemory('Alpha prefers concise bullet points', { account: alpha })
    store.appendCoreMemory('Beta excels at deep research', { account: beta })

    expect(existsSync(store.getMuseArchivePath(alpha.id))).toBe(true)

    const purge = store.purgeAccountMemory(alpha.id)
    expect(purge.deletedArchive).toBe(true)
    expect(purge.removedEntries).toBeGreaterThanOrEqual(3)
    expect(existsSync(store.getMuseArchivePath(alpha.id))).toBe(false)

    const diary = store.readDiary('2026-12-22')
    expect(diary).not.toContain('Alpha confidential work')
    expect(diary).toContain('Beta public work')

    const core = store.readCoreMemory()
    expect(core).not.toContain('Alpha prefers concise')
    expect(core).toContain('Beta excels at deep research')
  })

  it('searches across MEMORY.md, team muses, and diaries via BM25 while excluding standalone files', () => {
    const teamA = makeAccount({ id: 'muse_team_1', name: 'Team One', visibility: 'team' })
    const hidden = makeAccount({ id: 'muse_hidden_1', name: 'Hidden', visibility: 'team' })
    const ts = new Date(2026, 11, 22, 15, 0, 0).getTime()

    store.recordDispatchedTask(
      makeTask({
        id: 't_team',
        accountId: teamA.id,
        title: 'Kubernetes deployment checklist',
        resultText: 'Verified canary rollout and helm values',
        completedAt: ts,
        updatedAt: ts
      }),
      teamA
    )
    store.recordDispatchedTask(
      makeTask({
        id: 't_hidden',
        accountId: hidden.id,
        title: 'Kubernetes private secret cluster',
        resultText: 'Hidden cluster credentials audit',
        completedAt: ts,
        updatedAt: ts
      }),
      hidden
    )

    // Now simulate `hidden` flipping to standalone (without purge yet)
    const flippedHidden: MuseAccount = { ...hidden, visibility: 'standalone' }
    const hits = store.searchMemory('Kubernetes', { accounts: [teamA, flippedHidden] })
    expect(hits.length).toBeGreaterThan(0)
    expect(hits.every((h) => h.accountId !== flippedHidden.id)).toBe(true)
    expect(hits.every((h) => !h.snippet.includes('private secret cluster'))).toBe(true)
  })

  it('builds budgeted Orchestrator context containing only team accounts and summarizes daily diaries', async () => {
    const teamAcc = makeAccount({
      id: 'muse_ctx',
      name: 'Muse Ops',
      roleNote: 'Infrastructure & CI specialist',
      visibility: 'team'
    })
    const standaloneAcc = makeAccount({
      id: 'muse_priv',
      name: 'Private Ghost',
      roleNote: 'Should never appear',
      visibility: 'standalone'
    })

    const today = new Date(2026, 11, 22, 16, 0, 0)
    store.recordDispatchedTask(
      makeTask({
        id: 't_ops',
        accountId: teamAcc.id,
        title: 'Audit CI pipeline',
        resultText: 'Reduced build time by 40%',
        completedAt: today.getTime(),
        updatedAt: today.getTime()
      }),
      teamAcc
    )

    const ctx = store.buildOrchestratorContext(
      [teamAcc, standaloneAcc],
      {
        [teamAcc.id]: { accountId: teamAcc.id, liveState: 'idle', queuedCount: 0 }
      },
      { tokenBudget: 2500, now: today }
    )
    expect(ctx).toContain('Visible Team Muses (1)')
    expect(ctx).toContain('Muse Ops')
    expect(ctx).toContain('Infrastructure & CI specialist')
    expect(ctx).not.toContain('Private Ghost')
    expect(ctx).not.toContain('Should never appear')

    // Test DiarySummarizer with stubbed OpenAiCompatClient
    const fakeClient = {
      chatCompletion: async () => ({
        content: [
          '### Summary',
          '- Muse Ops audited the CI pipeline and cut build duration by 40%.',
          '',
          '### Memory Candidates',
          '- Muse Ops is strong at CI/CD optimization.'
        ].join('\n'),
        toolCalls: [],
        finishReason: 'stop'
      })
    } as unknown as OpenAiCompatClient

    const summarizer = new DiarySummarizer(store, () => fakeClient)
    const summaryRes = await summarizer.summarizeDate('2026-12-22', {
      appendMemoryHighlights: true
    })
    expect(summaryRes.summary).toContain('cut build duration by 40%')
    expect(summaryRes.memoryCandidates).toEqual(['Muse Ops is strong at CI/CD optimization.'])
    expect(store.readDiary('2026-12-22')).toContain('## Daily Summary')
    expect(store.readCoreMemory()).toContain('Muse Ops is strong at CI/CD optimization.')
  })
})
