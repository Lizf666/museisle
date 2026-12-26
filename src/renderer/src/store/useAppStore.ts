/**
 * Root Zustand application store composed from domain slices.
 *
 * Responsibility: assemble initial renderer state and compose event, navigation, accounts/proxies, and workspace slices
 * Features: global renderer state, real-time IPC hydration
 * Depends on: zustand, storeTypes, eventSlice, navigationUiSlice, accountsAndProxiesSlice, workspaceSlice
 */

import { create } from 'zustand'
import { createAccountsAndProxiesSlice } from './accountsAndProxiesSlice'
import { createEventSlice } from './eventSlice'
import { createNavigationUiSlice } from './navigationUiSlice'
import {
  DEFAULT_MCP_STATUS,
  DEFAULT_SETTINGS,
  ORCHESTRATOR_SESSION_ID,
  applyThemeToDocument,
  resolveEffectiveTheme,
  type AccountModalState,
  type AppStoreState,
  type SettingsTab,
  type ToastMessage,
  type VisibilityToggleModalState
} from './storeTypes'
import { createWorkspaceSlice } from './workspaceSlice'

export {
  applyThemeToDocument,
  resolveEffectiveTheme,
  type AccountModalState,
  type AppStoreState,
  type SettingsTab,
  type ToastMessage,
  type VisibilityToggleModalState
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

  ...createEventSlice(set, get),
  ...createNavigationUiSlice(set, get),
  ...createAccountsAndProxiesSlice(set, get),
  ...createWorkspaceSlice(set, get)
}))
