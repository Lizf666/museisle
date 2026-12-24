/**
 * Desktop approval gate & anti-abuse rate limiter for the local MuseIsle MCP Server.
 *
 * Enforces:
 * - `approvalMode`:
 *   - `'read_only'`: blocks all external write tools (`delegate_task`, `send_to_muse`)
 *   - `'prompt_every_write'`: enqueues a desktop approval request and awaits user decision or timeout
 *   - `'allow_authorized'`: auto-approves requests that already passed Bearer token auth
 * - Per-account cooldown (`cooldownSec`) to prevent tight-loop hammering of any Muse account
 * - Hourly write dispatch ceiling (`maxTasksPerHour`) per target bucket
 */

import { randomUUID } from 'node:crypto'
import type {
  McpApprovalDecision,
  McpApprovalMode,
  McpApprovalRequest,
  McpSettings
} from '@shared/types'

export interface ApprovalGateOptions {
  approvalTimeoutMs?: number
  onApprovalRequested?: (request: McpApprovalRequest) => void
  now?: () => number
}

export interface WriteGateInput {
  toolName: 'delegate_task' | 'send_to_muse'
  clientName?: string
  accountId?: string
  accountName?: string
  prompt: string
  settings: McpSettings
}

export type ApprovalGateErrorCode =
  | 'READ_ONLY_MODE'
  | 'COOLDOWN_ACTIVE'
  | 'RATE_LIMIT_EXCEEDED'
  | 'APPROVAL_DENIED'
  | 'APPROVAL_EXPIRED'

export class McpGateError extends Error {
  readonly code: ApprovalGateErrorCode

  constructor(code: ApprovalGateErrorCode, message: string) {
    super(message)
    this.name = 'McpGateError'
    this.code = code
  }
}

interface PendingEntry {
  request: McpApprovalRequest
  resolve: (decision: McpApprovalDecision) => void
  timer: NodeJS.Timeout
}

const ONE_HOUR_MS = 60 * 60 * 1000
const MAX_HISTORY_RECORDS = 100

/**
 * Normalize approval mode aliases (supports both canonical `@shared/types` values
 * and human-friendly aliases if passed in tests).
 */
function normalizeApprovalMode(mode: McpApprovalMode | string): McpApprovalMode {
  if (mode === 'allow_authorized' || mode === 'auto_allow') return 'allow_authorized'
  if (mode === 'read_only') return 'read_only'
  return 'prompt_every_write'
}

export class ApprovalGate {
  private readonly approvalTimeoutMs: number
  private readonly onApprovalRequested?: (request: McpApprovalRequest) => void
  private readonly now: () => number
  private readonly pending = new Map<string, PendingEntry>()
  private readonly history: McpApprovalRequest[] = []
  private readonly lastDispatchByBucket = new Map<string, number>()
  private readonly hourlyDispatchesByBucket = new Map<string, number[]>()

  constructor(options?: ApprovalGateOptions) {
    this.approvalTimeoutMs = Math.max(500, options?.approvalTimeoutMs ?? 120_000)
    this.onApprovalRequested = options?.onApprovalRequested
    this.now = options?.now ?? (() => Date.now())
  }

  private bucketKey(input: Pick<WriteGateInput, 'toolName' | 'accountId'>): string {
    return input.accountId ? `account:${input.accountId}` : `tool:${input.toolName}`
  }

  private pruneOldTimestamps(bucket: string, currentMs: number): number[] {
    const cutoff = currentMs - ONE_HOUR_MS
    const list = this.hourlyDispatchesByBucket.get(bucket) ?? []
    const kept = list.filter((ts) => ts > cutoff)
    this.hourlyDispatchesByBucket.set(bucket, kept)
    return kept
  }

  /**
   * Check per-account cooldown & hourly rate ceiling without mutating quota yet.
   */
  checkRateLimits(input: Pick<WriteGateInput, 'toolName' | 'accountId' | 'settings'>): void {
    const currentMs = this.now()
    const bucket = this.bucketKey(input)

    const cooldownMs = Math.max(0, input.settings.cooldownSec) * 1000
    if (cooldownMs > 0) {
      const last = this.lastDispatchByBucket.get(bucket)
      if (last !== undefined) {
        const elapsed = currentMs - last
        if (elapsed < cooldownMs) {
          const waitSec = Math.ceil((cooldownMs - elapsed) / 1000)
          throw new McpGateError(
            'COOLDOWN_ACTIVE',
            `Cooldown active for target (${waitSec}s remaining; limit is 1 dispatch per ${input.settings.cooldownSec}s).`
          )
        }
      }
    }

    const maxPerHour = Math.max(1, input.settings.maxTasksPerHour)
    const recent = this.pruneOldTimestamps(bucket, currentMs)
    if (recent.length >= maxPerHour) {
      throw new McpGateError(
        'RATE_LIMIT_EXCEEDED',
        `Hourly dispatch limit reached (${maxPerHour} tasks/hour for this target).`
      )
    }
  }

