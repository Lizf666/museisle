/**
 * Renderer store bootstrap and main-process event subscriptions slice.
 *
 * Responsibility: hydrate initial workspace state from IPC and reconcile pushed runtime, orchestrator stream, MCP, and isolation alert events
 * Features: initial hydration, real-time IPC event sync, isolation alert toast mapping
 * Depends on: ipc, types, ipcClient, storeTypes
 */

import type { IsolationAlertEvent, OrchestratorStreamEvent } from '@shared/ipc'
import type {
  McpApprovalRequest,
  MuseAccount,
  OrchestratorMessage,
  ProxyPool,
  ProxySlot,
  Room,
  RoomMessage,
  RuntimeStatusSnapshot,
  TaskRecord
} from '@shared/types'
import { getMuseIsleApi } from '@/lib/ipcClient'
import {
  DEFAULT_MCP_STATUS,
  DEFAULT_SETTINGS,
  ORCHESTRATOR_SESSION_ID,
  applyThemeToDocument,
  upsertById,
  type AppStoreState,
  type StoreGet,
  type StoreSet
} from './storeTypes'

const MAX_ISOLATION_ALERTS = 20

const ISOLATION_ALERT_TITLES: Partial<Record<IsolationAlertEvent['code'], string>> = {
  exit_ip_collision: '检测到出口 IP 撞车，已拦截加载',
  direct_ip_leak_blocked: '已阻止直连泄漏风险',
  cn_leak_blocked: '检测到节点已送中（IG: CN），已拦截加载',
  proxy_failover_switched: '原节点不可用或送中，已自动切换同池未送中节点',
  proxy_fail_closed: '代理故障，已触发 Fail-Closed 断网保护',
  account_quarantined: '账号及代理已熔断隔离',
  shared_proxy_quarantined: '共享代理已熔断，同槽账号已断网保护',
  tun_bypass_inactive: '绕过本机 TUN 未生效',
  proxy_node_unreachable: '代理节点无响应'
}

function shouldKeepIsolationAlert(
  alert: IsolationAlertEvent,
  snapshot: RuntimeStatusSnapshot
): boolean {
  const accountRuntime = snapshot.accounts[alert.accountId]
  if (alert.code === 'tun_bypass_inactive') {
    return !accountRuntime || Boolean(accountRuntime.network.tunBypassIssue)
  }
  if (alert.code === 'proxy_node_unreachable') {
    return Boolean(accountRuntime?.network.nodeUnreachable)
  }
  if (alert.code !== 'adapter_degraded') return true
  return !accountRuntime || !accountRuntime.adapterHealthy
}

function applyDeltaStreamEvent(
  messages: OrchestratorMessage[],
  event: OrchestratorStreamEvent
): Partial<AppStoreState> {
  const idx = messages.findIndex((m) => m.id === event.messageId)
  if (idx === -1) {
    const newMsg: OrchestratorMessage = {
      id: event.messageId,
      sessionId: event.sessionId,
      role: 'assistant',
      content: event.delta ?? '',
      createdAt: Date.now()
    }
    return { orchestratorStreaming: true, orchestratorMessages: [...messages, newMsg] }
  }
  const next = messages.slice()
  const target = next[idx]!
  next[idx] = { ...target, content: target.content + (event.delta ?? '') }
  return { orchestratorStreaming: true, orchestratorMessages: next }
}

function applyToolResultStreamEvent(
  state: AppStoreState,
  event: OrchestratorStreamEvent
): AppStoreState | Partial<AppStoreState> {
  const idx = state.orchestratorMessages.findIndex((m) => m.id === event.messageId)
  if (idx !== -1) {
    const next = state.orchestratorMessages.slice()
    next[idx] = { ...next[idx]!, toolResult: event.toolResult ?? next[idx]!.toolResult }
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

function reduceOrchestratorStreamEvent(
  state: AppStoreState,
  event: OrchestratorStreamEvent
): AppStoreState | Partial<AppStoreState> {
  if (event.sessionId !== state.orchestratorSessionId) return state
  if (event.kind === 'delta') return applyDeltaStreamEvent(state.orchestratorMessages, event)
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
  if (event.kind === 'tool_result') return applyToolResultStreamEvent(state, event)
  if (event.kind === 'done') {
    const nextMessages = event.message
      ? upsertById(state.orchestratorMessages, event.message)
      : state.orchestratorMessages
    return { orchestratorStreaming: false, orchestratorMessages: nextMessages }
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
}

export function createEventSlice(
  set: StoreSet,
  get: StoreGet
): Pick<AppStoreState, 'bootstrap' | 'subscribeEvents'> {
  return {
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

      const unsubs: Array<() => void> = [
        api.events.onRuntimeUpdated((snapshot) => {
          set((state) => ({
            runtimeStatus: snapshot,
            isolationAlerts: state.isolationAlerts.filter((a) =>
              shouldKeepIsolationAlert(a, snapshot)
            )
          }))
        }),
        api.events.onAccountUpdated((account) => {
          set((state) => ({ accounts: upsertById(state.accounts, account) }))
        }),
        api.events.onTaskUpdated((task) => {
          set((state) => ({ tasks: upsertById(state.tasks, task) }))
        }),
        api.events.onOrchestratorStream((event) => {
          set((state) => reduceOrchestratorStreamEvent(state, event))
        }),
        api.events.onRoomMessage((message) => {
          set((state) => ({
            roomMessages: {
              ...state.roomMessages,
              [message.roomId]: upsertById(state.roomMessages[message.roomId] ?? [], message)
            }
          }))
        }),
        api.events.onMcpApprovalRequested((request) => {
          set((state) => {
            const filtered = state.pendingApprovals.filter((r) => r.id !== request.id)
            return {
              pendingApprovals: request.decision === 'pending' ? [request, ...filtered] : filtered
            }
          })
        }),
        api.events.onMcpStatusChanged((status) => set({ mcpStatus: status })),
        api.events.onIsolationAlert((alert) => {
          set((state) => {
            const deduped = state.isolationAlerts.filter(
              (item) => !(item.accountId === alert.accountId && item.code === alert.code)
            )
            return { isolationAlerts: [alert, ...deduped].slice(0, MAX_ISOLATION_ALERTS) }
          })
          get().pushToast({
            tone: alert.severity === 'critical' ? 'error' : 'warning',
            title: ISOLATION_ALERT_TITLES[alert.code] ?? '站点适配层降级提示',
            detail: alert.message
          })
        })
      ]

      return () => {
        for (const unsub of unsubs) {
          try {
            unsub()
          } catch {
            // ignore cleanup failures
          }
        }
      }
    }
  }
}
