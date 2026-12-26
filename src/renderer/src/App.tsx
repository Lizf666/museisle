/**
 * Top-level MuseIsle workspace layout orchestrating routes, modals, lazy views, and toasts.
 *
 * Responsibility: mount Sidebar, persistent MuseViewportHost, route views (lazy SettingsView/MemoryView), error boundaries, and modals
 * Features: workspace routing, keyboard command palette shortcut, native-view overlay isolation
 * Depends on: react, lucide-react, cn, useAppStore, domain view/modal components
 */

import { Suspense, lazy, useEffect, type ReactNode } from 'react'
import { AlertCircle, CheckCircle2, Info, ShieldAlert, X } from 'lucide-react'
import { AccountModal } from '@/components/accounts/AccountModal'
import { VisibilityToggleModal } from '@/components/accounts/VisibilityToggleModal'
import { CommandPalette } from '@/components/common/CommandPalette'
import { CrashNotice, ErrorBoundary } from '@/components/common/ErrorBoundary'
import { ApprovalToast } from '@/components/mcp/ApprovalToast'
import { MuseViewportHost } from '@/components/muse/MuseViewportHost'
import { OrchestratorView } from '@/components/orchestrator/OrchestratorView'
import { RoomsView } from '@/components/rooms/RoomsView'
import { Sidebar } from '@/components/sidebar/Sidebar'
import { cn } from '@/lib/cn'
import { useAppStore } from '@/store/useAppStore'

const MemoryView = lazy(() =>
  import('@/components/memory/MemoryView').then((m) => ({ default: m.MemoryView }))
)
const SettingsView = lazy(() =>
  import('@/components/settings/SettingsView').then((m) => ({ default: m.SettingsView }))
)

function RouteLoadingFallback() {
  return (
    <div className="flex flex-1 items-center justify-center text-[13px] text-ink-muted">
      正在加载…
    </div>
  )
}

function ToastStack() {
  const toasts = useAppStore((s) => s.toasts)
  const dismissToast = useAppStore((s) => s.dismissToast)
  const activeRoute = useAppStore((s) => s.activeRoute)

  if (toasts.length === 0) return null

  return (
    <div
      className={cn(
        'pointer-events-none fixed z-50 flex flex-col gap-2',
        // The native Muse page is drawn above the DOM and would cover toasts, so keep them in the sidebar.
        activeRoute === 'muse' ? 'bottom-12 left-2 w-[244px]' : 'top-3 right-4 w-[340px]'
      )}
    >
      {toasts.map((toast) => {
        const Icon =
          toast.tone === 'success'
            ? CheckCircle2
            : toast.tone === 'error'
              ? AlertCircle
              : toast.tone === 'warning'
                ? ShieldAlert
                : Info
        const toneCls =
          toast.tone === 'success'
            ? 'border-status-online/30 text-status-online-ink'
            : toast.tone === 'error'
              ? 'border-status-error/35 text-status-error-ink'
              : toast.tone === 'warning'
                ? 'border-status-attention/35 text-status-attention-ink'
                : 'border-line-strong text-accent-500'

        return (
          <div
            key={toast.id}
            className={cn(
              'animate-toast-in pointer-events-auto flex items-start gap-2.5 rounded-xl border bg-surface px-3.5 py-2.5 shadow-toast',
              toneCls
            )}
          >
            <Icon className="mt-0.5 size-4 shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="text-[12.5px] font-semibold text-ink">{toast.title}</div>
              {toast.detail && (
                <div className="mt-0.5 text-[11.5px] leading-4 text-ink-secondary">
                  {toast.detail}
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={() => dismissToast(toast.id)}
              className="rounded p-0.5 text-ink-faint hover:bg-hover hover:text-ink"
            >
              <X className="size-3.5" />
            </button>
          </div>
        )
      })}
    </div>
  )
}

/** A crashing dialog closes itself and says so, instead of taking the whole window down. */
function DialogBoundary({
  open,
  onClose,
  children
}: {
  open: boolean
  onClose: () => void
  children: ReactNode
}) {
  const pushToast = useAppStore((s) => s.pushToast)
  return (
    <ErrorBoundary
      resetKey={open}
      fallback={() => null}
      onError={(error) => {
        onClose()
        pushToast({ tone: 'error', title: '窗口出错，已自动关闭', detail: error.message })
      }}
    >
      {children}
    </ErrorBoundary>
  )
}

export function App() {
  const activeRoute = useAppStore((s) => s.activeRoute)
  const bootstrap = useAppStore((s) => s.bootstrap)
  const subscribeEvents = useAppStore((s) => s.subscribeEvents)
  const openCommandPalette = useAppStore((s) => s.openCommandPalette)
  const closeCommandPalette = useAppStore((s) => s.closeCommandPalette)
  const commandPaletteOpen = useAppStore((s) => s.commandPaletteOpen)
  const accountModalOpen = useAppStore((s) => s.accountModal.open)
  const closeAccountModal = useAppStore((s) => s.closeAccountModal)
  const visibilityModalOpen = useAppStore((s) => s.visibilityModal.open)
  const closeVisibilityModal = useAppStore((s) => s.closeVisibilityModal)

  useEffect(() => {
    void bootstrap()
    const unsubscribe = subscribeEvents()
    return unsubscribe
  }, [bootstrap, subscribeEvents])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        if (commandPaletteOpen) {
          closeCommandPalette()
        } else {
          openCommandPalette()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [commandPaletteOpen, openCommandPalette, closeCommandPalette])

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-canvas text-ink">
      <Sidebar />

      <main className="relative flex min-w-0 flex-1 flex-col overflow-hidden bg-main">
        {/* Keep MuseViewportHost mounted so it reliably calls views.hideAll() on route switches */}
        <div className={cn('flex min-h-0 flex-1 flex-col', activeRoute !== 'muse' && 'hidden')}>
          <MuseViewportHost />
        </div>

        <ErrorBoundary resetKey={activeRoute} fallback={(error) => <CrashNotice error={error} />}>
          <Suspense fallback={<RouteLoadingFallback />}>
            {activeRoute === 'orchestrator' && <OrchestratorView />}
            {activeRoute === 'rooms' && <RoomsView />}
            {activeRoute === 'memory' && <MemoryView />}
            {activeRoute === 'settings' && <SettingsView />}
          </Suspense>
        </ErrorBoundary>
      </main>

      {/* Modals & Floating Overlays (all trigger native view hiding via MuseViewportHost) */}
      <DialogBoundary open={accountModalOpen} onClose={closeAccountModal}>
        <AccountModal />
      </DialogBoundary>
      <DialogBoundary open={visibilityModalOpen} onClose={closeVisibilityModal}>
        <VisibilityToggleModal />
      </DialogBoundary>
      <DialogBoundary open={commandPaletteOpen} onClose={closeCommandPalette}>
        <CommandPalette />
      </DialogBoundary>
      <ApprovalToast />
      <ToastStack />
    </div>
  )
}
