import { create } from 'zustand'
import type { IsolationAlertEvent, McpServerStatus, OrchestratorStreamEvent } from '@shared/ipc'
import { getSiteProviderSpec, resolveAccountProvider } from '@shared/siteProviders'
import type {
  AccountProvider,
  AppSettings,
  CreateAccountInput,
  CreateProxyPoolInput,
  McpApprovalDecision,
  McpApprovalRequest,
  MuseAccount,
  OrchestratorConfigUpdateInput,
  OrchestratorMessage,
  ProxyCredentials,
  ProxyPool,
  ProxyProbeResult,
  ProxyScheme,
  ProxySlot,
  Room,
  RoomMessage,
  RoomMode,
  RuntimeStatusSnapshot,
  SyncProxyPoolOptions,
  SyncProxyPoolResult,
  TaskRecord,
  ThemeMode,
  UpdateAccountInput,
  UpdateProxyPoolInput
} from '@shared/types'
import { getMuseIsleApi } from '@/lib/ipcClient'
import type { WorkspaceRoute } from '@/lib/viewportLayout'

export type SettingsTab = 'orchestrator' | 'proxies' | 'mcp' | 'memory'

export interface AccountModalState {
  open: boolean
  mode: 'create' | 'edit'
  accountId?: string
  defaultVisibility?: 'team' | 'standalone'
  defaultProvider?: AccountProvider
}

export interface VisibilityToggleModalState {
  open: boolean
  accountId: string | null
  targetVisibility: 'team' | 'standalone'
}

export interface ToastMessage {
  id: string
  tone: 'info' | 'success' | 'warning' | 'error'
  title: string
  detail?: string
}

const DEFAULT_SETTINGS: AppSettings = {
  theme: 'light',
  locale: 'zh-CN',
  isolation: {
    warmPoolSize: 4,
    staggerMinMs: 3000,
    staggerMaxMs: 12000,
    enforceExitIpCheck: true,
    preLaunchProxyCheck: true,
    maxAccountsPerProxy: 0,
    relayProxyEnabled: false,
    relayProxyUrl: '',
    checkCnLeakOnProbe: true,
    blockCnLeakedProxy: false,
    chainCoreThroughRelay: false,
    proxyCoreBinaryPath: '',
    bypassHostTun: true,
    bypassTunInterface: '',
    blockDirectIpMatch: false
  },
  memory: {
    manualObserverMode: 'off',
    observerDebounceMs: 15000,
    autoDailySummary: true,
    contextTokenBudget: 2600
  },
  mcp: {
    enabled: false,
    host: '127.0.0.1',
    port: 39281,
    routingPolicy: 'both',
    approvalMode: 'prompt_every_write',
    cooldownSec: 15,
    maxTasksPerHour: 24,
    bearerTokenRef: 'mcp_bearer_token'
  },
  orchestrator: {
    baseUrl: 'https://api.openai.com/v1',
    apiKeyRef: 'orchestrator_api_key',
    hasApiKey: false,
    model: 'gpt-4.1',
    temperature: 0.2,
    maxTokens: 4096,
    requestTimeoutMs: 60000,
    toolCallMode: 'native_tools',
    customUserAgent: 'MuseIsle/0.1 (Desktop)',
    customHeaders: {},
    proxyMode: 'system'
  }
}

const DEFAULT_MCP_STATUS: McpServerStatus = {
  running: false,
  host: '127.0.0.1',
  port: 39281,
  endpointUrl: 'http://127.0.0.1:39281/mcp',
  routingPolicy: 'both',
  approvalMode: 'prompt_every_write',
  hasToken: false,
  pendingApprovals: 0
}

const ORCHESTRATOR_SESSION_ID = 'default'

export function resolveEffectiveTheme(mode: ThemeMode): 'dark' | 'light' {
  if (mode === 'light') return 'light'
  if (mode === 'dark') return 'dark'
  if (typeof window !== 'undefined' && window.matchMedia) {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  }
  return 'light'
}

export function applyThemeToDocument(mode: ThemeMode): void {
  if (typeof document === 'undefined') return
  const resolved = resolveEffectiveTheme(mode)
  document.documentElement.dataset.theme = resolved
}

export interface AppStoreState {
  initialized: boolean
  loading: boolean
  error: string | null

  // Navigation & layout
  activeRoute: WorkspaceRoute
  settingsTab: SettingsTab
  selectedAccountId: string | null
  splitViewEnabled: boolean
  secondaryAccountId: string | null
  selectedRoomId: string | null
  standaloneCollapsed: boolean
  collapsedProviders: Record<AccountProvider, boolean>
  theme: ThemeMode
  overlayLockCount: number

  // Modals & transient overlays
  accountModal: AccountModalState
  visibilityModal: VisibilityToggleModalState
  commandPaletteOpen: boolean
  commandPaletteInitialQuery: string
  toasts: ToastMessage[]

  // Domain state synced with main process
  accounts: MuseAccount[]
  proxies: ProxySlot[]
  proxyPools: ProxyPool[]
  rooms: Room[]
  roomMessages: Record<string, RoomMessage[]>
  tasks: TaskRecord[]
  orchestratorSessionId: string
  orchestratorMessages: OrchestratorMessage[]
  orchestratorStreaming: boolean
  settings: AppSettings
  runtimeStatus: RuntimeStatusSnapshot | null
  mcpStatus: McpServerStatus
  pendingApprovals: McpApprovalRequest[]
  isolationAlerts: IsolationAlertEvent[]

