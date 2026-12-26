/**
 * Renderer store actions for Orchestrator, Rooms, Global Settings, and Local MCP Server.
 *
 * Responsibility: wrap IPC calls for orchestrator messaging, room collaboration, app settings, and MCP control
 * Features: Orchestrator chat, Rooms messaging, settings persistence, MCP start/stop & approvals
 * Depends on: types, ipcClient, storeTypes
 */

import type { OrchestratorMessage } from '@shared/types'
import { getMuseIsleApi } from '@/lib/ipcClient'
import {
  applyThemeToDocument,
  upsertById,
  type AppStoreState,
  type StoreGet,
  type StoreSet
} from './storeTypes'

type WorkspaceActions = Pick<
  AppStoreState,
  | 'sendOrchestratorMessage'
  | 'cancelOrchestratorRun'
  | 'clearOrchestratorHistory'
  | 'updateOrchestratorConfig'
  | 'refreshRooms'
  | 'createRoom'
  | 'updateRoom'
  | 'deleteRoom'
  | 'sendRoomMessage'
  | 'updateAppSettings'
  | 'refreshMcpStatus'
  | 'toggleMcpServer'
  | 'resolveMcpApproval'
>

function createOrchestratorActions(
  set: StoreSet,
  get: StoreGet
): Pick<
  AppStoreState,
  | 'sendOrchestratorMessage'
  | 'cancelOrchestratorRun'
  | 'clearOrchestratorHistory'
  | 'updateOrchestratorConfig'
> {
  return {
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
      set((state) => ({ settings: { ...state.settings, orchestrator: updated } }))
      get().pushToast({ tone: 'success', title: '协调者模型配置已保存' })
    }
  }
}

export function createWorkspaceSlice(set: StoreSet, get: StoreGet): WorkspaceActions {
  return {
    ...createOrchestratorActions(set, get),

    refreshRooms: async () => {
      const api = getMuseIsleApi()
      if (!api) return
      set({ rooms: await api.rooms.list() })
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
      get().pushToast({ tone: 'success', title: `已创建协作群聊「${room.name}」` })
      return room
    },

    updateRoom: async (roomId, patch) => {
      const api = getMuseIsleApi()
      if (!api) return null
      const room = await api.rooms.update(roomId, patch)
      set((state) => ({ rooms: upsertById(state.rooms, room) }))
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
      if (patch.theme) applyThemeToDocument(patch.theme)
      set({ settings: updated, theme: updated.theme })
    },

    refreshMcpStatus: async () => {
      const api = getMuseIsleApi()
      if (!api) return
      const [mcpStatus, approvals] = await Promise.all([
        api.mcp.getStatus(),
        api.mcp.listApprovals()
      ])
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
        settings: { ...state.settings, mcp: { ...state.settings.mcp, enabled: status.running } }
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
  }
}
