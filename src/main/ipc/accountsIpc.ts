/**
 * Accounts and WebContentsView lifecycle IPC handlers.
 *
 * Responsibility: register IPC handlers for account CRUD, quarantine, network audit, avatar sync, and view activation/navigation
 * Features: account management, quarantine, split view, WebContentsView lifecycle
 * Depends on: ipc, types, ipcContext
 */

import { IPC_CHANNELS } from '@shared/ipc'
import type {
  CreateAccountInput,
  MuseAccount,
  SplitViewLayout,
  UpdateAccountInput,
  ViewBounds
} from '@shared/types'
import {
  didFingerprintDeviceChange,
  didFingerprintGeoChange,
  type IpcRegistrationContext
} from './ipcContext'

function mustRebuildAccountView(prev: MuseAccount, next: MuseAccount): boolean {
  return (
    prev.proxySlotId !== next.proxySlotId ||
    prev.strictProxyOnly !== next.strictProxyOnly ||
    didFingerprintGeoChange(prev.fingerprint, next.fingerprint) ||
    didFingerprintDeviceChange(prev.fingerprint, next.fingerprint) ||
    // Closing the page is the only way to end a recording that is already running.
    (prev.microphoneAccess === 'allowed' && next.microphoneAccess !== 'allowed')
  )
}

export function registerAccountsAndViewsIpc(ctx: IpcRegistrationContext): void {
  const { deps, handle } = ctx
  const {
    appStore,
    runtime,
    avatarService,
    memoryStore,
    roomEngine,
    emitRuntimeUpdated,
    emitAccountUpdated
  } = deps

  handle(IPC_CHANNELS.accounts.list, () => {
    const accounts = appStore.listAccounts()
    if (!avatarService) return accounts
    return accounts.map((account) => {
      if (account.avatar && !avatarService.hasCachedFile(account.avatar)) {
        return { ...account, avatar: null }
      }
      return account
    })
  })

  handle(IPC_CHANNELS.accounts.create, async (_event, input: CreateAccountInput) => {
    const account = await appStore.createAccount(input)
    emitAccountUpdated(account)
    emitRuntimeUpdated()
    return account
  })

  handle(
    IPC_CHANNELS.accounts.update,
    async (_event, accountId: string, patch: UpdateAccountInput) => {
      const prev = appStore.getAccount(accountId)
      const updated = await appStore.updateAccount(accountId, patch)

      if (prev && prev.visibility !== updated.visibility) {
        await runtime.handleVisibilityChanged(accountId)
        await roomEngine.handleAccountVisibilityChanged(accountId, updated.visibility)
      }

      if (patch.eraseHistoryOnStandalone && updated.visibility === 'standalone') {
        memoryStore.purgeAccountMemory(accountId)
      }

      if (patch.clearBrowserData) {
        await runtime.purgeAccountPartition(accountId)
        runtime.clearBlockedState(accountId)
      } else if (prev && mustRebuildAccountView(prev, updated)) {
        await runtime.destroyAccountView(accountId)
        runtime.clearBlockedState(accountId)
      } else if (prev && prev.proxyPoolId !== updated.proxyPoolId) {
        runtime.clearBlockedState(accountId)
      }

      if (prev?.microphoneAccess !== 'allowed' && updated.microphoneAccess === 'allowed') {
        // Not awaited: macOS may show a prompt, and saving the account must not wait for it.
        void runtime.requestOsMicrophone().catch(() => undefined)
      }

      emitAccountUpdated(updated)
      emitRuntimeUpdated()
      return updated
    }
  )

  handle(
    IPC_CHANNELS.accounts.delete,
    async (_event, accountId: string, opts?: { clearPartition?: boolean }) => {
      if (opts?.clearPartition !== false) {
        await runtime.purgeAccountPartition(accountId)
      } else {
        await runtime.destroyAccountView(accountId)
      }
      avatarService?.deleteAvatarFiles(accountId)
      await appStore.deleteAccount(accountId)
      emitRuntimeUpdated()
    }
  )

  handle(IPC_CHANNELS.accounts.quarantine, async (_event, accountId: string, reason?: string) => {
    const result = await runtime.quarantineAccountProxy(accountId, reason)
    emitAccountUpdated(result.account)
    for (const peerId of result.affectedAccountIds ?? []) {
      const peer = appStore.getAccount(peerId)
      if (peer) emitAccountUpdated(peer)
    }
    emitRuntimeUpdated()
    return result
  })

  handle(IPC_CHANNELS.accounts.restore, async (_event, accountId: string) => {
    const updated = await appStore.updateAccount(accountId, {
      health: 'active',
      quarantinedReason: undefined
    })
    runtime.clearBlockedState(accountId)
    emitAccountUpdated(updated)
    emitRuntimeUpdated()
    return updated
  })

  handle(IPC_CHANNELS.accounts.networkAudit, async (_event, accountId: string) => {
    return await runtime.getNetworkAudit(accountId)
  })

  handle(IPC_CHANNELS.accounts.checkCollision, async (_event, accountId: string) => {
    return await runtime.checkAccountCollision(accountId)
  })

  handle(IPC_CHANNELS.accounts.syncAvatar, async (_event, accountId: string) => {
    const account = appStore.getAccount(accountId)
    if (!account) {
      throw new Error(`Account not found: ${accountId}`)
    }
    if (!avatarService) {
      return { found: false, updated: false, account }
    }
    const wc = runtime.getAccountWebContents(accountId)
    if (!wc || wc.isDestroyed()) {
      return { found: false, updated: false, account }
    }
    const result = await avatarService.syncFromWebContents(accountId, wc, { force: true })
    return {
      found: result.found,
      updated: result.updated,
      account: result.account ?? account
    }
  })

  handle(IPC_CHANNELS.accounts.clearAvatar, async (_event, accountId: string) => {
    if (avatarService) {
      return await avatarService.clearAvatar(accountId)
    }
    const updated = await appStore.updateAccount(accountId, { avatar: null })
    emitAccountUpdated(updated)
    return updated
  })

  registerViewsIpc(ctx)
}

function registerViewsIpc(ctx: IpcRegistrationContext): void {
  const { deps, handle } = ctx
  const { runtime, getRuntimeStatus } = deps

  handle(
    IPC_CHANNELS.views.activate,
    async (_event, accountId: string, bounds: ViewBounds, slot?: 'primary' | 'secondary') => {
      return await runtime.activateAccount(accountId, bounds, slot)
    }
  )

  handle(IPC_CHANNELS.views.hideAll, async () => {
    await runtime.hideAll()
  })

  handle(IPC_CHANNELS.views.setSplitLayout, async (_event, layout: SplitViewLayout) => {
    return await runtime.setSplitLayout(layout)
  })

  handle(IPC_CHANNELS.views.reload, async (_event, accountId: string) => {
    await runtime.reloadAccount(accountId)
  })

  handle(IPC_CHANNELS.views.openDevTools, async (_event, accountId: string) => {
    await runtime.openDevTools(accountId)
  })

  handle(IPC_CHANNELS.views.navigate, async (_event, accountId: string, url: string) => {
    await runtime.navigateAccount(accountId, url)
  })

  handle(IPC_CHANNELS.views.destroy, async (_event, accountId: string) => {
    await runtime.destroyAccountView(accountId)
  })

  handle(IPC_CHANNELS.views.getRuntimeStatus, () => getRuntimeStatus())
}
