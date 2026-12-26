/**
 * Typed Electron preload bridge exposing window.museisle IPC methods to the renderer.
 *
 * Responsibility: wrap ipcRenderer invoke/send/on calls behind the MuseIsleApi contract without leaking raw ipcRenderer
 * Features: renderer-to-main IPC bridge
 * Depends on: electron, shared/ipc, shared/types
 */

import { contextBridge, ipcRenderer } from 'electron'
import {
  IPC_CHANNELS,
  type IsolationAlertEvent,
  type McpServerStatus,
  type MuseIsleApi,
  type OrchestratorStreamEvent
} from '@shared/ipc'
import type {
  McpApprovalRequest,
  MuseAccount,
  RoomMessage,
  RuntimeStatusSnapshot,
  TaskRecord
} from '@shared/types'

function subscribe<T>(channel: string, listener: (payload: T) => void): () => void {
  const handler = (_event: unknown, payload: T) => listener(payload)
  ipcRenderer.on(channel, handler)
  return () => {
    ipcRenderer.removeListener(channel, handler)
  }
}

const api: MuseIsleApi = {
  platform: process.platform,
  versions: {
    electron: process.versions.electron ?? '',
    chrome: process.versions.chrome ?? '',
    node: process.versions.node ?? ''
  },
  accounts: {
    list: () => ipcRenderer.invoke(IPC_CHANNELS.accounts.list),
    create: (input) => ipcRenderer.invoke(IPC_CHANNELS.accounts.create, input),
    update: (accountId, patch) =>
      ipcRenderer.invoke(IPC_CHANNELS.accounts.update, accountId, patch),
    delete: (accountId, opts) => ipcRenderer.invoke(IPC_CHANNELS.accounts.delete, accountId, opts),
    quarantine: (accountId, reason) =>
      ipcRenderer.invoke(IPC_CHANNELS.accounts.quarantine, accountId, reason),
    restore: (accountId) => ipcRenderer.invoke(IPC_CHANNELS.accounts.restore, accountId),
    networkAudit: (accountId) => ipcRenderer.invoke(IPC_CHANNELS.accounts.networkAudit, accountId),
    checkCollision: (accountId) =>
      ipcRenderer.invoke(IPC_CHANNELS.accounts.checkCollision, accountId),
    syncAvatar: (accountId) => ipcRenderer.invoke(IPC_CHANNELS.accounts.syncAvatar, accountId),
    clearAvatar: (accountId) => ipcRenderer.invoke(IPC_CHANNELS.accounts.clearAvatar, accountId)
  },
  proxies: {
    list: () => ipcRenderer.invoke(IPC_CHANNELS.proxies.list),
    listPools: () => ipcRenderer.invoke(IPC_CHANNELS.proxies.listPools),
    createPool: (input) => ipcRenderer.invoke(IPC_CHANNELS.proxies.createPool, input),
    updatePool: (poolId, patch) =>
      ipcRenderer.invoke(IPC_CHANNELS.proxies.updatePool, poolId, patch),
    deletePool: (poolId, opts) => ipcRenderer.invoke(IPC_CHANNELS.proxies.deletePool, poolId, opts),
    syncPool: (poolId, opts) => ipcRenderer.invoke(IPC_CHANNELS.proxies.syncPool, poolId, opts),
    moveSlotsToPool: (slotIds, targetPoolId) =>
      ipcRenderer.invoke(IPC_CHANNELS.proxies.moveSlotsToPool, slotIds, targetPoolId),
    import: (rawText, defaultScheme, poolId, newPoolName) =>
      ipcRenderer.invoke(IPC_CHANNELS.proxies.import, rawText, defaultScheme, poolId, newPoolName),
    add: (input) => ipcRenderer.invoke(IPC_CHANNELS.proxies.add, input),
    remove: (slotId) => ipcRenderer.invoke(IPC_CHANNELS.proxies.remove, slotId),
    quarantine: (slotId, reason) =>
      ipcRenderer.invoke(IPC_CHANNELS.proxies.quarantine, slotId, reason),
    unquarantine: (slotId) => ipcRenderer.invoke(IPC_CHANNELS.proxies.unquarantine, slotId),
    assign: (accountId, slotId) =>
      ipcRenderer.invoke(IPC_CHANNELS.proxies.assign, accountId, slotId),
    release: (accountId) => ipcRenderer.invoke(IPC_CHANNELS.proxies.release, accountId),
    autoAssign: (poolId) => ipcRenderer.invoke(IPC_CHANNELS.proxies.autoAssign, poolId),
    probe: (slotId) => ipcRenderer.invoke(IPC_CHANNELS.proxies.probe, slotId),
    probeAll: (slotIds) => ipcRenderer.invoke(IPC_CHANNELS.proxies.probeAll, slotIds),
    detectSystem: () => ipcRenderer.invoke(IPC_CHANNELS.proxies.detectSystem),
    getCoreStatus: () => ipcRenderer.invoke(IPC_CHANNELS.proxies.getCoreStatus),
    ensureCore: (opts) => ipcRenderer.invoke(IPC_CHANNELS.proxies.ensureCore, opts),
    pickSubscriptionFile: () => ipcRenderer.invoke(IPC_CHANNELS.proxies.pickSubscriptionFile),
    previewSubscription: (input) =>
      ipcRenderer.invoke(IPC_CHANNELS.proxies.previewSubscription, input),
    checkSubscription: (input) => ipcRenderer.invoke(IPC_CHANNELS.proxies.checkSubscription, input),
    importSubscription: (input) =>
      ipcRenderer.invoke(IPC_CHANNELS.proxies.importSubscription, input)
  },
  views: {
    activate: (accountId, bounds, slot) =>
      ipcRenderer.invoke(IPC_CHANNELS.views.activate, accountId, bounds, slot),
    setBounds: (bounds) => {
      ipcRenderer.send(IPC_CHANNELS.views.setBounds, bounds)
    },
    hideAll: () => ipcRenderer.invoke(IPC_CHANNELS.views.hideAll),
    setSplitLayout: (layout) => ipcRenderer.invoke(IPC_CHANNELS.views.setSplitLayout, layout),
    reload: (accountId) => ipcRenderer.invoke(IPC_CHANNELS.views.reload, accountId),
    openDevTools: (accountId) => ipcRenderer.invoke(IPC_CHANNELS.views.openDevTools, accountId),
    navigate: (accountId, url) => ipcRenderer.invoke(IPC_CHANNELS.views.navigate, accountId, url),
    destroy: (accountId) => ipcRenderer.invoke(IPC_CHANNELS.views.destroy, accountId),
    getRuntimeStatus: () => ipcRenderer.invoke(IPC_CHANNELS.views.getRuntimeStatus)
  },
  orchestrator: {
    getConfig: () => ipcRenderer.invoke(IPC_CHANNELS.orchestrator.getConfig),
    updateConfig: (patch) => ipcRenderer.invoke(IPC_CHANNELS.orchestrator.updateConfig, patch),
    testConnection: (draft) => ipcRenderer.invoke(IPC_CHANNELS.orchestrator.testConnection, draft),
    listModels: (draft) => ipcRenderer.invoke(IPC_CHANNELS.orchestrator.listModels, draft),
    sendMessage: (sessionId, prompt) =>
      ipcRenderer.invoke(IPC_CHANNELS.orchestrator.sendMessage, sessionId, prompt),
    getHistory: (sessionId) => ipcRenderer.invoke(IPC_CHANNELS.orchestrator.getHistory, sessionId),
    clearHistory: (sessionId) =>
      ipcRenderer.invoke(IPC_CHANNELS.orchestrator.clearHistory, sessionId),
    cancelRun: (sessionId) => ipcRenderer.invoke(IPC_CHANNELS.orchestrator.cancelRun, sessionId),
    listTasks: (filter) => ipcRenderer.invoke(IPC_CHANNELS.orchestrator.listTasks, filter),
    cancelTask: (taskId) => ipcRenderer.invoke(IPC_CHANNELS.orchestrator.cancelTask, taskId)
  },
  rooms: {
    list: () => ipcRenderer.invoke(IPC_CHANNELS.rooms.list),
    create: (input) => ipcRenderer.invoke(IPC_CHANNELS.rooms.create, input),
    update: (roomId, patch) => ipcRenderer.invoke(IPC_CHANNELS.rooms.update, roomId, patch),
    delete: (roomId) => ipcRenderer.invoke(IPC_CHANNELS.rooms.delete, roomId),
    getMessages: (roomId) => ipcRenderer.invoke(IPC_CHANNELS.rooms.getMessages, roomId),
    sendMessage: (roomId, content) =>
      ipcRenderer.invoke(IPC_CHANNELS.rooms.sendMessage, roomId, content)
  },
  memory: {
    getSettings: () => ipcRenderer.invoke(IPC_CHANNELS.memory.getSettings),
    updateSettings: (patch) => ipcRenderer.invoke(IPC_CHANNELS.memory.updateSettings, patch),
    readCoreMemory: () => ipcRenderer.invoke(IPC_CHANNELS.memory.readCoreMemory),
    writeCoreMemory: (markdown) =>
      ipcRenderer.invoke(IPC_CHANNELS.memory.writeCoreMemory, markdown),
    readMuseArchive: (accountId) =>
      ipcRenderer.invoke(IPC_CHANNELS.memory.readMuseArchive, accountId),
    listDiaries: () => ipcRenderer.invoke(IPC_CHANNELS.memory.listDiaries),
    readDiary: (date) => ipcRenderer.invoke(IPC_CHANNELS.memory.readDiary, date),
    writeDiary: (date, markdown) =>
      ipcRenderer.invoke(IPC_CHANNELS.memory.writeDiary, date, markdown),
    summarizeDiary: (date) => ipcRenderer.invoke(IPC_CHANNELS.memory.summarizeDiary, date),
    search: (query, opts) => ipcRenderer.invoke(IPC_CHANNELS.memory.search, query, opts),
    eraseAccountHistory: (accountId) =>
      ipcRenderer.invoke(IPC_CHANNELS.memory.eraseAccountHistory, accountId)
  },
  mcp: {
    getSettings: () => ipcRenderer.invoke(IPC_CHANNELS.mcp.getSettings),
    updateSettings: (patch) => ipcRenderer.invoke(IPC_CHANNELS.mcp.updateSettings, patch),
    start: () => ipcRenderer.invoke(IPC_CHANNELS.mcp.start),
    stop: () => ipcRenderer.invoke(IPC_CHANNELS.mcp.stop),
    getStatus: () => ipcRenderer.invoke(IPC_CHANNELS.mcp.getStatus),
    rotateToken: () => ipcRenderer.invoke(IPC_CHANNELS.mcp.rotateToken),
    getClientSnippets: () => ipcRenderer.invoke(IPC_CHANNELS.mcp.getClientSnippets),
    listApprovals: () => ipcRenderer.invoke(IPC_CHANNELS.mcp.listApprovals),
    resolveApproval: (approvalId, decision) =>
      ipcRenderer.invoke(IPC_CHANNELS.mcp.resolveApproval, approvalId, decision)
  },
  settings: {
    get: () => ipcRenderer.invoke(IPC_CHANNELS.settings.get),
    update: (patch) => ipcRenderer.invoke(IPC_CHANNELS.settings.update, patch)
  },
  events: {
    onRuntimeUpdated: (listener) =>
      subscribe<RuntimeStatusSnapshot>(IPC_CHANNELS.events.runtimeUpdated, listener),
    onAccountUpdated: (listener) =>
      subscribe<MuseAccount>(IPC_CHANNELS.events.accountUpdated, listener),
    onTaskUpdated: (listener) => subscribe<TaskRecord>(IPC_CHANNELS.events.taskUpdated, listener),
    onOrchestratorStream: (listener) =>
      subscribe<OrchestratorStreamEvent>(IPC_CHANNELS.events.orchestratorStream, listener),
    onRoomMessage: (listener) => subscribe<RoomMessage>(IPC_CHANNELS.events.roomMessage, listener),
    onMcpApprovalRequested: (listener) =>
      subscribe<McpApprovalRequest>(IPC_CHANNELS.events.mcpApprovalRequested, listener),
    onMcpStatusChanged: (listener) =>
      subscribe<McpServerStatus>(IPC_CHANNELS.events.mcpStatusChanged, listener),
    onIsolationAlert: (listener) =>
      subscribe<IsolationAlertEvent>(IPC_CHANNELS.events.isolationAlert, listener)
  }
}

try {
  contextBridge.exposeInMainWorld('museisle', api)
} catch (error) {
  console.error('[appPreload] failed to expose window.museisle', error)
}
