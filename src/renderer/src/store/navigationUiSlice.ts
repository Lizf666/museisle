/**
 * Renderer store navigation, split-view layout, theme, modal, overlay-lock, and toast slice.
 *
 * Responsibility: manage workspace routing, split view, theme switching, overlay locking, modals, and transient notifications
 * Features: route switching, dual split view, native view overlay locks, toast queue
 * Depends on: siteProviders, ipcClient, storeTypes
 */

import { getSiteProviderSpec, resolveAccountProvider } from '@shared/siteProviders'
import { getMuseIsleApi } from '@/lib/ipcClient'
import {
  applyThemeToDocument,
  type AppStoreState,
  type StoreGet,
  type StoreSet
} from './storeTypes'

const TOAST_AUTO_DISMISS_MS = 4800

type NavigationUiActions = Pick<
  AppStoreState,
  | 'setActiveRoute'
  | 'openSettings'
  | 'selectAccount'
  | 'toggleSplitView'
  | 'setSecondaryAccount'
  | 'selectRoom'
  | 'toggleProviderCollapsed'
  | 'setTheme'
  | 'acquireOverlayLock'
  | 'openCreateAccountModal'
  | 'openEditAccountModal'
  | 'closeAccountModal'
  | 'openVisibilityModal'
  | 'closeVisibilityModal'
  | 'openCommandPalette'
  | 'closeCommandPalette'
  | 'pushToast'
  | 'dismissToast'
  | 'dismissIsolationAlert'
>

export function createNavigationUiSlice(set: StoreSet, get: StoreGet): NavigationUiActions {
  return {
    setActiveRoute: (route) => set({ activeRoute: route }),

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
          state.pushToast({ tone: 'info', title: '需要至少 2 个 Muse 账号才能开启双屏分栏' })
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
        state.pushToast({ tone: 'info', title: '该账号已在左侧主视图展示' })
        return
      }
      const enabled = Boolean(accountId)
      set({ activeRoute: 'muse', splitViewEnabled: enabled, secondaryAccountId: accountId })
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
        set((state) => ({ roomMessages: { ...state.roomMessages, [roomId]: messages } }))
      } catch {
        // ignore
      }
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
      set((state) => ({ theme, settings: { ...state.settings, theme } }))
      const api = getMuseIsleApi()
      if (api) await api.settings.update({ theme }).catch(() => undefined)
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
      set({ accountModal: { open: true, mode: 'edit', accountId } })
    },

    closeAccountModal: () => set({ accountModal: { open: false, mode: 'create' } }),

    openVisibilityModal: (accountId, targetVisibility) => {
      set({ visibilityModal: { open: true, accountId, targetVisibility } })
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
      set((state) => ({ toasts: [...state.toasts.slice(-3), { ...toast, id }] }))
      if (typeof window !== 'undefined') {
        window.setTimeout(() => get().dismissToast(id), TOAST_AUTO_DISMISS_MS)
      }
    },

    dismissToast: (id) => {
      set((state) => ({ toasts: state.toasts.filter((item) => item.id !== id) }))
    },

    dismissIsolationAlert: (accountId) => {
      set((state) => ({
        isolationAlerts: state.isolationAlerts.filter((item) => item.accountId !== accountId)
      }))
    }
  }
}
