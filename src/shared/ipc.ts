/**
 * Cross-process Electron IPC channel registry and typed MuseIsleApi contract.
 *
 * Responsibility: define all IPC channel names, event payloads, and typed request/response signatures shared by main, preload, and renderer
 * Features: Electron IPC contract
 * Depends on: shared/types
 */

import type {
  AccountRuntimeSnapshot,
  AppSettings,
  CreateAccountInput,
  CreateProxyPoolInput,
  DiaryEntrySummary,
  ExitIpCollisionCheck,
  McpApprovalDecision,
  McpApprovalRequest,
  McpSettings,
  MemorySearchHit,
  MemorySettings,
  MuseAccount,
  NetworkAuditSnapshot,
  OrchestratorConfig,
  OrchestratorConfigUpdateInput,
  OrchestratorMessage,
  OrchestratorTestResult,
  ProxyCoreStatus,
  ProxyCredentials,
  ProxyPool,
  ProxyProbeResult,
  ProxyScheme,
  ProxySlot,
  Room,
  RoomMessage,
  RoomMode,
  RuntimeStatusSnapshot,
  SplitViewLayout,
  SubscriptionCheckInput,
  SubscriptionCheckResult,
  SubscriptionImportInput,
  SubscriptionImportResult,
  SubscriptionPreviewInput,
  SubscriptionPreviewResult,
  SyncProxyPoolOptions,
  SyncProxyPoolResult,
  SystemProxyDetectionResult,
  TaskRecord,
  UpdateAccountInput,
  UpdateProxyPoolInput,
  ViewBounds
} from './types'

