/**
 * Pure viewport layout bounds calculation and native WebContentsView overlay hiding rules.
 *
 * Responsibility: compute single/split Electron ViewBounds and decide when overlays must hide native views
 * Features: dual split-view, modal/popover overlay safety
 * Depends on: types (ViewBounds)
 */

import type { ViewBounds } from '@shared/types'

export type WorkspaceRoute = 'muse' | 'orchestrator' | 'rooms' | 'memory' | 'settings'

/**
 * Compute integer Electron `ViewBounds` from a container DOMRect for single or dual split-view.
 */
export function computeSplitBounds(
  rect: Pick<DOMRectReadOnly, 'left' | 'top' | 'width' | 'height'>,
  splitEnabled: boolean,
  dividerPx = 1
): { primary: ViewBounds; secondary?: ViewBounds } {
  const x = Math.max(0, Math.round(rect.left))
  const y = Math.max(0, Math.round(rect.top))
  const width = Math.max(0, Math.round(rect.width))
  const height = Math.max(0, Math.round(rect.height))

  if (!splitEnabled) {
    return {
      primary: { x, y, width, height }
    }
  }

  const gap = Math.max(0, Math.round(dividerPx))
  const halfWidth = Math.max(0, Math.floor((width - gap) / 2))
  const rightWidth = Math.max(0, width - gap - halfWidth)

  return {
    primary: { x, y, width: halfWidth, height },
    secondary: { x: x + halfWidth + gap, y, width: rightWidth, height }
  }
}

export interface NativeViewHideState {
  activeRoute: WorkspaceRoute
  overlayLockCount: number
  hasActiveModal: boolean
  hasPendingApprovalBanner: boolean
  hasSelectedAccount: boolean
}

/**
 * In Electron, native `WebContentsView` surfaces render above HTML DOM overlays.
 * Always hide native views whenever the user is on a non-Muse route or any modal/popover/approval overlay is open.
 */
export function shouldHideNativeViews(state: NativeViewHideState): boolean {
  if (state.activeRoute !== 'muse') return true
  if (!state.hasSelectedAccount) return true
  if (state.overlayLockCount > 0) return true
  if (state.hasActiveModal) return true
  if (state.hasPendingApprovalBanner) return true
  return false
}
