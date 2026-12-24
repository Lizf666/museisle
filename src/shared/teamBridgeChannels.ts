/**
 * Internal IPC channels used exclusively by `museTeamPreload.ts` (never attached to `standalone`).
 * Kept in its own leaf module so `appPreload` and `museTeamPreload` bundle cleanly with zero
 * shared runtime chunks (required for Electron `sandbox: true` preloads).
 */
export const MUSE_TEAM_BRIDGE_CHANNELS = {
  reportState: 'museisle:team-bridge:report-state',
  reportManualActivity: 'museisle:team-bridge:manual-activity',
  reportAdapterHealth: 'museisle:team-bridge:adapter-health',
  commandRequest: 'museisle:team-bridge:command-request',
  commandResponse: 'museisle:team-bridge:command-response'
} as const
