import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AccountNotFoundError,
  UNIFORM_NOT_FOUND_MESSAGE,
  assertTeamAccount,
  canExposeInMcp,
  canInjectMuseBridge,
  canRecordMemory,
  filterStandaloneAccounts,
  filterTeamAccounts,
  filterTeamTasks,
  sanitizeRoomMembers,
  stripStandaloneFromRooms
} from '../../src/main/security/visibilityGuard'
import { AppStore, createDeterministicFingerprint } from '../../src/main/store/appStore'
import type { MuseAccount, Room, TaskRecord } from '@shared/types'

function makeAccount(
  id: string,
  visibility: 'team' | 'standalone',
  name = `Muse ${id}`
): MuseAccount {
  const now = Date.now()
  return {
    id,
    name,
    roleNote: visibility === 'team' ? 'Code review' : 'Private personal',
    visibility,
    pinned: false,
    proxySlotId: null,
    strictProxyOnly: true,
    fingerprint: createDeterministicFingerprint(id),
    health: 'active',
    createdAt: now,
    updatedAt: now
  }
}

describe('visibilityGuard (5-layer standalone airgap)', () => {
  const teamA = makeAccount('team-a', 'team', 'Architect Muse')
  const teamB = makeAccount('team-b', 'team', 'Research Muse')
  const solo = makeAccount('solo-1', 'standalone', 'Private Muse')
  const allAccounts = [teamA, teamB, solo]

  it('filters team vs standalone rosters cleanly', () => {
    expect(filterTeamAccounts(allAccounts).map((a) => a.id)).toEqual(['team-a', 'team-b'])
    expect(filterStandaloneAccounts(allAccounts).map((a) => a.id)).toEqual(['solo-1'])
  })

  it('returns identical uniform Account not found error for standalone and missing IDs (anti-enumeration)', () => {
    expect(assertTeamAccount(allAccounts, 'team-a').id).toBe('team-a')

    let standaloneErr: unknown
    let nonexistentErr: unknown
    try {
      assertTeamAccount(allAccounts, 'solo-1')
    } catch (err) {
      standaloneErr = err
    }
    try {
      assertTeamAccount(allAccounts, 'does-not-exist')
    } catch (err) {
      nonexistentErr = err
    }

    expect(standaloneErr).toBeInstanceOf(AccountNotFoundError)
    expect(nonexistentErr).toBeInstanceOf(AccountNotFoundError)
    expect((standaloneErr as Error).message).toBe(UNIFORM_NOT_FOUND_MESSAGE)
    expect((nonexistentErr as Error).message).toBe(UNIFORM_NOT_FOUND_MESSAGE)
    expect((standaloneErr as Error).message).toBe((nonexistentErr as Error).message)
  })

  it('disables bridge injection, memory recording, and MCP exposure for standalone accounts', () => {
    expect(canInjectMuseBridge(teamA)).toBe(true)
    expect(canRecordMemory(teamA)).toBe(true)
    expect(canExposeInMcp(teamA)).toBe(true)

    expect(canInjectMuseBridge(solo)).toBe(false)
    expect(canRecordMemory(solo)).toBe(false)
    expect(canExposeInMcp(solo)).toBe(false)
  })

  it('sanitizes room membership and strips standalone accounts from existing rooms', () => {
    expect(sanitizeRoomMembers(['team-a', 'solo-1', 'team-a', 'unknown', 'team-b'], allAccounts)).toEqual([
      'team-a',
      'team-b'
    ])

    const room: Room = {
      id: 'room-1',
      name: 'Design Review',
      mode: 'orchestrator_led',
      memberAccountIds: ['team-a', 'solo-1', 'team-b'],
      orchestratorEnabled: true,
      createdAt: 1,
      updatedAt: 1
    }
    const stripped = stripStandaloneFromRooms([room], allAccounts)
    expect(stripped.changed).toBe(true)
    expect(stripped.rooms[0]?.memberAccountIds).toEqual(['team-a', 'team-b'])
  })

  it('filters out tasks linked to standalone accounts', () => {
    const tasks: TaskRecord[] = [
      {
        id: 't1',
        source: 'orchestrator',
        accountId: null,
        title: 'Root orchestration',
        prompt: 'Coordinate',
        status: 'running',
        createdAt: 1,
        updatedAt: 1
      },
      {
        id: 't2',
        source: 'orchestrator',
        accountId: 'team-a',
        title: 'Team task',
        prompt: 'Review PR',
        status: 'completed',
        createdAt: 2,
        updatedAt: 2
      },
      {
        id: 't3',
        source: 'manual',
        accountId: 'solo-1',
        title: 'Should never leak',
        prompt: 'Secret',
        status: 'completed',
        createdAt: 3,
        updatedAt: 3
      }
    ]
    expect(filterTeamTasks(tasks, allAccounts).map((t) => t.id)).toEqual(['t1', 't2'])
  })
})

describe('AppStore defaults & standalone transition enforcement', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('persists confirmed defaults and automatically strips an account from rooms when switched to standalone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'museisle-store-'))
    tempDirs.push(dir)
    const store = new AppStore(dir)

    const settings = store.getSettings()
    expect(settings.mcp.routingPolicy).toBe('both')
    expect(settings.memory.manualObserverMode).toBe('off')
    expect(settings.isolation.warmPoolSize).toBe(4)
    expect(settings.isolation.staggerMinMs).toBe(3000)
    expect(settings.isolation.staggerMaxMs).toBe(12000)

    const accA = await store.createAccount({ name: 'Muse A', roleNote: 'Architect' })
    const accB = await store.createAccount({ name: 'Muse B', roleNote: 'Researcher' })
    const room = await store.createRoom({
      name: 'Core Squad',
      memberAccountIds: [accA.id, accB.id]
    })
    expect(room.memberAccountIds).toEqual([accA.id, accB.id])

    // Flipping accB to standalone must immediately remove accB from the persisted room
    await store.updateAccount(accB.id, { visibility: 'standalone' })
    const updatedRoom = store.getRoom(room.id)
    expect(updatedRoom?.memberAccountIds).toEqual([accA.id])
  })
})
