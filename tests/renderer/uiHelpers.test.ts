import { beforeEach, describe, expect, it } from 'vitest'
import type {
  AccountRuntimeSnapshot,
  FingerprintProfile,
  MuseAccount,
  ProxySlot
} from '@shared/types'
import { buildAccountActivationKey } from '@/components/muse/useViewportSync'
import {
  filterAccountsByQuery,
  getAvatarMeta,
  groupAccountsByProvider,
  partitionAccounts
} from '@/lib/accountGrouping'
import {
  countryCodeToFlag,
  describeNetworkAudit,
  formatProxyBadge,
  getLiveStateMeta,
  getNetworkNotice,
  isNetworkLive
} from '@/lib/accountStatusText'
import { extractActiveMentionQuery, parseMentions } from '@/lib/roomMentions'
import { computeSplitBounds, shouldHideNativeViews } from '@/lib/viewportLayout'
import { resolveEffectiveTheme, useAppStore } from '@/store/useAppStore'

const BASE_FINGERPRINT: FingerprintProfile = {
  profileSeed: 'seed-001',
  userAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
  userAgentMetadata: {
    brands: [{ brand: 'Chromium', version: '134' }],
    fullVersion: '134.0.0.0',
    platform: 'Windows',
    platformVersion: '15.0.0',
    architecture: 'x86',
    model: '',
    mobile: false
  },
  timezone: 'Asia/Tokyo',
  locale: 'ja-JP',
  acceptLanguage: 'ja-JP,ja;q=0.9,en-US;q=0.8',
  hardwareConcurrency: 8,
  deviceMemory: 16,
  screen: {
    width: 1920,
    height: 1080,
    colorDepth: 24,
    devicePixelRatio: 1
  },
  noiseSeed: 42,
  createdAt: 1700000000000
}

function makeAccount(overrides: Partial<MuseAccount> & { id: string; name: string }): MuseAccount {
  return {
    roleNote: '',
    visibility: 'team',
    pinned: false,
    proxySlotId: 'proxy-1',
    strictProxyOnly: true,
    fingerprint: BASE_FINGERPRINT,
    health: 'active',
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
    ...overrides
  }
}

function makeProxy(overrides: Partial<ProxySlot> & { id: string }): ProxySlot {
  return {
    scheme: 'socks5h',
    host: '203.0.113.10',
    port: 1080,
    hasPassword: true,
    status: 'assigned',
    createdAt: 1700000000000,
    ...overrides
  }
}

function makeRuntime(
  accountId: string,
  overrides?: Partial<AccountRuntimeSnapshot>
): AccountRuntimeSnapshot {
  return {
    accountId,
    liveState: 'idle',
    isAttached: true,
    isWarm: true,
    adapterHealthy: true,
    queuedCount: 0,
    network: {
      accountId,
      partition: `persist:muse-${accountId}`,
      proxySlotId: 'proxy-1',
      proxyStatus: 'connected',
      verifiedExitIp: '198.51.100.24',
      verifiedCountry: 'JP',
      latencyMs: 92,
      webrtcPolicy: 'disable_non_proxied_udp',
      quicDisabled: true,
      remoteDnsEnforced: true,
      cdpFingerprintApplied: true,
      bridgeInjected: true,
      checkedAt: 1700000001000
    },
    ...overrides
  }
}

describe('partitionAccounts', () => {
  it('separates team and standalone accounts and sorts pinned accounts first', () => {
    const accounts: MuseAccount[] = [
      makeAccount({
        id: 't2',
        name: 'Muse 写作',
        visibility: 'team',
        pinned: false,
        createdAt: 200
      }),
      makeAccount({
        id: 's2',
        name: 'Muse 私人B',
        visibility: 'standalone',
        pinned: false,
        createdAt: 300
      }),
      makeAccount({
        id: 't1',
        name: 'Muse 架构',
        visibility: 'team',
        pinned: true,
        createdAt: 400
      }),
      makeAccount({
        id: 't3',
        name: 'Muse 调研',
        visibility: 'team',
        pinned: false,
        createdAt: 100
      }),
      makeAccount({
        id: 's1',
        name: 'Muse 私人A',
        visibility: 'standalone',
        pinned: true,
        createdAt: 500
      })
    ]

    const result = partitionAccounts(accounts)
    expect(result.team.map((a) => a.id)).toEqual(['t1', 't3', 't2'])
    expect(result.standalone.map((a) => a.id)).toEqual(['s1', 's2'])
  })
})

