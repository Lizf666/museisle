/**
 * Central IPC handler registration for MuseIsle main process.
 *
 * Responsibility: bind all `IPC_CHANNELS` across accounts/views, proxies/subscriptions, and workspace domains and return a teardown callback
 * Features: Electron IPC registration and teardown
 * Depends on: electron, ipc, types, accountsIpc, ipcContext, proxiesIpc, workspaceIpc
 */

import { ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import { IPC_CHANNELS } from '@shared/ipc'
import type { OrchestratorConfig, ViewBounds } from '@shared/types'
import { registerAccountsAndViewsIpc } from './accountsIpc'
import type { IpcHandlerDependencies, IpcRegistrationContext } from './ipcContext'
import { registerProxiesIpc } from './proxiesIpc'
import { registerWorkspaceIpc } from './workspaceIpc'

export type { IpcHandlerDependencies }

export function registerIpcHandlers(deps: IpcHandlerDependencies): () => void {
  const registeredHandleChannels: string[] = []
  const handle = <Args extends unknown[], R>(
    channel: string,
    listener: (event: IpcMainInvokeEvent, ...args: Args) => R | Promise<R>
  ): void => {
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, (event, ...args) => listener(event, ...(args as Args)))
    registeredHandleChannels.push(channel)
  }

  const decorateOrchestratorConfig = (config: OrchestratorConfig): OrchestratorConfig => ({
    ...config,
    hasApiKey: deps.secretStore.hasSecret(config.apiKeyRef)
  })

  const ctx: IpcRegistrationContext = { deps, handle, decorateOrchestratorConfig }
  registerAccountsAndViewsIpc(ctx)
  registerProxiesIpc(ctx)
  registerWorkspaceIpc(ctx)

  const onSetBounds = (
    _event: IpcMainEvent,
    bounds: { primary?: ViewBounds; secondary?: ViewBounds }
  ): void => {
    if (bounds && typeof bounds === 'object') {
      deps.runtime.setBounds(bounds)
    }
  }
  ipcMain.on(IPC_CHANNELS.views.setBounds, onSetBounds)

  return () => {
    for (const channel of registeredHandleChannels) {
      ipcMain.removeHandler(channel)
    }
    ipcMain.removeListener(IPC_CHANNELS.views.setBounds, onSetBounds)
  }
}