export const IPC_CHANNELS = {
  accounts: {
    list: 'museisle:accounts:list',
    create: 'museisle:accounts:create',
    update: 'museisle:accounts:update',
    delete: 'museisle:accounts:delete',
    quarantine: 'museisle:accounts:quarantine',
    restore: 'museisle:accounts:restore',
    networkAudit: 'museisle:accounts:network-audit',
    checkCollision: 'museisle:accounts:check-collision',
    syncAvatar: 'museisle:accounts:sync-avatar',
    clearAvatar: 'museisle:accounts:clear-avatar'
  },
  proxies: {
    list: 'museisle:proxies:list',
    listPools: 'museisle:proxies:pools-list',
    createPool: 'museisle:proxies:pools-create',
    updatePool: 'museisle:proxies:pools-update',
    deletePool: 'museisle:proxies:pools-delete',
    syncPool: 'museisle:proxies:pools-sync',
    moveSlotsToPool: 'museisle:proxies:move-to-pool',
    import: 'museisle:proxies:import',
    add: 'museisle:proxies:add',
    remove: 'museisle:proxies:remove',
    quarantine: 'museisle:proxies:quarantine',
    unquarantine: 'museisle:proxies:unquarantine',
    assign: 'museisle:proxies:assign',
    release: 'museisle:proxies:release',
    autoAssign: 'museisle:proxies:auto-assign',
    probe: 'museisle:proxies:probe',
    probeAll: 'museisle:proxies:probe-all',
    detectSystem: 'museisle:proxies:detect-system',
    getCoreStatus: 'museisle:proxies:core-status',
    ensureCore: 'museisle:proxies:core-ensure',
    pickSubscriptionFile: 'museisle:proxies:subscription-pick-file',
    previewSubscription: 'museisle:proxies:subscription-preview',
    checkSubscription: 'museisle:proxies:subscription-check',
    importSubscription: 'museisle:proxies:subscription-import'
  },
  views: {
    activate: 'museisle:views:activate',
    setBounds: 'museisle:views:set-bounds',
    hideAll: 'museisle:views:hide-all',
    setSplitLayout: 'museisle:views:set-split-layout',
    reload: 'museisle:views:reload',
    openDevTools: 'museisle:views:open-devtools',
    navigate: 'museisle:views:navigate',
    destroy: 'museisle:views:destroy',
    getRuntimeStatus: 'museisle:views:runtime-status'
  },
  orchestrator: {
    getConfig: 'museisle:orchestrator:get-config',
    updateConfig: 'museisle:orchestrator:update-config',
    testConnection: 'museisle:orchestrator:test-connection',
    listModels: 'museisle:orchestrator:list-models',
    sendMessage: 'museisle:orchestrator:send-message',
    getHistory: 'museisle:orchestrator:get-history',
    clearHistory: 'museisle:orchestrator:clear-history',
    cancelRun: 'museisle:orchestrator:cancel-run',
    listTasks: 'museisle:orchestrator:list-tasks',
    cancelTask: 'museisle:orchestrator:cancel-task'
  },
  rooms: {
    list: 'museisle:rooms:list',
    create: 'museisle:rooms:create',
    update: 'museisle:rooms:update',
    delete: 'museisle:rooms:delete',
    getMessages: 'museisle:rooms:get-messages',
    sendMessage: 'museisle:rooms:send-message'
  },
  memory: {
    getSettings: 'museisle:memory:get-settings',
    updateSettings: 'museisle:memory:update-settings',
    readCoreMemory: 'museisle:memory:read-core',
    writeCoreMemory: 'museisle:memory:write-core',
    readMuseArchive: 'museisle:memory:read-muse',
    listDiaries: 'museisle:memory:list-diaries',
    readDiary: 'museisle:memory:read-diary',
    writeDiary: 'museisle:memory:write-diary',
    summarizeDiary: 'museisle:memory:summarize-diary',
    search: 'museisle:memory:search',
    eraseAccountHistory: 'museisle:memory:erase-account'
  },
  mcp: {
    getSettings: 'museisle:mcp:get-settings',
    updateSettings: 'museisle:mcp:update-settings',
    start: 'museisle:mcp:start',
    stop: 'museisle:mcp:stop',
    getStatus: 'museisle:mcp:get-status',
    rotateToken: 'museisle:mcp:rotate-token',
    getClientSnippets: 'museisle:mcp:client-snippets',
    listApprovals: 'museisle:mcp:list-approvals',
    resolveApproval: 'museisle:mcp:resolve-approval'
  },
  settings: {
    get: 'museisle:settings:get',
    update: 'museisle:settings:update'
  },
  events: {
    runtimeUpdated: 'museisle:event:runtime-updated',
    accountUpdated: 'museisle:event:account-updated',
    taskUpdated: 'museisle:event:task-updated',
    orchestratorStream: 'museisle:event:orchestrator-stream',
    roomMessage: 'museisle:event:room-message',
    mcpApprovalRequested: 'museisle:event:mcp-approval-requested',
    mcpStatusChanged: 'museisle:event:mcp-status-changed',
    isolationAlert: 'museisle:event:isolation-alert'
  }
} as const

/** Internal IPC channels used exclusively by `museTeamPreload.ts` (never attached to `standalone`). */
export { MUSE_TEAM_BRIDGE_CHANNELS } from './teamBridgeChannels'

export interface OrchestratorStreamEvent {
  sessionId: string
  messageId: string
  kind: 'delta' | 'tool_call' | 'tool_result' | 'done' | 'error'
  delta?: string
  toolName?: string
  toolArgs?: Record<string, unknown>
  toolResult?: string
  error?: string
  message?: OrchestratorMessage
}

export interface IsolationAlertEvent {
  severity: 'warning' | 'critical'
  accountId: string
  code:
    | 'exit_ip_collision'
    | 'direct_ip_leak_blocked'
    | 'cn_leak_blocked'
    | 'proxy_fail_closed'
    | 'proxy_failover_switched'
    | 'proxy_node_unreachable'
    | 'account_quarantined'
    | 'shared_proxy_quarantined'
    | 'adapter_degraded'
    | 'tun_bypass_inactive'
  message: string
  detail?: Record<string, unknown>
  timestamp: number
}

export interface McpServerStatus {
  running: boolean
  host: '127.0.0.1'
  port: number
  endpointUrl: string
  routingPolicy: McpSettings['routingPolicy']
  approvalMode: McpSettings['approvalMode']
  hasToken: boolean
  tokenPreview?: string
  pendingApprovals: number
  lastError?: string
}

export interface McpClientSnippets {
  claudeCode: string
  codex: string
  httpEndpoint: string
  token: string
}