describe('filterAccountsByQuery', () => {
  const list = [
    makeAccount({
      id: 'a1',
      name: 'Muse 架构师',
      roleNote: '负责 Rust 与后端代码审查',
      lastVerifiedCountry: 'JP',
      lastVerifiedExitIp: '45.76.10.2'
    }),
    makeAccount({
      id: 'a2',
      name: 'Muse 文案',
      roleNote: '擅长英文新闻稿润色',
      lastVerifiedCountry: 'US',
      lastVerifiedExitIp: '104.22.5.8'
    })
  ]

  it('matches by name, roleNote, country code, or exit IP case-insensitively', () => {
    expect(filterAccountsByQuery(list, '  ').map((a) => a.id)).toEqual(['a1', 'a2'])
    expect(filterAccountsByQuery(list, 'rust').map((a) => a.id)).toEqual(['a1'])
    expect(filterAccountsByQuery(list, '文案').map((a) => a.id)).toEqual(['a2'])
    expect(filterAccountsByQuery(list, 'jp').map((a) => a.id)).toEqual(['a1'])
    expect(filterAccountsByQuery(list, '104.22.5').map((a) => a.id)).toEqual(['a2'])
  })
})

describe('countryCodeToFlag & formatProxyBadge', () => {
  it('converts ISO-3166 alpha-2 country codes to flag emojis and falls back cleanly', () => {
    expect(countryCodeToFlag('JP')).toBe('🇯🇵')
    expect(countryCodeToFlag('us')).toBe('🇺🇸')
    expect(countryCodeToFlag('')).toBe('🌐')
    expect(countryCodeToFlag('USA')).toBe('🌐')
  })

  it('formats healthy, high-latency, fail-closed, quarantined, and unbound proxy badges', () => {
    const account = makeAccount({ id: 'a1', name: 'Muse 1', proxySlotId: 'p1' })
    const proxy = makeProxy({ id: 'p1', lastCountry: 'SG', lastLatencyMs: 68 })

    const healthy = formatProxyBadge(account, proxy, makeRuntime('a1'))
    expect(healthy.flag).toBe('🇯🇵')
    expect(healthy.countryCode).toBe('JP')
    expect(healthy.label).toBe('JP 92ms')
    expect(healthy.tone).toBe('healthy')
    expect(healthy.exitIp).toBe('198.51.100.24')

    const slowRuntime = makeRuntime('a1', {
      network: { ...makeRuntime('a1').network, latencyMs: 1120 }
    })
    const slow = formatProxyBadge(account, proxy, slowRuntime)
    expect(slow.countryCode).toBe('JP')
    expect(slow.label).toBe('JP 1120ms')
    expect(slow.tone).toBe('warning')

    const blockedRuntime = makeRuntime('a1', {
      network: { ...makeRuntime('a1').network, proxyStatus: 'blocked_fail_closed' }
    })
    const blocked = formatProxyBadge(account, proxy, blockedRuntime)
    expect(blocked).toMatchObject({
      label: '熔断阻断',
      tone: 'error'
    })
    expect(blocked.countryCode).toBeUndefined()

    const unboundStrict = makeAccount({
      id: 'a2',
      name: 'Muse 2',
      proxySlotId: null,
      strictProxyOnly: true
    })
    expect(formatProxyBadge(unboundStrict)).toMatchObject({
      label: '未绑代理',
      tone: 'warning'
    })

    const directMode = makeAccount({
      id: 'a3',
      name: 'Muse 3',
      proxySlotId: null,
      strictProxyOnly: false
    })
    expect(formatProxyBadge(directMode)).toMatchObject({
      label: '直连模式',
      tone: 'muted'
    })

    const quarantinedAccount = makeAccount({ id: 'a4', name: 'Muse 4', health: 'quarantined' })
    expect(formatProxyBadge(quarantinedAccount, proxy)).toMatchObject({
      label: '已隔离',
      tone: 'error'
    })

    const quarantinedProxy = makeProxy({ id: 'p2', status: 'quarantined' })
    expect(
      formatProxyBadge(
        makeAccount({ id: 'a5', name: 'Muse 5', proxySlotId: 'p2' }),
        quarantinedProxy
      )
    ).toMatchObject({
      label: '代理已隔离',
      tone: 'error'
    })
  })
})

