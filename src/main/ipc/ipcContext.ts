/**
 * Shared IPC handler context, fingerprint diff helpers, and MCP reconciliation.
 *
 * Responsibility: define IPC registration types and shared helpers used across domain IPC modules
 * Features: IPC handler registration, fingerprint change detection, MCP server lifecycle sync
 * Depends on: electron, ipc, types, main services (type-only)
 */

import type { IpcMainInvokeEvent } from 'electron'
import type { McpServerStatus } from '@shared/ipc'
import type {
  McpSettings,
  MuseAccount,
  OrchestratorConfig,
  RuntimeStatusSnapshot,
  ThemeMode
} from '@shared/types'
import type { MihomoCore } from '../isolation/proxy/mihomoCore'
import type { SubscriptionService } from '../isolation/subscription/subscriptionService'
import type { AccountAvatarService } from '../isolation/views/accountAvatarService'
import type { ElectronIsolatedRuntime } from '../isolation/views/accountRuntime'
import type { MuseIsleMcpServer } from '../mcp/mcpServer'
import type { DiarySummarizer } from '../memory/diarySummarizer'
import type { MemoryStore } from '../memory/memoryStore'
import type { MuseBridge } from '../muse/museBridge'
import type { StaggeredTaskScheduler } from '../muse/staggeredScheduler'
import type { OrchestratorEngine } from '../orchestrator/orchestratorEngine'
import type { RoomEngine } from '../rooms/roomEngine'
import type { AppStore } from '../store/appStore'
import type { SecretStore } from '../store/secretStore'

export interface IpcHandlerDependencies {
  appStore: AppStore
  secretStore: SecretStore
  runtime: ElectronIsolatedRuntime
  coreManager?: MihomoCore
  subscriptionService?: SubscriptionService
  avatarService?: AccountAvatarService
  museBridge: MuseBridge
  scheduler: StaggeredTaskScheduler
  orchestratorEngine: OrchestratorEngine
  memoryStore: MemoryStore
  diarySummarizer: DiarySummarizer
  roomEngine: RoomEngine
  mcpServer: MuseIsleMcpServer
  getRuntimeStatus: () => RuntimeStatusSnapshot
  emitRuntimeUpdated: () => void
  emitAccountUpdated: (account: MuseAccount) => void
  emitMcpStatusChanged: (status: McpServerStatus) => void
  onThemeChanged?: (theme: ThemeMode) => void
}

export type IpcHandleFn = <Args extends unknown[], R>(
  channel: string,
  listener: (event: IpcMainInvokeEvent, ...args: Args) => R | Promise<R>
) => void

export interface IpcRegistrationContext {
  deps: IpcHandlerDependencies
  handle: IpcHandleFn
  decorateOrchestratorConfig: (config: OrchestratorConfig) => OrchestratorConfig
}

export function didFingerprintGeoChange(
  prev: MuseAccount['fingerprint'],
  next: MuseAccount['fingerprint']
): boolean {
  return (
    prev.timezone !== next.timezone ||
    prev.locale !== next.locale ||
    prev.acceptLanguage !== next.acceptLanguage
  )
}

export function didFingerprintDeviceChange(
  prev: MuseAccount['fingerprint'],
  next: MuseAccount['fingerprint']
): boolean {
  return (
    prev.profileSeed !== next.profileSeed ||
    prev.userAgent !== next.userAgent ||
    prev.devicePresetId !== next.devicePresetId ||
    prev.deviceOs !== next.deviceOs ||
    prev.hardwareConcurrency !== next.hardwareConcurrency ||
    prev.deviceMemory !== next.deviceMemory ||
    prev.noiseSeed !== next.noiseSeed ||
    prev.screen.width !== next.screen.width ||
    prev.screen.height !== next.screen.height ||
    prev.webgl?.vendor !== next.webgl?.vendor ||
    prev.webgl?.renderer !== next.webgl?.renderer
  )
}

export async function reconcileMcpServer(
  prev: McpSettings,
  next: McpSettings,
  mcpServer: MuseIsleMcpServer,
  emitMcpStatusChanged: (status: McpServerStatus) => void,
  emitRuntimeUpdated: () => void
): Promise<void> {
  const status = mcpServer.getStatus()
  if (status.running) {
    if (!next.enabled) {
      await mcpServer.stop()
    } else if (prev.port !== next.port) {
      await mcpServer.stop()
      await mcpServer.start(next.port)
    } else {
      emitMcpStatusChanged(mcpServer.getStatus())
    }
  } else if (next.enabled && !prev.enabled) {
    await mcpServer.start(next.port)
  } else {
    emitMcpStatusChanged(mcpServer.getStatus())
  }
  emitRuntimeUpdated()
}
