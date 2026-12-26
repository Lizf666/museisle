/**
 * Window attachment, split-view bounds management, overlay hiding, and warm-pool LRU eviction.
 *
 * Keeps native `WebContentsView` children synchronized with the renderer's layout while
 * honoring `viewsHidden` so slow loads or reconnects never draw on top of an open modal/menu.
 *
 * Responsibility: attach/detach native views, track split bounds, enforce `viewsHidden`, and evict LRU warm views
 * Features: split view layout, overlay hiding guard, warm keep-alive pool
 * Depends on: AppStore, runtimeProvider, runtimeTypes
 */

import type { SplitViewLayout, ViewBounds } from '@shared/types'
import type { AppStore } from '../../store/appStore'
import type { BrowserWindowLike, WebContentsViewLike } from './runtimeProvider'
import type { AccountRuntimeState, ManagedAccountView } from './runtimeTypes'

export class ViewAttachmentController {
  private hostWindow: BrowserWindowLike | null = null
  /**
   * Set by `hideAll()` until the UI asks for a page again. Work that finishes in between (a slow first load,
   * a reconnect, a node switch) must not put its page on top of an open dialog.
   */
  private viewsHidden = false
  private splitLayout: SplitViewLayout = {
    enabled: false,
    primaryAccountId: null,
    secondaryAccountId: null
  }
  private currentBounds: { primary?: ViewBounds; secondary?: ViewBounds } = {}
  private readonly attachedViews = new Set<string>()

  constructor(
    private readonly views: ReadonlyMap<string, ManagedAccountView>,
    private readonly states: ReadonlyMap<string, AccountRuntimeState>,
    private readonly store: AppStore
  ) {}

  attachWindow(window: BrowserWindowLike | null): void {
    if (this.hostWindow && this.hostWindow !== window) {
      this.detachAllFromWindow()
    }
    this.hostWindow = window
    this.syncAttachedViews()
  }

  isAttached(accountId: string): boolean {
    return this.attachedViews.has(accountId)
  }

  getAttachedIds(): string[] {
    return Array.from(this.attachedViews)
  }

  getSplitLayout(): SplitViewLayout {
    return { ...this.splitLayout }
  }

  activateSlot(accountId: string, bounds: ViewBounds, slot: 'primary' | 'secondary'): void {
    this.viewsHidden = false
    if (slot === 'secondary') {
      this.splitLayout = {
        enabled: true,
        primaryAccountId:
          this.splitLayout.primaryAccountId === accountId
            ? null
            : this.splitLayout.primaryAccountId,
        secondaryAccountId: accountId
      }
      this.currentBounds = { ...this.currentBounds, secondary: bounds }
    } else {
      this.splitLayout = {
        ...this.splitLayout,
        primaryAccountId: accountId,
        secondaryAccountId:
          this.splitLayout.secondaryAccountId === accountId
            ? null
            : this.splitLayout.secondaryAccountId
      }
      this.currentBounds = { ...this.currentBounds, primary: bounds }
    }
  }

  updateSplitLayout(layout: SplitViewLayout): string[] {
    this.splitLayout = {
      enabled: Boolean(layout.enabled),
      primaryAccountId: layout.primaryAccountId ?? null,
      secondaryAccountId: layout.enabled ? (layout.secondaryAccountId ?? null) : null
    }
    if (
      this.splitLayout.primaryAccountId &&
      this.splitLayout.secondaryAccountId === this.splitLayout.primaryAccountId
    ) {
      this.splitLayout.secondaryAccountId = null
    }
    return [
      this.splitLayout.primaryAccountId,
      this.splitLayout.enabled ? this.splitLayout.secondaryAccountId : null
    ].filter((id): id is string => Boolean(id))
  }

  clearAccountFromLayout(accountId: string): void {
    if (this.splitLayout.primaryAccountId === accountId) {
      this.splitLayout.primaryAccountId = null
    }
    if (this.splitLayout.secondaryAccountId === accountId) {
      this.splitLayout.secondaryAccountId = null
    }
  }