describe('network status text and notices', () => {
  const account = makeAccount({ id: 'a1', name: 'Muse 1', proxySlotId: 'p1' })
  const proxy = makeProxy({ id: 'p1' })
  const withNetwork = (
    network: Partial<AccountRuntimeSnapshot['network']>,
    liveState: AccountRuntimeSnapshot['liveState'] = 'idle'
  ): AccountRuntimeSnapshot =>
    makeRuntime('a1', { liveState, network: { ...makeRuntime('a1').network, ...network } })

  it('names the state instead of calling every warning "to be checked"', () => {
    const status = (runtime: AccountRuntimeSnapshot) =>
      formatProxyBadge(account, proxy, runtime).status
    expect(status(withNetwork({}))).toBe('防泄漏正常')
    expect(status(withNetwork({ latencyMs: 1533 }))).toBe('延迟偏高')
    expect(status(withNetwork({ proxyStatus: 'standby' }, 'connecting'))).toBe('正在连接节点')
    expect(status(withNetwork({ proxyStatus: 'standby' }, 'offline'))).toBe('未连接')
    expect(status(withNetwork({ nodeUnreachable: { since: 1, message: 'x' } }))).toBe('节点无响应')
    expect(status(withNetwork({ pageLoadError: { message: 'ERR_TIMED_OUT' } }, 'error'))).toBe(
      '页面打不开'
    )
    expect(status(withNetwork({ proxyStatus: 'blocked_fail_closed' }, 'blocked'))).toBe(
      '已断网保护'
    )
  })

  it('explains node, block and page failures, and stays silent when all is well', () => {
    expect(getNetworkNotice(withNetwork({}))).toBeUndefined()
    expect(getNetworkNotice(undefined)).toBeUndefined()
    expect(
      getNetworkNotice(
        withNetwork({ nodeUnreachable: { since: 1, message: '代理节点无响应：超时' } })
      )
    ).toMatchObject({ tone: 'error', text: expect.stringContaining('代理节点无响应：超时') })
    expect(
      getNetworkNotice(
        withNetwork({ proxyStatus: 'blocked_fail_closed', lastError: '节点拒绝连接' })
      )
    ).toEqual({ tone: 'error', text: '节点拒绝连接' })
    expect(getNetworkNotice(withNetwork({ pageLoadError: { message: 'ERR_X' } }))?.text).toContain(
      '正在检查节点'
    )
    expect(
      getNetworkNotice(withNetwork({ pageLoadError: { message: 'ERR_X', nodeOk: true } }))?.text
    ).toContain('节点本身能联网')
  })

  it('treats stored results as current only while connected', () => {
    expect(isNetworkLive(withNetwork({}))).toBe(true)
    expect(isNetworkLive(withNetwork({ proxyStatus: 'standby' }))).toBe(false)
    expect(isNetworkLive(withNetwork({ nodeUnreachable: { since: 1, message: 'x' } }))).toBe(false)
    expect(isNetworkLive(undefined)).toBe(false)
  })

  it('never reports success from the audit of a dead or unconnected node', () => {
    expect(describeNetworkAudit(withNetwork({}).network, 1)).toMatchObject({
      tone: 'success',
      detail: expect.stringContaining('198.51.100.24')
    })
    const dead = withNetwork({
      nodeUnreachable: { since: 1, message: '代理节点无响应：超时' }
    }).network
    expect(describeNetworkAudit(dead, 1)).toMatchObject({
      tone: 'error',
      detail: expect.stringContaining('超时')
    })
    expect(describeNetworkAudit(withNetwork({ proxyStatus: 'standby' }).network, 1).tone).toBe(
      'warning'
    )
  })
})

describe('getLiveStateMeta', () => {
  it('prioritizes quarantined/banned health over live state and maps active states accurately', () => {
    expect(getLiveStateMeta('idle', 'quarantined').label).toBe('已隔离')
    expect(getLiveStateMeta('streaming', 'banned').label).toBe('已封禁')
    expect(getLiveStateMeta('streaming', 'active')).toMatchObject({ label: '执行中', isBusy: true })
    expect(getLiveStateMeta('waiting_approval', 'active').label).toBe('待审批')
    expect(getLiveStateMeta('idle', 'active').label).toBe('空闲')
    expect(getLiveStateMeta(undefined, 'active').label).toBe('离线')
  })
})

