/**
 * Multi-account collaboration group chat engine (`RoomEngine`).
 *
 * Supports two collaboration modes (`RoomMode` from `@shared/types`):
 * - `'orchestrator_led'`: user message -> Orchestrator analyzes room's visible `team` members,
 *   delegates subtasks via `MuseDispatcherPort`, and posts final synthesis into the room.
 * - `'manual_mention'`: parses `@Name` or `@all` mentions in the message -> dispatches to
 *   mentioned `team` members via `MuseDispatcherPort` (staggered automatically by scheduler)
 *   and posts each Muse's reply bubble into the room.
 *
 * Hard `standalone` protection:
 * - `createRoom` / `updateRoom` sanitize member lists via `VisibilityGuard`.
 * - `handleAccountVisibilityChanged(accountId, 'standalone')` immediately strips the account
 *   from all rooms and persists the update.
 */

import { randomUUID } from 'node:crypto'
import type { AccountVisibility, MuseAccount, Room, RoomMessage, RoomMode } from '@shared/types'
import type { MemoryStore } from '../memory/memoryStore'
import type { MuseDispatcherPort } from '../orchestrator/dispatcherPort'
import type { OrchestratorEngine } from '../orchestrator/orchestratorEngine'
import { filterTeamAccounts, sanitizeRoomMembers } from '../security/visibilityGuard'
import type { AppStore } from '../store/appStore'

export interface RoomEngineDependencies {
  appStore: AppStore
  orchestratorEngine: OrchestratorEngine
  dispatcher: MuseDispatcherPort
  memoryStore: MemoryStore
  onRoomMessage?: (message: RoomMessage) => void
  taskWaitTimeoutMs?: number
}

export interface CreateRoomInput {
  name: string
  description?: string
  mode?: RoomMode
  memberAccountIds: string[]
  orchestratorEnabled?: boolean
}

export type UpdateRoomPatch = Partial<
  Pick<Room, 'name' | 'description' | 'mode' | 'memberAccountIds' | 'orchestratorEnabled'>
>

export interface SendRoomMessageResult {
  userMessage: RoomMessage
  replies: RoomMessage[]
  taskIds: string[]
}

/**
 * Parse `@all` / `@Name` / `@accountId` mentions against the room's visible `team` members.
 */
