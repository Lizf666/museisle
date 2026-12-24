/**
 * Minimal dependency-injection contract between Orchestrator / Rooms / MCP
 * and the underlying Muse task scheduler (`StaggeredTaskScheduler`).
 *
 * Wave 3 wires the concrete `StaggeredTaskScheduler` into these engines.
 */

import type { AccountLiveState, TaskRecord, TaskSource } from '@shared/types'

export interface MuseDispatchInput {
  accountId: string
  prompt: string
  source: TaskSource
  title?: string
  parentTaskId?: string
  roomId?: string
  timeoutMs?: number
}

export interface MuseLiveStateView {
  accountId: string
  liveState: AccountLiveState
  sessionTitle?: string
  activeTaskId?: string
  queuedCount?: number
  adapterHealthy?: boolean
  adapterWarning?: string
}

export interface MuseDispatcherPort {
  dispatchToMuse(input: MuseDispatchInput): Promise<TaskRecord>
  waitForTask(taskId: string, timeoutMs?: number): Promise<TaskRecord>
  getTask(taskId: string): TaskRecord | undefined
  cancelTask(taskId: string): Promise<TaskRecord | null>
  getLiveStates(): Record<string, MuseLiveStateView>
}