describe('parseMentions & extractActiveMentionQuery', () => {
  const accounts: MuseAccount[] = [
    makeAccount({ id: 'team-short', name: 'Muse', visibility: 'team' }),
    makeAccount({ id: 'team-arch', name: 'Muse 架构审查', visibility: 'team' }),
    makeAccount({ id: 'team-docs', name: 'Muse 文案', visibility: 'team' }),
    makeAccount({ id: 'standalone-1', name: 'Muse 私人空间', visibility: 'standalone' })
  ]

  it('matches team @mentions, respects punctuation boundaries, and strictly excludes standalone accounts', () => {
    const matched = parseMentions(
      '请 @Muse 架构审查 检查模块边界，@Muse 文案，整理更新日志，不要找 @Muse 私人空间。',
      accounts
    )
    expect(matched.map((a) => a.id)).toEqual(['team-arch', 'team-docs'])
  })

  it('does not duplicate repeated mentions and ignores standalone even when explicitly mentioned alone', () => {
    const repeated = parseMentions('@Muse 文案 再看看 @Muse 文案！', accounts)
    expect(repeated.map((a) => a.id)).toEqual(['team-docs'])

    const standaloneOnly = parseMentions('@Muse 私人空间 帮我查一下', accounts)
    expect(standaloneOnly).toEqual([])
  })

  it('extracts active @query before caret and ignores email-like strings', () => {
    expect(extractActiveMentionQuery('hello @架构', 9)).toEqual({ start: 6, query: '架构' })
    expect(extractActiveMentionQuery('@', 1)).toEqual({ start: 0, query: '' })
    expect(extractActiveMentionQuery('foo@bar', 7)).toBeNull()
    expect(extractActiveMentionQuery('hi @a\nb', 7)).toBeNull()
  })
})

describe('computeSplitBounds & shouldHideNativeViews', () => {
  it('computes single and split integer bounds cleanly', () => {
    const rect = { left: 280.4, top: 44.6, width: 1001.2, height: 700.3 }
    expect(computeSplitBounds(rect, false)).toEqual({
      primary: { x: 280, y: 45, width: 1001, height: 700 }
    })

    expect(computeSplitBounds(rect, true, 1)).toEqual({
      primary: { x: 280, y: 45, width: 500, height: 700 },
      secondary: { x: 781, y: 45, width: 500, height: 700 }
    })
  })

  it('hides native WebContentsView whenever route is not muse or any overlay/modal/approval is open', () => {
    const visibleState = {
      activeRoute: 'muse' as const,
      overlayLockCount: 0,
      hasActiveModal: false,
      hasPendingApprovalBanner: false,
      hasSelectedAccount: true
    }
    expect(shouldHideNativeViews(visibleState)).toBe(false)
    expect(shouldHideNativeViews({ ...visibleState, activeRoute: 'orchestrator' })).toBe(true)
    expect(shouldHideNativeViews({ ...visibleState, overlayLockCount: 1 })).toBe(true)
    expect(shouldHideNativeViews({ ...visibleState, hasActiveModal: true })).toBe(true)
    expect(shouldHideNativeViews({ ...visibleState, hasPendingApprovalBanner: true })).toBe(true)
    expect(shouldHideNativeViews({ ...visibleState, hasSelectedAccount: false })).toBe(true)
  })
})

describe('getAvatarMeta', () => {
  it('strips Muse prefix for readable monograms and stays deterministic per seed', () => {
    const a = getAvatarMeta('Muse 架构审查', 'seed-1')
    const b = getAvatarMeta('Muse 架构审查', 'seed-1')
    expect(a).toEqual(b)
    expect(a.monogram).toBe('架')
  })
})

describe('useAppStore UI state & theme defaults', () => {
  beforeEach(() => {
    useAppStore.setState({
      activeRoute: 'muse',
      selectedAccountId: null,
      overlayLockCount: 0,
      commandPaletteOpen: false,
      accountModal: { open: false, mode: 'create' },
      visibilityModal: { open: false, accountId: null, targetVisibility: 'standalone' }
    })
  })

  it('defaults to Muse Light theme and respects MCP/Memory defaults', () => {
    const state = useAppStore.getState()
    expect(state.settings.theme).toBe('light')
    expect(resolveEffectiveTheme('dark')).toBe('dark')
    expect(resolveEffectiveTheme('light')).toBe('light')
    expect(state.settings.mcp.routingPolicy).toBe('both')
    expect(state.settings.memory.manualObserverMode).toBe('off')
  })

  it('tracks overlay locks safely without going below zero and toggles modals/routes cleanly', () => {
    const store = useAppStore.getState()
    const release1 = store.acquireOverlayLock()
    const release2 = store.acquireOverlayLock()
    expect(useAppStore.getState().overlayLockCount).toBe(2)

    release1()
    release1() // idempotent release should not double-decrement
    expect(useAppStore.getState().overlayLockCount).toBe(1)

    release2()
    expect(useAppStore.getState().overlayLockCount).toBe(0)

    store.openCreateAccountModal('standalone')
    expect(useAppStore.getState().accountModal).toEqual({
      open: true,
      mode: 'create',
      defaultProvider: 'muse',
      defaultVisibility: 'standalone'
    })
    store.openCreateAccountModal('team', 'hark')
    expect(useAppStore.getState().accountModal).toEqual({
      open: true,
      mode: 'create',
      defaultProvider: 'hark',
      defaultVisibility: 'standalone'
    })
    store.toggleProviderCollapsed('hark')
    expect(useAppStore.getState().collapsedProviders.hark).toBe(true)
    store.toggleProviderCollapsed('hark')
    expect(useAppStore.getState().collapsedProviders.hark).toBe(false)
    store.closeAccountModal()
    expect(useAppStore.getState().accountModal.open).toBe(false)

    store.selectAccount('acc-1')
    expect(useAppStore.getState().selectedAccountId).toBe('acc-1')
    expect(useAppStore.getState().activeRoute).toBe('muse')
  })
})

