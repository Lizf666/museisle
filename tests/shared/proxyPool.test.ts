import { describe, expect, it } from 'vitest'
import { detectExitIpCollision, getAccountIpUsage, getSlotIpUsage } from '@shared/proxyIpUsage'
import {
  assignSpecificPoolSlot,
  clampMaxAccountsPerProxy,
  createMutex,
  DEFAULT_PROXY_POOL_ID,
  getSlotAssignedAccountIds,
  pickBestSlotInPool,
  planPoolAssignment,
  quarantinePoolSlot,
  releasePoolSlot,
  unquarantinePoolSlot,
  type PoolSlotLike
} from '@shared/proxyPool'
import {
  buildProxyUrl,
  normalizeProxyUrl,
  parseProxyLine,
  proxyEndpointIdentity,
  remoteDnsProxyUrl,
  requireValidProxyUrl,
  resolveChainedRelayUrl,
  undiciProxyUrl
} from '@shared/proxyUrl'

function makeSlot(id: string, overrides: Partial<PoolSlotLike> = {}): PoolSlotLike {
  return {
    id,
    status: 'available',
    ...overrides
  }
}

describe('proxyPool (unlimited default, optional cap locking, quarantine, exit-IP tracking)', () => {
  it('assigns slots strictly 1:1 when maxAccountsPerProxy=1 and never shares proxies when pool is exhausted', () => {
    const pool = [makeSlot('px1'), makeSlot('px2')]
    const plan = planPoolAssignment(pool, ['acc-a', 'acc-b', 'acc-c'], undefined, {
      maxAccountsPerProxy: 1
    })

    expect(plan.assigned).toHaveLength(2)
    expect(plan.assigned.map((a) => [a.accountId, a.slot.id])).toEqual([
      ['acc-a', 'px1'],
      ['acc-b', 'px2']
    ])
    expect(plan.unassignedAccountIds).toEqual(['acc-c'])
    expect(plan.pool[0]?.status).toBe('assigned')
    expect(plan.pool[1]?.status).toBe('assigned')
  })

  it('defaults to unlimited accounts per proxy with least-loaded distribution across healthy slots', () => {
    const pool = [makeSlot('px1'), makeSlot('px2')]
    const plan = planPoolAssignment(pool, ['acc-1', 'acc-2', 'acc-3', 'acc-4', 'acc-5'])

    expect(plan.assigned).toHaveLength(5)
    expect(plan.unassignedAccountIds).toEqual([])
    expect(plan.pool[0]?.assignedAccountIds).toEqual(['acc-1', 'acc-3', 'acc-5'])
    expect(plan.pool[1]?.assignedAccountIds).toEqual(['acc-2', 'acc-4'])
  })

  it('never assigns quarantined or error slots during auto-assignment', () => {
    const pool = [
      makeSlot('px1', { status: 'quarantined', quarantinedReason: 'Account banned' }),
      makeSlot('px2', { status: 'error' }),
      makeSlot('px3', { status: 'available' })
    ]
    const strictPlan = planPoolAssignment(pool, ['acc-a', 'acc-b'], undefined, {
      maxAccountsPerProxy: 1
    })

    expect(strictPlan.assigned).toHaveLength(1)
    expect(strictPlan.assigned[0]).toMatchObject({ accountId: 'acc-a', slot: { id: 'px3' } })
    expect(strictPlan.unassignedAccountIds).toEqual(['acc-b'])
    expect(strictPlan.pool[0]?.status).toBe('quarantined')
    expect(strictPlan.pool[0]?.assignedAccountId).toBeUndefined()

    // In default unlimited mode, both accounts land on the single healthy slot, never on quarantined/error slots.
    const unlimitedPlan = planPoolAssignment(pool, ['acc-a', 'acc-b'])
    expect(unlimitedPlan.assigned.map((a) => [a.accountId, a.slot.id])).toEqual([
      ['acc-a', 'px3'],
      ['acc-b', 'px3']
    ])
    expect(unlimitedPlan.pool[0]?.status).toBe('quarantined')
    expect(unlimitedPlan.pool[1]?.status).toBe('error')
  })

  it('picks the oldest node first when none has been tested yet', () => {
    const newestFirst = [
      makeSlot('new', { createdAt: 300 }),
      makeSlot('mid', { createdAt: 200 }),
      makeSlot('old', { createdAt: 100 })
    ]
    expect(pickBestSlotInPool(newestFirst, DEFAULT_PROXY_POOL_ID)?.id).toBe('old')

    const oneTested = [...newestFirst, makeSlot('tested', { createdAt: 400, lastLatencyMs: 90 })]
    expect(pickBestSlotInPool(oneTested, DEFAULT_PROXY_POOL_ID)?.id).toBe('tested')
  })

  it('preserves existing assignments and frees slots of removed accounts unless kept', () => {
    const pool = [
      makeSlot('px1', { status: 'assigned', assignedAccountId: 'acc-a' }),
      makeSlot('px2', { status: 'assigned', assignedAccountId: 'acc-gone' }),
      makeSlot('px3', { status: 'assigned', assignedAccountId: 'acc-inflight' })
    ]
    const plan = planPoolAssignment(pool, ['acc-a', 'acc-new'], (id) => id === 'acc-inflight')

    expect(plan.assigned.map((a) => [a.accountId, a.slot.id])).toEqual([
      ['acc-a', 'px1'],
      ['acc-new', 'px2']
    ])
    expect(plan.pool.find((s) => s.id === 'px3')?.assignedAccountId).toBe('acc-inflight')
  })

  it('enforces exclusive 1:1 binding when maxAccountsPerProxy=1 and always rejects quarantined slots', () => {
    const pool = [
      makeSlot('px1', { status: 'assigned', assignedAccountId: 'acc-a' }),
      makeSlot('px2', { status: 'available' }),
      makeSlot('px3', { status: 'quarantined' })
    ]

    expect(() => assignSpecificPoolSlot(pool, 'px1', 'acc-b', { maxAccountsPerProxy: 1 })).toThrow(
      /exclusively locked/i
    )
    expect(() => assignSpecificPoolSlot(pool, 'px3', 'acc-b')).toThrow(/quarantined/i)

    // Default unlimited mode allows sharing px1 cleanly across accounts.
    const shared = assignSpecificPoolSlot(pool, 'px1', 'acc-b')
    expect(shared.slot.assignedAccountIds).toEqual(['acc-a', 'acc-b'])

    // Rebinding acc-a from px1 to px2 releases px1 atomically
    const moved = assignSpecificPoolSlot(pool, 'px2', 'acc-a', { maxAccountsPerProxy: 1 })
    expect(moved.slot.id).toBe('px2')
    expect(moved.pool.find((s) => s.id === 'px1')?.status).toBe('available')
    expect(moved.pool.find((s) => s.id === 'px1')?.assignedAccountId).toBeUndefined()
    expect(moved.pool.find((s) => s.id === 'px2')?.assignedAccountId).toBe('acc-a')
  })

  it('quarantines and unquarantines proxy slots cleanly', () => {
    const pool = [makeSlot('px1', { status: 'assigned', assignedAccountId: 'acc-a' })]
    const q = quarantinePoolSlot(pool, 'px1', 'Checkpoint triggered', 12345)
    expect(q.quarantinedSlot).toMatchObject({
      id: 'px1',
      status: 'quarantined',
      assignedAccountId: undefined,
      quarantinedAt: 12345,
      quarantinedReason: 'Checkpoint triggered'
    })

    // releasePoolSlot must never clear quarantine
    const afterRelease = releasePoolSlot(q.pool, 'acc-a')
    expect(afterRelease[0]?.status).toBe('quarantined')

    const u = unquarantinePoolSlot(q.pool, 'px1')
    expect(u.restoredSlot).toMatchObject({
      id: 'px1',
      status: 'available',
      assignedAccountId: undefined,
      quarantinedAt: undefined,
      quarantinedReason: undefined
    })
  })

  it('always blocks host direct-IP leaks, allows unlimited sharing by default with live count, and blocks when cap=1', () => {
    const directMatch = detectExitIpCollision({
      accountId: 'acc-a',
      exitIp: '203.0.113.10',
      directExitIp: '203.0.113.10',
      otherAccounts: []
    })
    expect(directMatch.ok).toBe(false)
    expect(directMatch.reason).toBe('matches_direct_ip')

    // Default unlimited mode (0): allows same exit IP across accounts & reports exact shared count/names
    const unlimitedShared = detectExitIpCollision({
      accountId: 'acc-b',
      proxySlotId: 'px2',
      exitIp: '198.51.100.7',
      directExitIp: '203.0.113.10',
      otherAccounts: [
        { accountId: 'acc-a', accountName: 'Muse A', exitIp: '198.51.100.7', proxySlotId: 'px1' },
        { accountId: 'acc-b', accountName: 'Muse B', exitIp: '198.51.100.7', proxySlotId: 'px2' }
      ]
    })
    expect(unlimitedShared.ok).toBe(true)
    expect(unlimitedShared.sharedAccountCount).toBe(2)
    expect(unlimitedShared.sharedAccountNames).toEqual(['Muse A'])

    // Explicit cap=1 still blocks peer collision
    const peerCollision = detectExitIpCollision({
      accountId: 'acc-b',
      exitIp: '198.51.100.7',
      directExitIp: '203.0.113.10',
      maxAccountsPerProxy: 1,
      otherAccounts: [
        { accountId: 'acc-a', accountName: 'Muse A', exitIp: '198.51.100.7' },
        { accountId: 'acc-b', accountName: 'Muse B', exitIp: '198.51.100.7' }
      ]
    })
    expect(peerCollision.ok).toBe(false)
    expect(peerCollision.reason).toBe('collides_with_account')
    expect(peerCollision.collidingAccountId).toBe('acc-a')
    expect(peerCollision.sharedAccountCount).toBe(2)

    const clean = detectExitIpCollision({
      accountId: 'acc-b',
      exitIp: '198.51.100.8',
      directExitIp: '203.0.113.10',
      maxAccountsPerProxy: 1,
      otherAccounts: [{ accountId: 'acc-a', accountName: 'Muse A', exitIp: '198.51.100.7' }]
    })
    expect(clean.ok).toBe(true)
    expect(clean.sharedAccountCount).toBe(1)
  })

  it('clamps maxAccountsPerProxy to 0 (unlimited) or 1..3 and normalizes legacy + multi assigned IDs', () => {
    expect(clampMaxAccountsPerProxy(undefined)).toBe(0)
    expect(clampMaxAccountsPerProxy(0)).toBe(0)
    expect(clampMaxAccountsPerProxy(-5)).toBe(0)
    expect(clampMaxAccountsPerProxy(1)).toBe(1)
    expect(clampMaxAccountsPerProxy(2)).toBe(2)
    expect(clampMaxAccountsPerProxy(99)).toBe(3)
    expect(
      getSlotAssignedAccountIds({
        assignedAccountId: 'acc-1',
        assignedAccountIds: ['acc-1', 'acc-2', 'acc-2']
      })
    ).toEqual(['acc-1', 'acc-2'])
  })

  it('computes live per-IP account counts across both same-slot and cross-slot bindings', () => {
    const proxies = [
      makeSlot('px1', {
        status: 'assigned',
        lastExitIp: '203.0.113.77',
        assignedAccountIds: ['a1', 'a2']
      }),
      makeSlot('px2', {
        status: 'assigned',
        lastExitIp: '203.0.113.77',
        assignedAccountIds: ['a3']
      }),
      makeSlot('px3', {
        status: 'assigned',
        lastExitIp: '198.51.100.9',
        assignedAccountIds: ['a4']
      })
    ]
    const accounts = [
      { id: 'a1', name: 'Muse 1', proxySlotId: 'px1', lastVerifiedExitIp: '203.0.113.77' },
      { id: 'a2', name: 'Muse 2', proxySlotId: 'px1' },
      { id: 'a3', name: 'Muse 3', proxySlotId: 'px2', lastVerifiedExitIp: '203.0.113.77' },
      { id: 'a4', name: 'Muse 4', proxySlotId: 'px3', lastVerifiedExitIp: '198.51.100.9' }
    ]

    const acc1Usage = getAccountIpUsage(accounts[0]!, accounts, proxies)
    expect(acc1Usage.exitIp).toBe('203.0.113.77')
    expect(acc1Usage.count).toBe(3)
    expect(acc1Usage.accountNames).toEqual(['Muse 1', 'Muse 2', 'Muse 3'])
    expect(acc1Usage.peerNames).toEqual(['Muse 2', 'Muse 3'])

    const slot1Usage = getSlotIpUsage(proxies[0]!, accounts, proxies)
    expect(slot1Usage.count).toBe(3)
    expect(slot1Usage.slotBoundCount).toBe(2)
    expect(slot1Usage.crossSlotCount).toBe(1)

    const acc4Usage = getAccountIpUsage(accounts[3]!, accounts, proxies)
    expect(acc4Usage.count).toBe(1)
    expect(acc4Usage.peerNames).toEqual([])
  })

  it('supports up to 3 accounts per proxy with least-loaded balancing and enforces cap', () => {
    const pool = [makeSlot('px1'), makeSlot('px2')]
    const plan = planPoolAssignment(
      pool,
      ['acc-1', 'acc-2', 'acc-3', 'acc-4', 'acc-5', 'acc-6', 'acc-7'],
      undefined,
      { maxAccountsPerProxy: 3 }
    )

    expect(plan.assigned).toHaveLength(6)
    expect(plan.unassignedAccountIds).toEqual(['acc-7'])
    // Least-loaded balancing spreads 0-load slots first, then 1-load, then 2-load
    expect(plan.assigned.map((a) => [a.accountId, a.slot.id])).toEqual([
      ['acc-1', 'px1'],
      ['acc-2', 'px2'],
      ['acc-3', 'px1'],
      ['acc-4', 'px2'],
      ['acc-5', 'px1'],
      ['acc-6', 'px2']
    ])
    expect(plan.pool[0]?.assignedAccountIds).toEqual(['acc-1', 'acc-3', 'acc-5'])
    expect(plan.pool[1]?.assignedAccountIds).toEqual(['acc-2', 'acc-4', 'acc-6'])
  })

  it('assigns, releases, and quarantines shared proxy slots without breaking peer isolation', () => {
    const initial = [makeSlot('px1'), makeSlot('px2')]
    const s1 = assignSpecificPoolSlot(initial, 'px1', 'acc-1', { maxAccountsPerProxy: 3 })
    const s2 = assignSpecificPoolSlot(s1.pool, 'px1', 'acc-2', { maxAccountsPerProxy: 3 })
    const s3 = assignSpecificPoolSlot(s2.pool, 'px1', 'acc-3', { maxAccountsPerProxy: 3 })

    expect(s3.slot.assignedAccountIds).toEqual(['acc-1', 'acc-2', 'acc-3'])
    expect(() =>
      assignSpecificPoolSlot(s3.pool, 'px1', 'acc-4', { maxAccountsPerProxy: 3 })
    ).toThrow(/reached its account limit \(3\/3\)/i)

    // Releasing acc-2 keeps acc-1 and acc-3 attached to px1
    const afterRelease = releasePoolSlot(s3.pool, 'acc-2')
    expect(afterRelease[0]?.status).toBe('assigned')
    expect(afterRelease[0]?.assignedAccountIds).toEqual(['acc-1', 'acc-3'])

    // Quarantining px1 detaches all remaining peers and reports detachedAccountIds
    const q = quarantinePoolSlot(afterRelease, 'px1', 'Peer flagged', 99999)
    expect(q.quarantinedSlot?.status).toBe('quarantined')
    expect(q.quarantinedSlot?.assignedAccountIds).toEqual([])
    expect(q.detachedAccountIds).toEqual(['acc-1', 'acc-3'])
  })

  it('allows intentional same-slot exit-IP sharing up to cap while blocking cross-slot and over-cap collisions', () => {
    // 3rd account on the same proxySlotId is allowed when maxAccountsPerProxy === 3
    const allowedShared = detectExitIpCollision({
      accountId: 'acc-3',
      proxySlotId: 'px1',
      exitIp: '198.51.100.7',
      directExitIp: '203.0.113.10',
      maxAccountsPerProxy: 3,
      otherAccounts: [
        { accountId: 'acc-1', accountName: 'Muse 1', exitIp: '198.51.100.7', proxySlotId: 'px1' },
        { accountId: 'acc-2', accountName: 'Muse 2', exitIp: '198.51.100.7', proxySlotId: 'px1' }
      ]
    })
    expect(allowedShared.ok).toBe(true)

    // 4th account on the same proxySlotId exceeds cap 3 -> blocked
    const overCap = detectExitIpCollision({
      accountId: 'acc-4',
      proxySlotId: 'px1',
      exitIp: '198.51.100.7',
      directExitIp: '203.0.113.10',
      maxAccountsPerProxy: 3,
      otherAccounts: [
        { accountId: 'acc-1', accountName: 'Muse 1', exitIp: '198.51.100.7', proxySlotId: 'px1' },
        { accountId: 'acc-2', accountName: 'Muse 2', exitIp: '198.51.100.7', proxySlotId: 'px1' },
        { accountId: 'acc-3', accountName: 'Muse 3', exitIp: '198.51.100.7', proxySlotId: 'px1' }
      ]
    })
    expect(overCap.ok).toBe(false)
    expect(overCap.reason).toBe('collides_with_account')
    expect(overCap.message).toMatch(/exceeds max 3/i)

    // Different proxySlotId sharing same exit IP -> blocked when an explicit cap (3) is enabled
    const crossSlot = detectExitIpCollision({
      accountId: 'acc-2',
      proxySlotId: 'px2',
      exitIp: '198.51.100.7',
      directExitIp: '203.0.113.10',
      maxAccountsPerProxy: 3,
      otherAccounts: [
        { accountId: 'acc-1', accountName: 'Muse 1', exitIp: '198.51.100.7', proxySlotId: 'px1' }
      ]
    })
    expect(crossSlot.ok).toBe(false)
    expect(crossSlot.reason).toBe('collides_with_account')
    expect(crossSlot.message).toMatch(/different proxy slot/i)
  })

  it('resolves chained relay URL safely and skips loopback/identical loops', () => {
    expect(resolveChainedRelayUrl('http://us.proxy.example:8080', '127.0.0.1:7890')).toBe(
      'http://127.0.0.1:7890'
    )
    expect(resolveChainedRelayUrl('http://127.0.0.1:7890', 'http://127.0.0.1:7890')).toBeUndefined()
    expect(
      resolveChainedRelayUrl('http://127.0.0.1:10808', 'http://127.0.0.1:7890')
    ).toBeUndefined()
  })

  it('serializes concurrent operations with createMutex', async () => {
    const lock = createMutex()
    const order: number[] = []
    await Promise.all([
      lock(async () => {
        await new Promise((r) => setTimeout(r, 20))
        order.push(1)
      }),
      lock(async () => {
        order.push(2)
      })
    ])
    expect(order).toEqual([1, 2])
  })
})