  isInActiveSplitSlot(accountId: string): boolean {
    const isPrimary = this.splitLayout.primaryAccountId === accountId
    const isSecondary =
      this.splitLayout.enabled && this.splitLayout.secondaryAccountId === accountId
    return isPrimary || isSecondary
  }

  setBounds(bounds: { primary?: ViewBounds; secondary?: ViewBounds }): void {
    this.currentBounds = {
      primary: bounds.primary ?? this.currentBounds.primary,
      secondary: bounds.secondary ?? this.currentBounds.secondary
    }
    this.applyCurrentBounds()
  }

  hideAll(): void {
    this.viewsHidden = true
    this.detachAllFromWindow()
  }

  private collectDesiredAttachedIds(): Set<string> {
    const desired = new Set<string>()
    const { primaryAccountId, secondaryAccountId, enabled } = this.splitLayout
    if (primaryAccountId && this.views.has(primaryAccountId)) {
      desired.add(primaryAccountId)
    }
    if (enabled && secondaryAccountId && this.views.has(secondaryAccountId)) {
      desired.add(secondaryAccountId)
    }
    return desired
  }

  syncAttachedViews(): void {
    const win = this.hostWindow
    if (!win || win.isDestroyed()) return
    if (this.viewsHidden) {
      this.detachAllFromWindow()
      return
    }

    const desired = this.collectDesiredAttachedIds()
    for (const attachedId of Array.from(this.attachedViews)) {
      if (desired.has(attachedId)) continue
      const managed = this.views.get(attachedId)
      if (managed) {
        this.detachViewFromWindow(attachedId, managed.view)
      } else {
        this.attachedViews.delete(attachedId)
      }
    }

    for (const targetId of desired) {
      const managed = this.views.get(targetId)
      if (!managed || this.attachedViews.has(targetId)) continue
      try {
        win.contentView.addChildView(managed.view)
        managed.view.setVisible?.(true)
        this.attachedViews.add(targetId)
      } catch {
        // Ignore addChildView errors if host window is closing.
      }
    }

    this.applyCurrentBounds()
  }

  applyCurrentBounds(): void {
    const primaryId = this.splitLayout.primaryAccountId
    const secondaryId = this.splitLayout.enabled ? this.splitLayout.secondaryAccountId : null

    if (primaryId && this.attachedViews.has(primaryId) && this.currentBounds.primary) {
      this.views.get(primaryId)?.view.setBounds(this.currentBounds.primary)
    }
    if (secondaryId && this.attachedViews.has(secondaryId) && this.currentBounds.secondary) {
      this.views.get(secondaryId)?.view.setBounds(this.currentBounds.secondary)
    }
  }

  detachViewFromWindow(accountId: string, view: WebContentsViewLike): void {
    if (!this.attachedViews.has(accountId)) return
    this.attachedViews.delete(accountId)
    const win = this.hostWindow
    if (!win || win.isDestroyed()) return
    try {
      view.setVisible?.(false)
      win.contentView.removeChildView(view)
    } catch {
      // Ignore removeChildView errors.
    }
  }

  detachAllFromWindow(): void {
    for (const accountId of Array.from(this.attachedViews)) {
      const managed = this.views.get(accountId)
      if (managed) {
        this.detachViewFromWindow(accountId, managed.view)
      } else {
        this.attachedViews.delete(accountId)
      }
    }
  }

  async evictWarmPoolIfNeeded(destroyView: (accountId: string) => Promise<void>): Promise<void> {
    const maxWarm = Math.max(1, this.store.getSettings().isolation.warmPoolSize)
    if (this.views.size <= maxWarm) return

    const candidates: ManagedAccountView[] = []
    for (const managed of this.views.values()) {
      if (this.attachedViews.has(managed.accountId)) continue
      const account = this.store.getAccount(managed.accountId)
      if (account?.pinned) continue
      const state = this.states.get(managed.accountId)
      if (state?.activeTaskId || state?.liveState === 'streaming') continue
      candidates.push(managed)
    }

    candidates.sort((a, b) => a.lastActiveAt - b.lastActiveAt)

    let excess = this.views.size - maxWarm
    for (const victim of candidates) {
      if (excess <= 0) break
      await destroyView(victim.accountId)
      excess -= 1
    }
  }
}