  private recordQuotaUsage(input: Pick<WriteGateInput, 'toolName' | 'accountId'>): void {
    const currentMs = this.now()
    const bucket = this.bucketKey(input)
    this.lastDispatchByBucket.set(bucket, currentMs)
    const recent = this.pruneOldTimestamps(bucket, currentMs)
    recent.push(currentMs)
    this.hourlyDispatchesByBucket.set(bucket, recent)
  }

  private pushHistory(request: McpApprovalRequest): void {
    this.history.unshift(request)
    if (this.history.length > MAX_HISTORY_RECORDS) {
      this.history.length = MAX_HISTORY_RECORDS
    }
  }

  /**
   * Gate an external MCP write tool call (`delegate_task` or `send_to_muse`).
   * Throws `McpGateError` if blocked, rate-limited, denied, or expired.
   */
  async authorizeWrite(input: WriteGateInput): Promise<void> {
    const mode = normalizeApprovalMode(input.settings.approvalMode)

    if (mode === 'read_only') {
      throw new McpGateError(
        'READ_ONLY_MODE',
        'MCP server is currently in read_only mode; external task dispatch is disabled.'
      )
    }

    this.checkRateLimits(input)

    if (mode === 'allow_authorized') {
      this.recordQuotaUsage(input)
      return
    }

    // `prompt_every_write`: enqueue pending desktop approval and wait
    const createdAt = this.now()
    const request: McpApprovalRequest = {
      id: `appr_${randomUUID().slice(0, 12)}`,
      toolName: input.toolName,
      clientName: input.clientName,
      accountId: input.accountId,
      accountName: input.accountName,
      promptPreview:
        input.prompt.length > 200 ? `${input.prompt.slice(0, 199).trimEnd()}…` : input.prompt,
      fullPrompt: input.prompt,
      decision: 'pending',
      createdAt,
      expiresAt: createdAt + this.approvalTimeoutMs
    }

    const decision = await new Promise<McpApprovalDecision>((resolve) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(request.id)
        if (!entry) return
        this.pending.delete(request.id)
        const expired: McpApprovalRequest = {
          ...entry.request,
          decision: 'expired',
          decidedAt: this.now()
        }
        this.pushHistory(expired)
        resolve('expired')
      }, this.approvalTimeoutMs)

      if (typeof timer.unref === 'function') {
        timer.unref()
      }

      this.pending.set(request.id, { request, resolve, timer })
      this.onApprovalRequested?.(request)
    })

    if (decision === 'denied') {
      throw new McpGateError('APPROVAL_DENIED', 'External dispatch request was denied by user.')
    }
    if (decision !== 'approved') {
      throw new McpGateError(
        'APPROVAL_EXPIRED',
        'External dispatch approval request timed out before user confirmation.'
      )
    }

    // Re-check rate limits right before committing quota in case concurrent approvals raced
    this.checkRateLimits(input)
    this.recordQuotaUsage(input)
  }

  listApprovals(): McpApprovalRequest[] {
    const pendingList = Array.from(this.pending.values())
      .map((entry) => entry.request)
      .sort((a, b) => b.createdAt - a.createdAt)
    return [...pendingList, ...this.history]
  }

  getPendingCount(): number {
    return this.pending.size
  }

  resolveApproval(
    approvalId: string,
    decision: Extract<McpApprovalDecision, 'approved' | 'denied'>
  ): McpApprovalRequest | null {
    const entry = this.pending.get(approvalId)
    if (!entry) return null
    clearTimeout(entry.timer)
    this.pending.delete(approvalId)
    const finalized: McpApprovalRequest = {
      ...entry.request,
      decision,
      decidedAt: this.now()
    }
    this.pushHistory(finalized)
    entry.resolve(decision)
    return finalized
  }

  /** Cancel all pending approval requests (e.g., on MCP server shutdown). */
  dispose(): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer)
      this.pending.delete(id)
      entry.resolve('expired')
    }
  }
}
