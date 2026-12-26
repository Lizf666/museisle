/**
 * React error boundaries and crash fallback UI for isolating renderer exceptions.
 */

import { Component, type ReactNode } from 'react'
import { AlertTriangle, RefreshCw } from 'lucide-react'
import { getMuseIsleApi } from '@/lib/ipcClient'

export interface ErrorBoundaryProps {
  children: ReactNode
  /** Shown instead of `children` after a crash. Use `null` when `onError` already closes the broken part. */
  fallback: (error: Error) => ReactNode
  onError?: (error: Error) => void
  /** Changing this value clears a previous error, e.g. the open flag of a dialog. */
  resetKey?: unknown
}

/** Keeps a crash inside one part of the UI. Without it, React unmounts the whole window into a blank page. */
export class ErrorBoundary extends Component<ErrorBoundaryProps, { error: Error | null }> {
  override state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: unknown): { error: Error } {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }

  override componentDidCatch(error: unknown): void {
    this.props.onError?.(error instanceof Error ? error : new Error(String(error)))
  }

  override componentDidUpdate(prev: ErrorBoundaryProps): void {
    if (this.state.error && prev.resetKey !== this.props.resetKey) {
      this.setState({ error: null })
    }
  }

  override render(): ReactNode {
    return this.state.error ? this.props.fallback(this.state.error) : this.props.children
  }
}

export function CrashNotice({ error }: { error: Error }) {
  return (
    <div
      role="alert"
      className="flex h-full min-h-0 flex-1 items-center justify-center bg-main p-8"
    >
      <div className="max-w-md space-y-3 rounded-2xl border border-line bg-surface p-6 text-center shadow-card">
        <AlertTriangle className="mx-auto size-7 text-status-attention" />
        <h2 className="text-[15px] font-semibold text-ink">界面出错了</h2>
        <p className="text-[12.5px] leading-5 text-ink-secondary">
          账号、节点与登录状态都没有受影响。重新加载界面即可继续使用。
        </p>
        <p className="rounded-lg bg-sunken px-3 py-2 text-left font-mono text-[11px] leading-4 break-all text-ink-muted">
          {error.message}
        </p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="press inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-4 py-2 text-[13px] font-medium text-accent-fg hover:bg-accent-700"
        >
          <RefreshCw className="size-3.5" />
          重新加载界面
        </button>
      </div>
    </div>
  )
}

/** Last line of defence for the whole window. */
export function AppErrorBoundary({ children }: { children: ReactNode }) {
  return (
    <ErrorBoundary
      fallback={(error) => (
        <div className="flex h-screen w-screen bg-canvas text-ink">
          <CrashNotice error={error} />
        </div>
      )}
      onError={() => {
        // The native Muse page is drawn above the DOM and would cover this notice.
        void getMuseIsleApi()
          ?.views.hideAll()
          .catch(() => undefined)
      }}
    >
      {children}
    </ErrorBoundary>
  )
}