  // Lifecycle & subscription
  bootstrap: () => Promise<void>
  subscribeEvents: () => () => void

  // Navigation & UI actions
  setActiveRoute: (route: WorkspaceRoute) => void
  openSettings: (tab?: SettingsTab) => void
  selectAccount: (accountId: string) => void
  toggleSplitView: (force?: boolean) => Promise<void>
  setSecondaryAccount: (accountId: string | null) => Promise<void>
  selectRoom: (roomId: string | null) => Promise<void>
  toggleStandaloneCollapsed: () => void
  toggleProviderCollapsed: (provider: AccountProvider) => void
  setTheme: (theme: ThemeMode) => Promise<void>
  acquireOverlayLock: () => () => void

  // Modal controls
  openCreateAccountModal: (
    defaultVisibility?: 'team' | 'standalone',
    defaultProvider?: AccountProvider
  ) => void
  openEditAccountModal: (accountId: string) => void
  closeAccountModal: () => void
  openVisibilityModal: (accountId: string, targetVisibility: 'team' | 'standalone') => void
  closeVisibilityModal: () => void
  openCommandPalette: (initialQuery?: string) => void
  closeCommandPalette: () => void
  pushToast: (toast: Omit<ToastMessage, 'id'>) => void
  dismissToast: (id: string) => void
  dismissIsolationAlert: (accountId: string) => void

  // Account operations
  refreshAccounts: () => Promise<void>
  createAccount: (input: CreateAccountInput) => Promise<MuseAccount | null>
  updateAccount: (accountId: string, patch: UpdateAccountInput) => Promise<MuseAccount | null>
  deleteAccount: (accountId: string) => Promise<void>
  quarantineAccount: (accountId: string, reason?: string) => Promise<void>
  restoreAccount: (accountId: string) => Promise<void>

  // Proxy & pool operations
  refreshProxies: () => Promise<void>
  refreshProxyPools: () => Promise<void>
  createProxyPool: (input: CreateProxyPoolInput) => Promise<ProxyPool | null>
  updateProxyPool: (poolId: string, patch: UpdateProxyPoolInput) => Promise<ProxyPool | null>
  deleteProxyPool: (poolId: string, opts?: { deleteSlots?: boolean }) => Promise<void>
  syncProxyPool: (
    poolId: string,
    opts?: SyncProxyPoolOptions
  ) => Promise<SyncProxyPoolResult | null>
  moveSlotsToPool: (slotIds: string[], targetPoolId: string) => Promise<void>
  importProxies: (
    rawText: string,
    defaultScheme?: ProxyScheme,
    poolId?: string,
    newPoolName?: string
  ) => Promise<number>
  addProxy: (
    input: ProxyCredentials & { label?: string; poolId?: string }
  ) => Promise<ProxySlot | null>
  removeProxy: (slotId: string) => Promise<void>
  quarantineProxy: (slotId: string, reason?: string) => Promise<void>
  unquarantineProxy: (slotId: string) => Promise<void>
  assignProxy: (accountId: string, slotId: string) => Promise<void>
  releaseProxy: (accountId: string) => Promise<void>
  autoAssignProxies: (poolId?: string) => Promise<number>
  probeProxy: (slotId: string) => Promise<ProxyProbeResult | null>
  probeAllProxies: (slotIds?: string[]) => Promise<void>

  // Orchestrator operations
  sendOrchestratorMessage: (prompt: string) => Promise<void>
  cancelOrchestratorRun: () => Promise<void>
  clearOrchestratorHistory: () => Promise<void>
  updateOrchestratorConfig: (patch: OrchestratorConfigUpdateInput) => Promise<void>

  // Room operations
  refreshRooms: () => Promise<void>
  createRoom: (input: {
    name: string
    description?: string
    mode?: RoomMode
    memberAccountIds: string[]
    orchestratorEnabled?: boolean
  }) => Promise<Room | null>
  updateRoom: (
    roomId: string,
    patch: Partial<
      Pick<Room, 'name' | 'description' | 'mode' | 'memberAccountIds' | 'orchestratorEnabled'>
    >
  ) => Promise<Room | null>
  deleteRoom: (roomId: string) => Promise<void>
  sendRoomMessage: (roomId: string, content: string) => Promise<void>

  // Settings & MCP
  updateAppSettings: (patch: Partial<AppSettings>) => Promise<void>
  refreshMcpStatus: () => Promise<void>
  toggleMcpServer: (enable: boolean) => Promise<void>
  resolveMcpApproval: (
    approvalId: string,
    decision: Extract<McpApprovalDecision, 'approved' | 'denied'>
  ) => Promise<void>
}

function upsertById<T extends { id: string }>(items: T[], item: T): T[] {
  const idx = items.findIndex((entry) => entry.id === item.id)
  if (idx === -1) return [...items, item]
  const next = items.slice()
  next[idx] = item
  return next
}

