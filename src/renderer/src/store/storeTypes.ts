/**
 * Shared renderer Zustand store types, defaults, theme helpers, and list upsert utility.
 *
 * Responsibility: centralize `AppStoreState` contract, initial fallback settings, and document theme sync
 * Features: renderer state management, light/dark theme resolution
 * Depends on: ipc, types, viewportLayout
 */

import type { IsolationAlertEvent, McpServerStatus } from '@shared/ipc'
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

export const DEFAULT_SETTINGS: AppSettings = {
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

export const DEFAULT_MCP_STATUS: McpServerStatus = {
  running: false,
  host: '127.0.0.1',
  port: 39281,
  endpointUrl: 'http://127.0.0.1:39281/mcp',
  routingPolicy: 'both',
  approvalMode: 'prompt_every_write',
  hasToken: false,
  pendingApprovals: 0
}

export const ORCHESTRATOR_SESSION_ID = 'default'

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

export function upsertById<T extends { id: string }>(items: T[], item: T): T[] {
  const idx = items.findIndex((entry) => entry.id === item.id)
  if (idx === -1) return [...items, item]
  const next = items.slice()
  next[idx] = item
  return next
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

export type StoreSet = (
  partial:
    Partial<AppStoreState> | ((state: AppStoreState) => AppStoreState | Partial<AppStoreState>)
) => void

export type StoreGet = () => AppStoreState