describe('proxyUrl helpers', () => {
  it('normalizes and validates proxy URLs', () => {
    expect(normalizeProxyUrl('127.0.0.1:7890')).toBe('http://127.0.0.1:7890')
    expect(normalizeProxyUrl('socks5h://u:p@proxy.example.com:1080')).toBe(
      'socks5h://u:p@proxy.example.com:1080'
    )
    expect(normalizeProxyUrl('not-a-proxy')).toBeNull()
    expect(() => requireValidProxyUrl('invalid')).toThrow(/Invalid proxy URL/i)
    expect(requireValidProxyUrl('')).toBeUndefined()
    expect(remoteDnsProxyUrl('socks5://1.2.3.4:1080')).toBe('socks5h://1.2.3.4:1080')
    expect(undiciProxyUrl('socks5h://1.2.3.4:1080')).toBe('socks5://1.2.3.4:1080')
  })

  it('parses common vendor proxy line formats', () => {
    expect(parseProxyLine('socks5h://alice:s3cr3t@jp.proxy.test:1080')).toEqual({
      scheme: 'socks5h',
      host: 'jp.proxy.test',
      port: 1080,
      username: 'alice',
      password: 's3cr3t'
    })
    expect(parseProxyLine('10.0.0.2:8080:bob:pass:word', 'http')).toEqual({
      scheme: 'http',
      host: '10.0.0.2',
      port: 8080,
      username: 'bob',
      password: 'pass:word'
    })
    expect(parseProxyLine('# comment line')).toBeNull()

    const creds = parseProxyLine('https://u:p@gate.test:443')!
    expect(buildProxyUrl(creds)).toBe('https://u:p@gate.test:443')
    expect(proxyEndpointIdentity(creds)).toBe(
      proxyEndpointIdentity({ ...creds, host: 'GATE.TEST' })
    )
  })
})