export const useAppStore = create<AppStoreState>((set, get) => ({
  initialized: false,
  loading: false,
  error: null,

  activeRoute: 'orchestrator',
  settingsTab: 'orchestrator',
  selectedAccountId: null,
  splitViewEnabled: false,
  secondaryAccountId: null,
  selectedRoomId: null,
  standaloneCollapsed: false,
  collapsedProviders: {
    muse: false,
    hark: false,
    heymomo: false
  },
  theme: 'light',
  overlayLockCount: 0,

  accountModal: { open: false, mode: 'create' },
  visibilityModal: { open: false, accountId: null, targetVisibility: 'standalone' },
  commandPaletteOpen: false,
  commandPaletteInitialQuery: '',
  toasts: [],

  accounts: [],
  proxies: [],
  proxyPools: [],
  rooms: [],
  roomMessages: {},
  tasks: [],
  orchestratorSessionId: ORCHESTRATOR_SESSION_ID,
  orchestratorMessages: [],
  orchestratorStreaming: false,
  settings: DEFAULT_SETTINGS,
  runtimeStatus: null,
  mcpStatus: DEFAULT_MCP_STATUS,
  pendingApprovals: [],
  isolationAlerts: [],

  bootstrap: async () => {
    const api = getMuseIsleApi()
    if (!api) {
      applyThemeToDocument(get().theme)
      set({ initialized: true, loading: false })
      return
    }

    set({ loading: true, error: null })
    try {
      const [
        accounts,
        proxies,
        proxyPools,
        rooms,
        settings,
        runtimeStatus,
        mcpStatus,
        approvals,
        orchestratorMessages,
        tasks
      ] = await Promise.all([
        api.accounts.list().catch(() => [] as MuseAccount[]),
        api.proxies.list().catch(() => [] as ProxySlot[]),
        api.proxies.listPools().catch(() => [] as ProxyPool[]),
        api.rooms.list().catch(() => [] as Room[]),
        api.settings.get().catch(() => DEFAULT_SETTINGS),
        api.views.getRuntimeStatus().catch(() => null),
        api.mcp.getStatus().catch(() => DEFAULT_MCP_STATUS),
        api.mcp.listApprovals().catch(() => [] as McpApprovalRequest[]),
        api.orchestrator
          .getHistory(ORCHESTRATOR_SESSION_ID)
          .catch(() => [] as OrchestratorMessage[]),
        api.orchestrator.listTasks().catch(() => [] as TaskRecord[])
      ])

      const theme = settings.theme ?? 'light'
      applyThemeToDocument(theme)

      const currentSelected = get().selectedAccountId
      const validSelected =
        currentSelected && accounts.some((a) => a.id === currentSelected)
          ? currentSelected
          : (accounts[0]?.id ?? null)

      set({
        initialized: true,
        loading: false,
        accounts,
        proxies,
        proxyPools,
        rooms,
        settings,
        theme,
        runtimeStatus,
        mcpStatus,
        pendingApprovals: approvals.filter((item) => item.decision === 'pending'),
        orchestratorMessages,
        tasks,
        selectedAccountId: validSelected,
        selectedRoomId: rooms[0]?.id ?? null,
        activeRoute: accounts.length > 0 ? 'muse' : 'orchestrator'
      })

      if (rooms[0]?.id) {
        const msgs = await api.rooms.getMessages(rooms[0].id).catch(() => [] as RoomMessage[])
        set((state) => ({
          roomMessages: { ...state.roomMessages, [rooms[0]!.id]: msgs }
        }))
      }
    } catch (err) {
      set({
        initialized: true,
        loading: false,
        error: err instanceof Error ? err.message : '初始化工作台失败'
      })
    }
  },

  subscribeEvents: () => {
    const api = getMuseIsleApi()
    if (!api) return () => {}

    const unsubs: Array<() => void> = []

    unsubs.push(
      api.events.onRuntimeUpdated((snapshot) => {
        set((state) => ({
          runtimeStatus: snapshot,
          isolationAlerts: state.isolationAlerts.filter((alert) => {
            const accountRuntime = snapshot.accounts[alert.accountId]
            if (alert.code === 'tun_bypass_inactive') {
              return !accountRuntime || Boolean(accountRuntime.network.tunBypassIssue)
            }
            if (alert.code === 'proxy_node_unreachable') {
              return Boolean(accountRuntime?.network.nodeUnreachable)
            }
            if (alert.code !== 'adapter_degraded') return true
            return !accountRuntime || !accountRuntime.adapterHealthy
          })
        }))
      })
    )

    unsubs.push(
      api.events.onAccountUpdated((account) => {
        set((state) => ({
          accounts: upsertById(state.accounts, account)
        }))
      })
    )

    unsubs.push(
      api.events.onTaskUpdated((task) => {
        set((state) => ({
          tasks: upsertById(state.tasks, task)
        }))
      })
    )

    unsubs.push(
      api.events.onOrchestratorStream((event: OrchestratorStreamEvent) => {
        set((state) => {
          if (event.sessionId !== state.orchestratorSessionId) return state

          if (event.kind === 'delta') {
            const idx = state.orchestratorMessages.findIndex((m) => m.id === event.messageId)
            if (idx === -1) {
              const newMsg: OrchestratorMessage = {
                id: event.messageId,
                sessionId: event.sessionId,
                role: 'assistant',
                content: event.delta ?? '',
                createdAt: Date.now()
              }
              return {
                orchestratorStreaming: true,
                orchestratorMessages: [...state.orchestratorMessages, newMsg]
              }
            }
            const next = state.orchestratorMessages.slice()
            const target = next[idx]!
            next[idx] = { ...target, content: target.content + (event.delta ?? '') }
            return { orchestratorStreaming: true, orchestratorMessages: next }
          }

          if (event.kind === 'tool_call') {
            const toolMsg: OrchestratorMessage = event.message ?? {
              id: event.messageId,
              sessionId: event.sessionId,
              role: 'tool',
              content: `调用工具 ${event.toolName ?? ''}`,
              toolName: event.toolName,
              toolArgs: event.toolArgs,
              createdAt: Date.now()
            }
            return {
              orchestratorStreaming: true,
              orchestratorMessages: upsertById(state.orchestratorMessages, toolMsg)
            }
          }

          if (event.kind === 'tool_result') {
            const idx = state.orchestratorMessages.findIndex((m) => m.id === event.messageId)
            if (idx !== -1) {
              const next = state.orchestratorMessages.slice()
              next[idx] = {
                ...next[idx]!,
                toolResult: event.toolResult ?? next[idx]!.toolResult
              }
              return { orchestratorStreaming: true, orchestratorMessages: next }
            }
            if (event.message) {
              return {
                orchestratorStreaming: true,
                orchestratorMessages: upsertById(state.orchestratorMessages, event.message)
              }
            }
            return state
          }

          if (event.kind === 'done') {
            const nextMessages = event.message
              ? upsertById(state.orchestratorMessages, event.message)
              : state.orchestratorMessages
            return {
              orchestratorStreaming: false,
              orchestratorMessages: nextMessages
            }
          }

          if (event.kind === 'error') {
            const errMsg: OrchestratorMessage = event.message ?? {
              id: event.messageId || `err-${Date.now()}`,
              sessionId: event.sessionId,
              role: 'system',
              content: `协调者执行失败：${event.error ?? '未知错误'}`,
              createdAt: Date.now()
            }
            return {
              orchestratorStreaming: false,
              orchestratorMessages: upsertById(state.orchestratorMessages, errMsg)
            }
          }

          return state
        })
      })
    )

    unsubs.push(
      api.events.onRoomMessage((message) => {
        set((state) => {
          const existing = state.roomMessages[message.roomId] ?? []
          return {
            roomMessages: {
              ...state.roomMessages,
              [message.roomId]: upsertById(existing, message)
            }
          }
        })
      })
    )

    unsubs.push(
      api.events.onMcpApprovalRequested((request) => {
        set((state) => {
          const filtered = state.pendingApprovals.filter((r) => r.id !== request.id)
          return {
            pendingApprovals: request.decision === 'pending' ? [request, ...filtered] : filtered
          }
        })
      })
    )

    unsubs.push(
      api.events.onMcpStatusChanged((status) => {
        set({ mcpStatus: status })
      })
    )

    unsubs.push(
      api.events.onIsolationAlert((alert) => {
        set((state) => {
          const deduped = state.isolationAlerts.filter(
            (item) => !(item.accountId === alert.accountId && item.code === alert.code)
          )
          return {
            isolationAlerts: [alert, ...deduped].slice(0, 20)
          }
        })
        get().pushToast({
          tone: alert.severity === 'critical' ? 'error' : 'warning',
          title:
            alert.code === 'exit_ip_collision'
              ? '检测到出口 IP 撞车，已拦截加载'
              : alert.code === 'direct_ip_leak_blocked'
                ? '已阻止直连泄漏风险'
                : alert.code === 'cn_leak_blocked'
                  ? '检测到节点已送中（IG: CN），已拦截加载'
                  : alert.code === 'proxy_failover_switched'
                    ? '原节点不可用或送中，已自动切换同池未送中节点'
                    : alert.code === 'proxy_fail_closed'
                      ? '代理故障，已触发 Fail-Closed 断网保护'
                      : alert.code === 'account_quarantined'
                        ? '账号及代理已熔断隔离'
                        : alert.code === 'shared_proxy_quarantined'
                          ? '共享代理已熔断，同槽账号已断网保护'
                          : alert.code === 'tun_bypass_inactive'
                            ? '绕过本机 TUN 未生效'
                            : alert.code === 'proxy_node_unreachable'
                              ? '代理节点无响应'
                              : '站点适配层降级提示',
          detail: alert.message
        })
      })
    )

    return () => {
      for (const unsub of unsubs) {
        try {
          unsub()
        } catch {
          // ignore cleanup failures
        }
      }
    }
  },

  setActiveRoute: (route) => {
    set({ activeRoute: route })
  },

  openSettings: (tab) => {
    set((state) => ({
      activeRoute: 'settings',
      settingsTab: tab ?? state.settingsTab
    }))
  },

  selectAccount: (accountId) => {
    set((state) => ({
      activeRoute: 'muse',
      selectedAccountId: accountId,
      secondaryAccountId: state.secondaryAccountId === accountId ? null : state.secondaryAccountId
    }))
  },

  toggleSplitView: async (force) => {
    const state = get()
    const nextEnabled = force ?? !state.splitViewEnabled
    let nextSecondary = state.secondaryAccountId

    if (nextEnabled) {
      if (!nextSecondary || nextSecondary === state.selectedAccountId) {
        const candidate = state.accounts.find((a) => a.id !== state.selectedAccountId)
        nextSecondary = candidate?.id ?? null
      }
      if (!nextSecondary) {
        state.pushToast({
          tone: 'info',
          title: '需要至少 2 个 Muse 账号才能开启双屏分栏'
        })
        return
      }
    }

    set({
      splitViewEnabled: nextEnabled,
      secondaryAccountId: nextEnabled ? nextSecondary : state.secondaryAccountId
    })

    const api = getMuseIsleApi()
    if (api) {
      await api.views
        .setSplitLayout({
          enabled: nextEnabled,
          primaryAccountId: state.selectedAccountId,
          secondaryAccountId: nextEnabled ? nextSecondary : null
        })
        .catch(() => undefined)
    }
  },

  setSecondaryAccount: async (accountId) => {
    const state = get()
    if (accountId && accountId === state.selectedAccountId) {
      state.pushToast({
        tone: 'info',
        title: '该账号已在左侧主视图展示'
      })
      return
    }
    const enabled = Boolean(accountId)
    set({
      activeRoute: 'muse',
      splitViewEnabled: enabled,
      secondaryAccountId: accountId
    })
    const api = getMuseIsleApi()
    if (api) {
      await api.views
        .setSplitLayout({
          enabled,
          primaryAccountId: state.selectedAccountId,
          secondaryAccountId: accountId
        })
        .catch(() => undefined)
    }
  },

  selectRoom: async (roomId) => {
    set({ activeRoute: 'rooms', selectedRoomId: roomId })
    if (!roomId) return
    const api = getMuseIsleApi()
    if (!api) return
    try {
      const messages = await api.rooms.getMessages(roomId)
      set((state) => ({
        roomMessages: { ...state.roomMessages, [roomId]: messages }
      }))
    } catch {
      // ignore
    }
  },

  toggleStandaloneCollapsed: () => {
    set((state) => ({ standaloneCollapsed: !state.standaloneCollapsed }))
  },

  toggleProviderCollapsed: (provider) => {
    set((state) => ({
      collapsedProviders: {
        ...state.collapsedProviders,
        [provider]: !state.collapsedProviders[provider]
      }
    }))
  },

  setTheme: async (theme) => {
    applyThemeToDocument(theme)
    set((state) => ({
      theme,
      settings: { ...state.settings, theme }
    }))
    const api = getMuseIsleApi()
    if (api) {
      await api.settings.update({ theme }).catch(() => undefined)
    }
  },

  acquireOverlayLock: () => {
    set((state) => ({ overlayLockCount: state.overlayLockCount + 1 }))
    let released = false
    return () => {
      if (released) return
      released = true
      set((state) => ({ overlayLockCount: Math.max(0, state.overlayLockCount - 1) }))
    }
  },

  openCreateAccountModal: (defaultVisibility = 'team', defaultProvider = 'muse') => {
    const resolvedProvider = resolveAccountProvider(defaultProvider)
    const spec = getSiteProviderSpec(resolvedProvider)
    set({
      accountModal: {
        open: true,
        mode: 'create',
        defaultProvider: resolvedProvider,
        defaultVisibility: spec.supportsTeamMode ? defaultVisibility : 'standalone'
      }
    })
  },

  openEditAccountModal: (accountId) => {
    set({
      accountModal: { open: true, mode: 'edit', accountId }
    })
  },

  closeAccountModal: () => {
    set({ accountModal: { open: false, mode: 'create' } })
  },

  openVisibilityModal: (accountId, targetVisibility) => {
    set({
      visibilityModal: { open: true, accountId, targetVisibility }
    })
  },

  closeVisibilityModal: () => {
    set({ visibilityModal: { open: false, accountId: null, targetVisibility: 'standalone' } })
  },

  openCommandPalette: (initialQuery = '') => {
    set({ commandPaletteOpen: true, commandPaletteInitialQuery: initialQuery })
  },

  closeCommandPalette: () => {
    set({ commandPaletteOpen: false, commandPaletteInitialQuery: '' })
  },

  pushToast: (toast) => {
    const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    set((state) => ({
      toasts: [...state.toasts.slice(-3), { ...toast, id }]
    }))
    if (typeof window !== 'undefined') {
      window.setTimeout(() => {
        get().dismissToast(id)
      }, 4800)
    }
  },

  dismissToast: (id) => {
    set((state) => ({
      toasts: state.toasts.filter((item) => item.id !== id)
    }))
  },

  dismissIsolationAlert: (accountId) => {
    set((state) => ({
      isolationAlerts: state.isolationAlerts.filter((item) => item.accountId !== accountId)
    }))
  },

  refreshAccounts: async () => {
    const api = getMuseIsleApi()
    if (!api) return
    const [accounts, proxies, rooms] = await Promise.all([
      api.accounts.list(),
      api.proxies.list(),
      api.rooms.list()
    ])
    set({ accounts, proxies, rooms })
  },

  createAccount: async (input) => {
    const api = getMuseIsleApi()
    if (!api) return null
    const created = await api.accounts.create(input)
    await get().refreshAccounts()
    const createdSpec = getSiteProviderSpec(created)
    set((state) => ({
      selectedAccountId: created.id,
      activeRoute: 'muse',
      collapsedProviders: {
        ...state.collapsedProviders,
        [createdSpec.id]: false
      }
    }))
    get().pushToast({
      tone: 'success',
      title: `已创建 ${createdSpec.name} 账号「${created.name}」`,
      detail: !createdSpec.supportsTeamMode
        ? '已启用独立隔离模式（不挂载协作脚本 · 独立代理与指纹）'
        : created.visibility === 'standalone'
          ? '已启用独立不可见隔离模式（不挂载协作脚本）'
          : '已加入协作团队'
    })
    return created
  },

  updateAccount: async (accountId, patch) => {
    const api = getMuseIsleApi()
    if (!api) return null
    const updated = await api.accounts.update(accountId, patch)
    set((state) => ({
      accounts: upsertById(state.accounts, updated)
    }))
    if (
      patch.visibility !== undefined ||
      patch.proxySlotId !== undefined ||
      patch.proxyPoolId !== undefined
    ) {
      await get().refreshAccounts()
    }
    return updated
  },

  deleteAccount: async (accountId) => {
    const api = getMuseIsleApi()
    if (!api) return
    const target = get().accounts.find((a) => a.id === accountId)
    await api.accounts.delete(accountId, { clearPartition: true })
    await get().refreshAccounts()
    set((state) => {
      const nextAccounts = state.accounts.filter((a) => a.id !== accountId)
      const nextSelected =
        state.selectedAccountId === accountId
          ? (nextAccounts[0]?.id ?? null)
          : state.selectedAccountId
      const nextSecondary = state.secondaryAccountId === accountId ? null : state.secondaryAccountId
      return {
        accounts: nextAccounts,
        selectedAccountId: nextSelected,
        secondaryAccountId: nextSecondary,
        splitViewEnabled: nextSecondary ? state.splitViewEnabled : false,
        activeRoute: nextSelected ? state.activeRoute : 'orchestrator'
      }
    })
    get().pushToast({
      tone: 'info',
      title: `已删除账号${target ? `「${target.name}」` : ''}`,
      detail: '独立会话分区已清除'
    })
  },

  quarantineAccount: async (accountId, reason) => {
    const api = getMuseIsleApi()
    if (!api) return
    const res = await api.accounts.quarantine(accountId, reason ?? '用户手动标记异常隔离')
    const affectedCount = res.affectedAccountIds?.length ?? 0
    if (affectedCount > 0) {
      const [accounts, proxies] = await Promise.all([api.accounts.list(), api.proxies.list()])
      set({ accounts, proxies })
    } else {
      set((state) => ({
        accounts: upsertById(state.accounts, res.account),
        proxies: res.proxySlot ? upsertById(state.proxies, res.proxySlot) : state.proxies
      }))
    }
    get().pushToast({
      tone: 'warning',
      title: `已冻结并隔离「${res.account.name}」`,
      detail: res.proxySlot
        ? affectedCount > 0
          ? `对应代理槽位已移入隔离池，同代理其余 ${affectedCount} 个账号已解绑并断网保护`
          : '对应代理槽位已移入隔离池，防止连坐复用'
        : '账号视图已断开'
    })
  },

  restoreAccount: async (accountId) => {
    const api = getMuseIsleApi()
    if (!api) return
    const restored = await api.accounts.restore(accountId)
    set((state) => ({
      accounts: upsertById(state.accounts, restored)
    }))
    get().pushToast({
      tone: 'success',
      title: `已恢复账号「${restored.name}」`
    })
  },

  refreshProxies: async () => {
    const api = getMuseIsleApi()
    if (!api) return
    const proxies = await api.proxies.list()
    set({ proxies })
  },

  refreshProxyPools: async () => {
    const api = getMuseIsleApi()
    if (!api) return
    const proxyPools = await api.proxies.listPools()
    set({ proxyPools })
  },

  createProxyPool: async (input) => {
    const api = getMuseIsleApi()
    if (!api) return null
    const pool = await api.proxies.createPool(input)
    set((state) => ({ proxyPools: upsertById(state.proxyPools, pool) }))
    get().pushToast({
      tone: 'success',
      title: `已新建代理池「${pool.name}」`
    })
    return pool
  },

  updateProxyPool: async (poolId, patch) => {
    const api = getMuseIsleApi()
    if (!api) return null
    const pool = await api.proxies.updatePool(poolId, patch)
    set((state) => ({ proxyPools: upsertById(state.proxyPools, pool) }))
    get().pushToast({
      tone: 'success',
      title: `已保存代理池「${pool.name}」配置`
    })
    return pool
  },

  deleteProxyPool: async (poolId, opts) => {
    const api = getMuseIsleApi()
    if (!api) return
    const target = get().proxyPools.find((p) => p.id === poolId)
    const res = await api.proxies.deletePool(poolId, opts)
    const accounts = await api.accounts.list()
    set({ proxyPools: res.pools, proxies: res.items, accounts })
    get().pushToast({
      tone: 'info',
      title: `已删除代理池${target ? `「${target.name}」` : ''}`,
      detail: opts?.deleteSlots ? '池内节点已一并删除' : '池内节点已安全移回默认代理池'
    })
  },

  syncProxyPool: async (poolId, opts) => {
    const api = getMuseIsleApi()
    if (!api) return null
    const res = await api.proxies.syncPool(poolId, opts)
    set({ proxies: res.items, proxyPools: res.pools })
    const parts = [`新增 ${res.added}`, `更新 ${res.updated}`]
    if (res.removed > 0) parts.push(`清理失效 ${res.removed}`)
    if (res.probed !== undefined) {
      parts.push(
        `检测 ${res.probed}（未送中 ${res.cleanCount ?? 0} / 送中 ${res.cnLeakedCount ?? 0}）`
      )
    }
    get().pushToast({
      tone: (res.cnLeakedCount ?? 0) > 0 ? 'warning' : 'success',
      title: `代理池「${res.pool.name}」刷新完成`,
      detail: parts.join(' · ')
    })
    return res
  },

  moveSlotsToPool: async (slotIds, targetPoolId) => {
    const api = getMuseIsleApi()
    if (!api) return
    const items = await api.proxies.moveSlotsToPool(slotIds, targetPoolId)
    set({ proxies: items })
    const targetPool = get().proxyPools.find((p) => p.id === targetPoolId)
    get().pushToast({
      tone: 'success',
      title: `已移动 ${slotIds.length} 个节点到「${targetPool?.name ?? targetPoolId}」`
    })
  },

  importProxies: async (rawText, defaultScheme, poolId, newPoolName) => {
    const api = getMuseIsleApi()
    if (!api) return 0
    const res = await api.proxies.import(rawText, defaultScheme, poolId, newPoolName)
    set({ proxies: res.items, proxyPools: res.pools })
    const targetPool = res.pools.find((p) => p.id === res.poolId)
    get().pushToast({
      tone: 'success',
      title: `成功导入 ${res.added} 条代理到「${targetPool?.name ?? '默认代理池'}」`,
      detail: `所有代理池累计 ${res.total} 个槽位`
    })
    return res.added
  },

  addProxy: async (input) => {
    const api = getMuseIsleApi()
    if (!api) return null
    const slot = await api.proxies.add(input)
    set((state) => ({ proxies: upsertById(state.proxies, slot) }))
    return slot
  },

  removeProxy: async (slotId) => {
    const api = getMuseIsleApi()
    if (!api) return
    const items = await api.proxies.remove(slotId)
    const accounts = await api.accounts.list()
    set({ proxies: items, accounts })
  },

  quarantineProxy: async (slotId, reason) => {
    const api = getMuseIsleApi()
    if (!api) return
    const slot = await api.proxies.quarantine(slotId, reason)
    const accounts = await api.accounts.list()
    set((state) => ({ proxies: upsertById(state.proxies, slot), accounts }))
  },

  unquarantineProxy: async (slotId) => {
    const api = getMuseIsleApi()
    if (!api) return
    const slot = await api.proxies.unquarantine(slotId)
    set((state) => ({ proxies: upsertById(state.proxies, slot) }))
  },

  assignProxy: async (accountId, slotId) => {
    const api = getMuseIsleApi()
    if (!api) return
    const res = await api.proxies.assign(accountId, slotId)
    set((state) => ({
      accounts: upsertById(state.accounts, res.account),
      proxies: upsertById(state.proxies, res.slot)
    }))
  },

  releaseProxy: async (accountId) => {
    const api = getMuseIsleApi()
    if (!api) return
    const acc = await api.proxies.release(accountId)
    const proxies = await api.proxies.list()
    set((state) => ({
      accounts: upsertById(state.accounts, acc),
      proxies
    }))
  },

  autoAssignProxies: async (poolId) => {
    const api = getMuseIsleApi()
    if (!api) return 0
    const res = await api.proxies.autoAssign(poolId)
    const accounts = await api.accounts.list()
    set({ proxies: res.items, accounts })
    const poolName = poolId ? get().proxyPools.find((p) => p.id === poolId)?.name : undefined
    get().pushToast({
      tone: 'success',
      title: `自动分配完成，共绑定 ${res.assignedCount} 个账号`,
      detail: poolName ? `来源代理池：${poolName}` : undefined
    })
    return res.assignedCount
  },

  probeProxy: async (slotId) => {
    const api = getMuseIsleApi()
    if (!api) return null
    const result = await api.proxies.probe(slotId)
    await get().refreshProxies()
    return result
  },

  probeAllProxies: async (slotIds) => {
    const api = getMuseIsleApi()
    if (!api) return
    const results = await api.proxies.probeAll(slotIds)
    await get().refreshProxies()
    const values = Object.values(results)
    const reachable = values.filter((r) => r.ok).length
    const clean = values.filter((r) => r.ok && r.cnLeakStatus === 'clean').length
    const cnLeaked = values.filter((r) => r.ok && r.cnLeakStatus === 'cn_leaked').length
    const hasCnChecks = values.some((r) => Boolean(r.cnLeakStatus))
    get().pushToast({
      tone: cnLeaked > 0 ? 'warning' : 'success',
      title: `代理池批量探活完成（可用 ${reachable}/${values.length}）`,
      detail: hasCnChecks ? `未送中 ${clean} · 送中(CN) ${cnLeaked}` : undefined
    })
  },

  sendOrchestratorMessage: async (prompt) => {
    const trimmed = prompt.trim()
    if (!trimmed) return
    const api = getMuseIsleApi()
    if (!api) return

    const sessionId = get().orchestratorSessionId
    const optimisticUser: OrchestratorMessage = {
      id: `local-user-${Date.now()}`,
      sessionId,
      role: 'user',
      content: trimmed,
      createdAt: Date.now()
    }
    set((state) => ({
      orchestratorStreaming: true,
      orchestratorMessages: [...state.orchestratorMessages, optimisticUser]
    }))

    try {
      const reply = await api.orchestrator.sendMessage(sessionId, trimmed)
      const history = await api.orchestrator.getHistory(sessionId).catch(() => null)
      if (history) {
        set({ orchestratorMessages: history, orchestratorStreaming: false })
      } else {
        set((state) => ({
          orchestratorMessages: upsertById(state.orchestratorMessages, reply),
          orchestratorStreaming: false
        }))
      }
    } catch (err) {
      set((state) => ({
        orchestratorStreaming: false,
        orchestratorMessages: [
          ...state.orchestratorMessages,
          {
            id: `err-${Date.now()}`,
            sessionId,
            role: 'system',
            content: `发送失败：${err instanceof Error ? err.message : String(err)}`,
            createdAt: Date.now()
          }
        ]
      }))
    }
  },

  cancelOrchestratorRun: async () => {
    const api = getMuseIsleApi()
    if (!api) return
    await api.orchestrator.cancelRun(get().orchestratorSessionId).catch(() => undefined)
    set({ orchestratorStreaming: false })
  },

  clearOrchestratorHistory: async () => {
    const api = getMuseIsleApi()
    if (!api) return
    await api.orchestrator.clearHistory(get().orchestratorSessionId)
    set({ orchestratorMessages: [] })
  },

  updateOrchestratorConfig: async (patch) => {
    const api = getMuseIsleApi()
    if (!api) return
    const updated = await api.orchestrator.updateConfig(patch)
    set((state) => ({
      settings: {
        ...state.settings,
        orchestrator: updated
      }
    }))
    get().pushToast({
      tone: 'success',
      title: '协调者模型配置已保存'
    })
  },

  refreshRooms: async () => {
    const api = getMuseIsleApi()
    if (!api) return
    const rooms = await api.rooms.list()
    set({ rooms })
  },

  createRoom: async (input) => {
    const api = getMuseIsleApi()
    if (!api) return null
    const room = await api.rooms.create(input)
    set((state) => ({
      rooms: [...state.rooms, room],
      selectedRoomId: room.id,
      activeRoute: 'rooms'
    }))
    get().pushToast({
      tone: 'success',
      title: `已创建协作群聊「${room.name}」`
    })
    return room
  },

  updateRoom: async (roomId, patch) => {
    const api = getMuseIsleApi()
    if (!api) return null
    const room = await api.rooms.update(roomId, patch)
    set((state) => ({
      rooms: upsertById(state.rooms, room)
    }))
    return room
  },

  deleteRoom: async (roomId) => {
    const api = getMuseIsleApi()
    if (!api) return
    await api.rooms.delete(roomId)
    set((state) => {
      const rooms = state.rooms.filter((r) => r.id !== roomId)
      const nextSelected =
        state.selectedRoomId === roomId ? (rooms[0]?.id ?? null) : state.selectedRoomId
      return { rooms, selectedRoomId: nextSelected }
    })
  },

  sendRoomMessage: async (roomId, content) => {
    const trimmed = content.trim()
    if (!trimmed) return
    const api = getMuseIsleApi()
    if (!api) return
    const message = await api.rooms.sendMessage(roomId, trimmed)
    set((state) => ({
      roomMessages: {
        ...state.roomMessages,
        [roomId]: upsertById(state.roomMessages[roomId] ?? [], message)
      }
    }))
  },

  updateAppSettings: async (patch) => {
    const api = getMuseIsleApi()
    if (!api) return
    const updated = await api.settings.update(patch)
    if (patch.theme) {
      applyThemeToDocument(patch.theme)
    }
    set({ settings: updated, theme: updated.theme })
  },

  refreshMcpStatus: async () => {
    const api = getMuseIsleApi()
    if (!api) return
    const [mcpStatus, approvals] = await Promise.all([api.mcp.getStatus(), api.mcp.listApprovals()])
    set({
      mcpStatus,
      pendingApprovals: approvals.filter((item) => item.decision === 'pending')
    })
  },

  toggleMcpServer: async (enable) => {
    const api = getMuseIsleApi()
    if (!api) return
    const status = enable ? await api.mcp.start() : await api.mcp.stop()
    set((state) => ({
      mcpStatus: status,
      settings: {
        ...state.settings,
        mcp: { ...state.settings.mcp, enabled: status.running }
      }
    }))
    get().pushToast({
      tone: status.running ? 'success' : 'info',
      title: status.running
        ? `本地 MCP 服务已启动 (127.0.0.1:${status.port})`
        : '本地 MCP 服务已停止'
    })
  },

  resolveMcpApproval: async (approvalId, decision) => {
    const api = getMuseIsleApi()
    if (!api) return
    await api.mcp.resolveApproval(approvalId, decision)
    set((state) => ({
      pendingApprovals: state.pendingApprovals.filter((req) => req.id !== approvalId)
    }))
    get().pushToast({
      tone: decision === 'approved' ? 'success' : 'info',
      title: decision === 'approved' ? '已批准外部 MCP 任务派发' : '已拒绝外部 MCP 任务派发'
    })
  }
}))