describe('Multi-platform grouping & isolation in renderer helpers', () => {
  it('groups Muse, Hark, and Hey Momo in canonical order and excludes non-Muse from team and mentions', () => {
    const legacyMuse = makeAccount({
      id: 'm-legacy',
      name: 'Muse Legacy',
      provider: undefined,
      visibility: 'team',
      pinned: false,
      createdAt: 100
    })
    const pinnedMuse = makeAccount({
      id: 'm-pinned',
      name: 'Muse Pinned',
      provider: 'muse',
      visibility: 'team',
      pinned: true,
      createdAt: 200
    })
    const tamperedHark = makeAccount({
      id: 'h-1',
      name: 'Hark Lab',
      provider: 'hark',
      visibility: 'team',
      pinned: false,
      createdAt: 300
    })
    const momo = makeAccount({
      id: 'mo-1',
      name: 'Momo Daily',
      provider: 'heymomo',
      visibility: 'standalone',
      pinned: false,
      createdAt: 400
    })

    const groups = groupAccountsByProvider([legacyMuse, pinnedMuse, tamperedHark, momo])
    expect(groups.map((g) => g.provider)).toEqual(['muse', 'hark', 'heymomo'])
    expect(groups[0]!.accounts.map((a) => a.id)).toEqual(['m-pinned', 'm-legacy'])
    expect(groups[1]!.accounts.map((a) => a.id)).toEqual(['h-1'])
    expect(groups[2]!.accounts.map((a) => a.id)).toEqual(['mo-1'])

    const partitioned = partitionAccounts([legacyMuse, tamperedHark, momo])
    expect(partitioned.team.map((a) => a.id)).toEqual(['m-legacy'])
    expect(partitioned.standalone.map((a) => a.id)).toEqual(['h-1', 'mo-1'])

    expect(
      parseMentions('@Hark Lab @Momo Daily @Muse Legacy 请处理', [
        legacyMuse,
        tamperedHark,
        momo
      ]).map((a) => a.id)
    ).toEqual(['m-legacy'])

    expect(
      filterAccountsByQuery([legacyMuse, tamperedHark, momo], 'hark').map((a) => a.id)
    ).toEqual(['h-1'])
    expect(
      filterAccountsByQuery([legacyMuse, tamperedHark, momo], 'momo').map((a) => a.id)
    ).toEqual(['mo-1'])
    expect(
      filterAccountsByQuery([legacyMuse, tamperedHark, momo], 'hey-momo.com').map((a) => a.id)
    ).toEqual(['mo-1'])
  })
})

describe('buildAccountActivationKey', () => {
  it('changes when microphoneAccess transitions from allowed to blocked or undefined', () => {
    expect(buildAccountActivationKey(null)).toBe('')

    const allowed = makeAccount({ id: 'mic-1', name: 'Momo', microphoneAccess: 'allowed' })
    const blocked = makeAccount({ id: 'mic-1', name: 'Momo', microphoneAccess: 'blocked' })
    const unset = makeAccount({ id: 'mic-1', name: 'Momo', microphoneAccess: undefined })

    const allowedKey = buildAccountActivationKey(allowed)
    const blockedKey = buildAccountActivationKey(blocked)
    const unsetKey = buildAccountActivationKey(unset)

    expect(allowedKey).not.toBe(blockedKey)
    expect(allowedKey).not.toBe(unsetKey)
    expect(blockedKey).not.toBe(unsetKey)
    expect(buildAccountActivationKey({ ...allowed })).toBe(allowedKey)
  })
})