export interface MuseIsleApi {
  platform: string
  versions: {
    electron: string
    chrome: string
    node: string
  }
  accounts: {
    list: () => Promise<MuseAccount[]>
    create: (input: CreateAccountInput) => Promise<MuseAccount>
    update: (accountId: string, patch: UpdateAccountInput) => Promise<MuseAccount>
    delete: (accountId: string, opts?: { clearPartition?: boolean }) => Promise<void>
    quarantine: (
      accountId: string,
      reason?: string
    ) => Promise<{
      account: MuseAccount
      proxySlot?: ProxySlot
      affectedAccountIds?: string[]
    }>
    restore: (accountId: string) => Promise<MuseAccount>
    networkAudit: (accountId: string) => Promise<NetworkAuditSnapshot>
    checkCollision: (accountId: string) => Promise<ExitIpCollisionCheck>
    syncAvatar: (accountId: string) => Promise<{
      updated: boolean
      found: boolean
      account?: MuseAccount
    }>
    clearAvatar: (accountId: string) => Promise<MuseAccount>
  }
  proxies: {
    list: () => Promise<ProxySlot[]>
    listPools: () => Promise<ProxyPool[]>
    createPool: (input: CreateProxyPoolInput) => Promise<ProxyPool>
    updatePool: (poolId: string, patch: UpdateProxyPoolInput) => Promise<ProxyPool>
    deletePool: (
      poolId: string,
      opts?: { deleteSlots?: boolean }
    ) => Promise<{ pools: ProxyPool[]; items: ProxySlot[] }>
    syncPool: (poolId: string, opts?: SyncProxyPoolOptions) => Promise<SyncProxyPoolResult>
    moveSlotsToPool: (slotIds: string[], targetPoolId: string) => Promise<ProxySlot[]>
    import: (
      rawText: string,
      defaultScheme?: ProxyScheme,
      poolId?: string,
      newPoolName?: string
    ) => Promise<{
      added: number
      total: number
      poolId: string
      items: ProxySlot[]
      pools: ProxyPool[]
    }>
    add: (input: ProxyCredentials & { label?: string; poolId?: string }) => Promise<ProxySlot>
    remove: (slotId: string) => Promise<ProxySlot[]>
    quarantine: (slotId: string, reason?: string) => Promise<ProxySlot>
    unquarantine: (slotId: string) => Promise<ProxySlot>
    assign: (
      accountId: string,
      slotId: string
    ) => Promise<{ account: MuseAccount; slot: ProxySlot }>
    release: (accountId: string) => Promise<MuseAccount>
    autoAssign: (poolId?: string) => Promise<{ assignedCount: number; items: ProxySlot[] }>
    probe: (slotId: string) => Promise<ProxyProbeResult>
    probeAll: (slotIds?: string[]) => Promise<Record<string, ProxyProbeResult>>
    detectSystem: () => Promise<SystemProxyDetectionResult>
    getCoreStatus: () => Promise<ProxyCoreStatus>
    ensureCore: (opts?: { forceDownload?: boolean }) => Promise<ProxyCoreStatus>
    pickSubscriptionFile: () => Promise<{ canceled: boolean; fileName?: string; content?: string }>
    previewSubscription: (input: SubscriptionPreviewInput) => Promise<SubscriptionPreviewResult>
    checkSubscription: (input: SubscriptionCheckInput) => Promise<SubscriptionCheckResult>
    importSubscription: (input: SubscriptionImportInput) => Promise<SubscriptionImportResult>
  }
  views: {
    activate: (
      accountId: string,
      bounds: ViewBounds,
      slot?: 'primary' | 'secondary'
    ) => Promise<AccountRuntimeSnapshot>
    setBounds: (bounds: { primary?: ViewBounds; secondary?: ViewBounds }) => void
    hideAll: () => Promise<void>
    setSplitLayout: (layout: SplitViewLayout) => Promise<SplitViewLayout>
    reload: (accountId: string) => Promise<void>
    openDevTools: (accountId: string) => Promise<void>
    navigate: (accountId: string, url: string) => Promise<void>
    destroy: (accountId: string) => Promise<void>
    getRuntimeStatus: () => Promise<RuntimeStatusSnapshot>
  }
  orchestrator: {
    getConfig: () => Promise<OrchestratorConfig>
    updateConfig: (patch: OrchestratorConfigUpdateInput) => Promise<OrchestratorConfig>
    testConnection: (draft?: OrchestratorConfigUpdateInput) => Promise<OrchestratorTestResult>
    listModels: (draft?: OrchestratorConfigUpdateInput) => Promise<string[]>
    sendMessage: (sessionId: string, prompt: string) => Promise<OrchestratorMessage>
    getHistory: (sessionId?: string) => Promise<OrchestratorMessage[]>
    clearHistory: (sessionId?: string) => Promise<void>
    cancelRun: (sessionId: string) => Promise<void>
    listTasks: (filter?: {
      accountId?: string
      status?: TaskRecord['status']
    }) => Promise<TaskRecord[]>
    cancelTask: (taskId: string) => Promise<TaskRecord | null>
  }
  rooms: {
    list: () => Promise<Room[]>
    create: (input: {
      name: string
      description?: string
      mode?: RoomMode
      memberAccountIds: string[]
      orchestratorEnabled?: boolean
    }) => Promise<Room>
    update: (
      roomId: string,
      patch: Partial<
        Pick<Room, 'name' | 'description' | 'mode' | 'memberAccountIds' | 'orchestratorEnabled'>
      >
    ) => Promise<Room>
    delete: (roomId: string) => Promise<void>
    getMessages: (roomId: string) => Promise<RoomMessage[]>
    sendMessage: (roomId: string, content: string) => Promise<RoomMessage>
  }
  memory: {
    getSettings: () => Promise<MemorySettings>
    updateSettings: (patch: Partial<MemorySettings>) => Promise<MemorySettings>
    readCoreMemory: () => Promise<string>
    writeCoreMemory: (markdown: string) => Promise<void>
    readMuseArchive: (accountId: string) => Promise<string>
    listDiaries: () => Promise<DiaryEntrySummary[]>
    readDiary: (date: string) => Promise<string>
    writeDiary: (date: string, markdown: string) => Promise<void>
    summarizeDiary: (date: string) => Promise<{ date: string; summary: string }>
    search: (
      query: string,
      opts?: { limit?: number; dateFrom?: string; dateTo?: string }
    ) => Promise<MemorySearchHit[]>
    eraseAccountHistory: (accountId: string) => Promise<{ removedEntries: number }>
  }
  mcp: {
    getSettings: () => Promise<McpSettings>
    updateSettings: (patch: Partial<Omit<McpSettings, 'bearerTokenRef'>>) => Promise<McpSettings>
    start: () => Promise<McpServerStatus>
    stop: () => Promise<McpServerStatus>
    getStatus: () => Promise<McpServerStatus>
    rotateToken: () => Promise<{ tokenPreview: string }>
    getClientSnippets: () => Promise<McpClientSnippets>
    listApprovals: () => Promise<McpApprovalRequest[]>
    resolveApproval: (
      approvalId: string,
      decision: Extract<McpApprovalDecision, 'approved' | 'denied'>
    ) => Promise<McpApprovalRequest | null>
  }
  settings: {
    get: () => Promise<AppSettings>
    update: (patch: Partial<AppSettings>) => Promise<AppSettings>
  }
  events: {
    onRuntimeUpdated: (listener: (snapshot: RuntimeStatusSnapshot) => void) => () => void
    onAccountUpdated: (listener: (account: MuseAccount) => void) => () => void
    onTaskUpdated: (listener: (task: TaskRecord) => void) => () => void
    onOrchestratorStream: (listener: (event: OrchestratorStreamEvent) => void) => () => void
    onRoomMessage: (listener: (message: RoomMessage) => void) => () => void
    onMcpApprovalRequested: (listener: (request: McpApprovalRequest) => void) => () => void
    onMcpStatusChanged: (listener: (status: McpServerStatus) => void) => () => void
    onIsolationAlert: (listener: (alert: IsolationAlertEvent) => void) => () => void
  }
}

declare global {
  interface Window {
    museisle: MuseIsleApi
  }
}
