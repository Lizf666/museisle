/**
 * Collaboration rooms, task history, and orchestrator chat persistence operations.
 *
 * Responsibility: read and atomically write rooms, room messages, tasks, and orchestrator histories with team-only membership enforcement
 * Features: team rooms, task history, orchestrator chat log
 * Depends on: node:crypto, visibilityGuard, accountStoreOps, jsonFile, proxyPoolStore, settingsStore
 */

import { randomUUID } from 'node:crypto'
import type { OrchestratorMessage, Room, RoomMessage, RoomMode, TaskRecord } from '@shared/types'
import { sanitizeRoomMembers, stripStandaloneFromRooms } from '../security/visibilityGuard'
import { listAccountsFromDisk } from './accountStoreOps'
import { readJsonFile, writeJsonAtomic } from './jsonFile'
import type { StorePaths } from './proxyPoolStore'
import { isRecord } from './settingsStore'

const MAX_MESSAGES_PER_THREAD = 500
const MAX_TASK_HISTORY = 1000

export function listRoomsOp(paths: StorePaths): Room[] {
  const rooms = readJsonFile<Room[]>(paths.roomsPath, [], Array.isArray)
  const accounts = listAccountsFromDisk(paths)
  return stripStandaloneFromRooms(rooms, accounts).rooms
}

export function createRoomOp(
  paths: StorePaths,
  input: {
    name: string
    description?: string
    mode?: RoomMode
    memberAccountIds: string[]
    orchestratorEnabled?: boolean
  }
): Room {
  const accounts = listAccountsFromDisk(paths)
  const members = sanitizeRoomMembers(input.memberAccountIds, accounts)
  const now = Date.now()
  const room: Room = {
    id: `room_${randomUUID().slice(0, 12)}`,
    name: input.name.trim() || 'New Collaboration Room',
    description: input.description?.trim(),
    mode: input.mode ?? 'orchestrator_led',
    memberAccountIds: members,
    orchestratorEnabled: input.orchestratorEnabled ?? true,
    createdAt: now,
    updatedAt: now
  }
  const rooms = readJsonFile<Room[]>(paths.roomsPath, [], Array.isArray)
  rooms.push(room)
  writeJsonAtomic(paths.roomsPath, rooms)
  return room
}

export function updateRoomOp(
  paths: StorePaths,
  roomId: string,
  patch: Partial<
    Pick<Room, 'name' | 'description' | 'mode' | 'memberAccountIds' | 'orchestratorEnabled'>
  >
): Room {
  const rooms = readJsonFile<Room[]>(paths.roomsPath, [], Array.isArray)
  const idx = rooms.findIndex((r) => r.id === roomId)
  if (idx < 0) throw new Error(`Room not found: ${roomId}`)
  const prev = rooms[idx]!
  const accounts = listAccountsFromDisk(paths)
  const nextMembers =
    patch.memberAccountIds !== undefined
      ? sanitizeRoomMembers(patch.memberAccountIds, accounts)
      : sanitizeRoomMembers(prev.memberAccountIds, accounts)
  const updated: Room = {
    ...prev,
    name: patch.name !== undefined ? patch.name.trim() || prev.name : prev.name,
    description: patch.description !== undefined ? patch.description.trim() : prev.description,
    mode: patch.mode ?? prev.mode,
    memberAccountIds: nextMembers,
    orchestratorEnabled: patch.orchestratorEnabled ?? prev.orchestratorEnabled,
    updatedAt: Date.now()
  }
  rooms[idx] = updated
  writeJsonAtomic(paths.roomsPath, rooms)
  return updated
}

export function deleteRoomOp(paths: StorePaths, roomId: string): void {
  const rooms = readJsonFile<Room[]>(paths.roomsPath, [], Array.isArray)
  writeJsonAtomic(
    paths.roomsPath,
    rooms.filter((r) => r.id !== roomId)
  )
  const msgMap = readJsonFile<Record<string, RoomMessage[]>>(paths.roomMessagesPath, {}, isRecord)
  if (roomId in msgMap) {
    delete msgMap[roomId]
    writeJsonAtomic(paths.roomMessagesPath, msgMap)
  }
}

export function listRoomMessagesOp(paths: StorePaths, roomId: string): RoomMessage[] {
  const msgMap = readJsonFile<Record<string, RoomMessage[]>>(paths.roomMessagesPath, {}, isRecord)
  return Array.isArray(msgMap[roomId]) ? msgMap[roomId]! : []
}

export function appendRoomMessageOp(paths: StorePaths, message: RoomMessage): RoomMessage {
  const msgMap = readJsonFile<Record<string, RoomMessage[]>>(paths.roomMessagesPath, {}, isRecord)
  const list = Array.isArray(msgMap[message.roomId]) ? msgMap[message.roomId]! : []
  list.push(message)
  msgMap[message.roomId] = list.slice(-MAX_MESSAGES_PER_THREAD)
  writeJsonAtomic(paths.roomMessagesPath, msgMap)
  return message
}

export function listTasksOp(paths: StorePaths): TaskRecord[] {
  return readJsonFile<TaskRecord[]>(paths.tasksPath, [], Array.isArray)
}

export function upsertTaskOp(paths: StorePaths, task: TaskRecord): TaskRecord {
  const tasks = listTasksOp(paths)
  const idx = tasks.findIndex((t) => t.id === task.id)
  if (idx >= 0) {
    tasks[idx] = task
  } else {
    tasks.unshift(task)
  }
  writeJsonAtomic(paths.tasksPath, tasks.slice(0, MAX_TASK_HISTORY))
  return task
}

export function listOrchestratorMessagesOp(
  paths: StorePaths,
  sessionId = 'default'
): OrchestratorMessage[] {
  const msgMap = readJsonFile<Record<string, OrchestratorMessage[]>>(
    paths.orchestratorMessagesPath,
    {},
    isRecord
  )
  return Array.isArray(msgMap[sessionId]) ? msgMap[sessionId]! : []
}

export function appendOrchestratorMessageOp(
  paths: StorePaths,
  message: OrchestratorMessage
): OrchestratorMessage {
  const msgMap = readJsonFile<Record<string, OrchestratorMessage[]>>(
    paths.orchestratorMessagesPath,
    {},
    isRecord
  )
  const list = Array.isArray(msgMap[message.sessionId]) ? msgMap[message.sessionId]! : []
  list.push(message)
  msgMap[message.sessionId] = list.slice(-MAX_MESSAGES_PER_THREAD)
  writeJsonAtomic(paths.orchestratorMessagesPath, msgMap)
  return message
}

export function clearOrchestratorMessagesOp(paths: StorePaths, sessionId = 'default'): void {
  const msgMap = readJsonFile<Record<string, OrchestratorMessage[]>>(
    paths.orchestratorMessagesPath,
    {},
    isRecord
  )
  msgMap[sessionId] = []
  writeJsonAtomic(paths.orchestratorMessagesPath, msgMap)
}
