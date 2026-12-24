/**
 * Minimal preload script attached EXCLUSIVELY to `visibility === 'team'` Muse WebContentsViews.
 *
 * CRITICAL ISOLATION INVARIANT:
 * This preload MUST NEVER be attached to `standalone` accounts.
 * `standalone` views run with zero preload and zero DOM observers.
 */

import { contextBridge, ipcRenderer } from 'electron'
import { MUSE_TEAM_BRIDGE_CHANNELS } from '@shared/teamBridgeChannels'
import type { AccountLiveState } from '@shared/types'

export interface MuseTeamBridgeCommand {
  requestId: string
  action: 'get_state' | 'send_prompt' | 'read_latest_reply' | 'configure_observer'
  payload?: Record<string, unknown>
}

export interface MuseTeamBridgeCommandResult {
  requestId: string
  ok: boolean
  data?: unknown
  error?: string
}

export interface MuseTeamInternalBridge {
  reportState: (payload: {
    liveState: AccountLiveState
    sessionTitle?: string
    url?: string
  }) => void
  reportManualActivity: (payload: {
    sessionTitle?: string
    summaryText?: string
    timestamp: number
  }) => void
  reportAdapterHealth: (payload: { healthy: boolean; warning?: string }) => void
  onCommand: (listener: (cmd: MuseTeamBridgeCommand) => void) => () => void
  respondCommand: (result: MuseTeamBridgeCommandResult) => void
}

const teamBridge: MuseTeamInternalBridge = {
  reportState: (payload) => {
    ipcRenderer.send(MUSE_TEAM_BRIDGE_CHANNELS.reportState, payload)
  },
  reportManualActivity: (payload) => {
    ipcRenderer.send(MUSE_TEAM_BRIDGE_CHANNELS.reportManualActivity, payload)
  },
  reportAdapterHealth: (payload) => {
    ipcRenderer.send(MUSE_TEAM_BRIDGE_CHANNELS.reportAdapterHealth, payload)
  },
  onCommand: (listener) => {
    const handler = (_event: unknown, cmd: MuseTeamBridgeCommand) => listener(cmd)
    ipcRenderer.on(MUSE_TEAM_BRIDGE_CHANNELS.commandRequest, handler)
    return () => {
      ipcRenderer.removeListener(MUSE_TEAM_BRIDGE_CHANNELS.commandRequest, handler)
    }
  },
  respondCommand: (result) => {
    ipcRenderer.send(MUSE_TEAM_BRIDGE_CHANNELS.commandResponse, result)
  }
}

try {
  // Expose under a non-colliding internal symbol key for MuseSiteAdapter execution.
  contextBridge.exposeInMainWorld('__museIsleTeamBridge', teamBridge)
} catch (error) {
  console.error('[museTeamPreload] failed to expose internal team bridge', error)
}