export function parseRoomMentions(
  content: string,
  teamMembers: readonly MuseAccount[]
): { mentioned: MuseAccount[]; isAll: boolean } {
  if (/(?:^|\s)@(?:all|所有人)\b/i.test(content)) {
    return { mentioned: [...teamMembers], isAll: true }
  }

  const lower = content.toLowerCase()
  const matched: MuseAccount[] = []
  const seen = new Set<string>()

  // Sort longer names first so `@Muse Pro` matches before `@Muse`
  const sorted = [...teamMembers].sort((a, b) => b.name.length - a.name.length)

  for (const member of sorted) {
    const candidates = [member.name.trim(), member.id.trim()].filter(Boolean)
    const compactName = member.name.replace(/\s+/g, '')
    if (compactName && compactName !== member.name.trim()) {
      candidates.push(compactName)
    }

    for (const candidate of candidates) {
      const needle = `@${candidate.toLowerCase()}`
      const idx = lower.indexOf(needle)
      if (idx < 0) continue
      const before = idx === 0 ? ' ' : lower[idx - 1]!
      const after = idx + needle.length >= lower.length ? ' ' : lower[idx + needle.length]!
      const validBefore = /[\s,.;:!?()[\]{}"'，。！？、]/.test(before)
      const validAfter = /[\s,.;:!?()[\]{}"'，。！？、]/.test(after)
      if (validBefore && validAfter) {
        if (!seen.has(member.id)) {
          seen.add(member.id)
          matched.push(member)
        }
        break
      }
    }
  }

  return { mentioned: matched, isAll: false }
}

function stripMentionTokens(content: string, members: readonly MuseAccount[]): string {
  let cleaned = content.replace(/(?:^|\s)@(?:all|所有人)\b/gi, ' ')
  for (const member of members) {
    const escaped = member.name.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (escaped) {
      cleaned = cleaned.replace(new RegExp(`@${escaped}`, 'gi'), ' ')
    }
    const escapedId = member.id.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (escapedId) {
      cleaned = cleaned.replace(new RegExp(`@${escapedId}`, 'gi'), ' ')
    }
  }
  const result = cleaned.replace(/\s+/g, ' ').trim()
  return result || content.trim()
}

export class RoomEngine {
  private readonly appStore: AppStore
  private readonly orchestratorEngine: OrchestratorEngine
  private readonly dispatcher: MuseDispatcherPort
  private readonly memoryStore: MemoryStore
  private readonly onRoomMessage?: (message: RoomMessage) => void
  private readonly taskWaitTimeoutMs: number

  constructor(deps: RoomEngineDependencies) {
    this.appStore = deps.appStore
    this.orchestratorEngine = deps.orchestratorEngine
    this.dispatcher = deps.dispatcher
    this.memoryStore = deps.memoryStore
    this.onRoomMessage = deps.onRoomMessage
    this.taskWaitTimeoutMs = Math.max(1000, deps.taskWaitTimeoutMs ?? 180_000)
  }

  // ---------------------------------------------------------------------------
  // Room CRUD (strictly sanitized via VisibilityGuard)
  // ---------------------------------------------------------------------------

  listRooms(): Room[] {
    return this.appStore.listRooms()
  }

  getRoom(roomId: string): Room | undefined {
    return this.appStore.getRoom(roomId)
  }

  getMessages(roomId: string): RoomMessage[] {
    return this.appStore.listRoomMessages(roomId)
  }

  async createRoom(input: CreateRoomInput): Promise<Room> {
    const accounts = this.appStore.listAccounts()
    const sanitizedMembers = sanitizeRoomMembers(input.memberAccountIds, accounts)
    return await this.appStore.createRoom({
      ...input,
      memberAccountIds: sanitizedMembers
    })
  }

  async updateRoom(roomId: string, patch: UpdateRoomPatch): Promise<Room> {
    const accounts = this.appStore.listAccounts()
    const nextPatch: UpdateRoomPatch = { ...patch }
    if (patch.memberAccountIds !== undefined) {
      nextPatch.memberAccountIds = sanitizeRoomMembers(patch.memberAccountIds, accounts)
    }
    return await this.appStore.updateRoom(roomId, nextPatch)
  }

  async deleteRoom(roomId: string): Promise<void> {
    await this.appStore.deleteRoom(roomId)
  }

  /**
   * Hard visibility invariant: whenever an account transitions to `'standalone'`,
   * immediately remove it from all rooms and post no private details.
   */
  async handleAccountVisibilityChanged(
    accountId: string,
    nextVisibility: AccountVisibility
  ): Promise<Room[]> {
    if (nextVisibility !== 'standalone') {
      return this.listRooms()
    }
    const updatedRooms: Room[] = []
    const rooms = this.appStore.listRooms()
    for (const room of rooms) {
      if (room.memberAccountIds.includes(accountId)) {
        const nextMembers = room.memberAccountIds.filter((id) => id !== accountId)
        const updated = await this.appStore.updateRoom(room.id, {
          memberAccountIds: nextMembers
        })
        updatedRooms.push(updated)
      } else {
        updatedRooms.push(room)
      }
    }
    return updatedRooms
  }

  // ---------------------------------------------------------------------------
  // Message Dispatch (Orchestrator-Led vs Manual `@mention`)
  // ---------------------------------------------------------------------------

  private async postRoomMessage(message: RoomMessage): Promise<RoomMessage> {
    await this.appStore.appendRoomMessage(message)
    this.onRoomMessage?.(message)
    return message
  }

  private getRoomTeamMembers(room: Room): MuseAccount[] {
    const teamAccounts = filterTeamAccounts(this.appStore.listAccounts())
    const byId = new Map(teamAccounts.map((acc) => [acc.id, acc]))
    const result: MuseAccount[] = []
    for (const memberId of room.memberAccountIds) {
      const account = byId.get(memberId)
      if (account) result.push(account)
    }
    return result
  }

  async sendMessage(
    roomId: string,
    content: string,
    options?: { signal?: AbortSignal }
  ): Promise<SendRoomMessageResult> {
    const room = this.appStore.getRoom(roomId)
    if (!room) {
      throw new Error(`Room not found: ${roomId}`)
    }

    const trimmed = content.trim()
    if (!trimmed) {
      throw new Error('Message content cannot be empty')
    }

    const teamMembers = this.getRoomTeamMembers(room)
    const { mentioned } = parseRoomMentions(trimmed, teamMembers)

    const userMessage = await this.postRoomMessage({
      id: `rmsg_${randomUUID().slice(0, 12)}`,
      roomId: room.id,
      role: 'user',
      authorName: 'You',
      content: trimmed,
      mentionedAccountIds: mentioned.length > 0 ? mentioned.map((m) => m.id) : undefined,
      status: 'done',
      createdAt: Date.now()
    })

    if (room.mode === 'orchestrator_led' && room.orchestratorEnabled) {
      return await this.handleOrchestratorLedMessage(
        room,
        teamMembers,
        userMessage,
        options?.signal
      )
    }
    return await this.handleManualMentionMessage(room, teamMembers, mentioned, userMessage)
  }

  private async handleOrchestratorLedMessage(
    room: Room,
    teamMembers: readonly MuseAccount[],
    userMessage: RoomMessage,
    signal?: AbortSignal
  ): Promise<SendRoomMessageResult> {
    const replies: RoomMessage[] = []
    if (teamMembers.length === 0) {
      const sysMsg = await this.postRoomMessage({
        id: `rmsg_${randomUUID().slice(0, 12)}`,
        roomId: room.id,
        role: 'system',
        authorName: 'System',
        content: 'No team Muse members are currently assigned to this room.',
        status: 'done',
        createdAt: Date.now()
      })
      replies.push(sysMsg)
      return { userMessage, replies, taskIds: [] }
    }

    const recentHistory = this.appStore
      .listRoomMessages(room.id)
      .slice(-12)
      .map((m) => `[${m.authorName}]: ${m.content}`)
      .join('\n')

    const memberSummary = teamMembers
      .map((m) => `- ${m.name} (id=${m.id}): ${m.roleNote || 'No role note'}`)
      .join('\n')

    const extraContext = [
      `Room: "${room.name}" (id=${room.id})`,
      room.description ? `Description: ${room.description}` : '',
      'Allowed Room Team Members (dispatch ONLY to these IDs):',
      memberSummary,
      '',
      'Recent Room Transcript:',
      recentHistory
    ]
      .filter(Boolean)
      .join('\n')

    const goalResult = await this.orchestratorEngine.runDelegatedGoal(userMessage.content, {
      sessionId: `room:${room.id}`,
      persistHistory: false,
      source: 'room',
      roomId: room.id,
      allowedAccountIds: teamMembers.map((m) => m.id),
      extraContext,
      signal
    })

    // Post individual Muse result bubbles for any completed delegated tasks
    const membersById = new Map(teamMembers.map((m) => [m.id, m]))
    for (const taskId of goalResult.dispatchedTaskIds) {
      const task = this.dispatcher.getTask(taskId)
      if (!task || !task.accountId) continue
      const member = membersById.get(task.accountId)
      if (!member) continue
      if (task.status === 'completed' || task.status === 'failed') {
        const bubble = await this.postRoomMessage({
          id: `rmsg_${randomUUID().slice(0, 12)}`,
          roomId: room.id,
          role: 'muse',
          authorId: member.id,
          authorName: member.name,
          content:
            task.status === 'completed'
              ? task.resultText || '(Task completed with no text output.)'
              : `Task failed: ${task.error || 'Unknown error'}`,
          taskIds: [task.id],
          status: task.status === 'completed' ? 'done' : 'error',
          createdAt: Date.now()
        })
        replies.push(bubble)
      }
    }

    const synthesisMsg = await this.postRoomMessage({
      id: `rmsg_${randomUUID().slice(0, 12)}`,
      roomId: room.id,
      role: 'orchestrator',
      authorName: 'Orchestrator',
      content: goalResult.message.content,
      taskIds: goalResult.dispatchedTaskIds.length > 0 ? goalResult.dispatchedTaskIds : undefined,
      status: 'done',
      createdAt: Date.now()
    })
    replies.push(synthesisMsg)

    return {
      userMessage,
      replies,
      taskIds: goalResult.dispatchedTaskIds
    }
  }

  private async handleManualMentionMessage(
    room: Room,
    teamMembers: readonly MuseAccount[],
    mentioned: readonly MuseAccount[],
    userMessage: RoomMessage
  ): Promise<SendRoomMessageResult> {
    const replies: RoomMessage[] = []
    if (mentioned.length === 0) {
      const memberNames = teamMembers.map((m) => `@${m.name}`).join(', ')
      const hint =
        teamMembers.length === 0
          ? 'No team Muse members are currently assigned to this room.'
          : `Mention at least one team Muse (${memberNames}) or @all to dispatch in manual mode.`
      const sysMsg = await this.postRoomMessage({
        id: `rmsg_${randomUUID().slice(0, 12)}`,
        roomId: room.id,
        role: 'system',
        authorName: 'System',
        content: hint,
        status: 'done',
        createdAt: Date.now()
      })
      replies.push(sysMsg)
      return { userMessage, replies, taskIds: [] }
    }

    const cleanPrompt = stripMentionTokens(userMessage.content, mentioned)
    const dispatchedEntries: Array<{ member: MuseAccount; taskId: string }> = []

    // Dispatch to all mentioned team members; the underlying scheduler staggers automatically
    for (const member of mentioned) {
      const task = await this.dispatcher.dispatchToMuse({
        accountId: member.id,
        prompt: cleanPrompt,
        source: 'room',
        roomId: room.id,
        title: `[${room.name}] ${cleanPrompt.slice(0, 60)}`
      })
      dispatchedEntries.push({ member, taskId: task.id })
    }

    // Wait concurrently for all dispatched tasks and post each Muse reply bubble
    const settled = await Promise.all(
      dispatchedEntries.map(async ({ member, taskId }) => {
        try {
          const finished = await this.dispatcher.waitForTask(taskId, this.taskWaitTimeoutMs)
          this.memoryStore.recordDispatchedTask(finished, member)
          return await this.postRoomMessage({
            id: `rmsg_${randomUUID().slice(0, 12)}`,
            roomId: room.id,
            role: 'muse',
            authorId: member.id,
            authorName: member.name,
            content:
              finished.status === 'completed'
                ? finished.resultText || '(Completed without text output.)'
                : `Task ${finished.status}: ${finished.error || 'No additional detail.'}`,
            taskIds: [finished.id],
            status: finished.status === 'completed' ? 'done' : 'error',
            createdAt: Date.now()
          })
        } catch (err) {
          return await this.postRoomMessage({
            id: `rmsg_${randomUUID().slice(0, 12)}`,
            roomId: room.id,
            role: 'muse',
            authorId: member.id,
            authorName: member.name,
            content: `Dispatch error: ${err instanceof Error ? err.message : String(err)}`,
            taskIds: [taskId],
            status: 'error',
            createdAt: Date.now()
          })
        }
      })
    )

    replies.push(...settled)
    return {
      userMessage,
      replies,
      taskIds: dispatchedEntries.map((e) => e.taskId)
    }
  }
}
