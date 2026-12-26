/**
 * Safe accessors for the typed window.museisle preload IPC client.
 */

import type { MuseIsleApi } from '@shared/ipc'

export function getMuseIsleApi(): MuseIsleApi | null {
  if (typeof window === 'undefined') return null
  return window.museisle ?? null
}

export function requireMuseIsleApi(): MuseIsleApi {
  const api = getMuseIsleApi()
  if (!api) {
    throw new Error('MuseIsle IPC bridge (window.museisle) is not available in this environment.')
  }
  return api
}
