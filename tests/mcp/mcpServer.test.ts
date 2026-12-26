import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { McpApprovalRequest, TaskRecord } from '@shared/types'
import { MemoryStore } from '../../src/main/memory/memoryStore'
import { ApprovalGate } from '../../src/main/mcp/approvalGate'
import { MuseIsleMcpServer } from '../../src/main/mcp/mcpServer'
import { forwardJsonRpcMessage } from '../../src/main/mcp/stdioBridge'
import type {
  MuseDispatcherPort,
  MuseDispatchInput,
  MuseLiveStateView
} from '../../src/main/orchestrator/dispatcherPort'
import type {
  OrchestratorEngine,
  RunDelegatedGoalResult
} from '../../src/main/orchestrator/orchestratorEngine'
import type { SafeStorageLike } from '../../src/main/security/safeStorageGuard'
import { UNIFORM_NOT_FOUND_MESSAGE } from '../../src/main/security/visibilityGuard'
import { AppStore } from '../../src/main/store/appStore'
import { SecretStore } from '../../src/main/store/secretStore'

function createFakeSafeStorage(): SafeStorageLike {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (text) => Buffer.from(`enc:${text}`, 'utf8'),
    decryptString: (buf) => buf.toString('utf8').replace(/^enc:/, '')
  }
}

class FakeDispatcher implements MuseDispatcherPort {
  readonly dispatches: MuseDispatchInput[] = []
  private readonly tasks = new Map<string, TaskRecord>()

  async dispatchToMuse(input: MuseDispatchInput): Promise<TaskRecord> {
    this.dispatches.push(input)
    const now = Date.now()
    const task: TaskRecord = {
      id: `mtask_${this.dispatches.length}`,
      source: input.source,
      accountId: input.accountId,
      title: input.title ?? input.prompt.slice(0, 60),
      prompt: input.prompt,
      status: 'completed',
      resultText: `Direct Muse Output: ${input.prompt}`,
      createdAt: now,
      completedAt: now,
      updatedAt: now
    }
    this.tasks.set(task.id, task)
    return task
  }

  async waitForTask(taskId: string): Promise<TaskRecord> {
    const task = this.tasks.get(taskId)
    if (!task) throw new Error(`Missing task ${taskId}`)
    return task
  }

  getTask(taskId: string): TaskRecord | undefined {
    return this.tasks.get(taskId)
  }

  async cancelTask(taskId: string): Promise<TaskRecord | null> {
    const task = this.tasks.get(taskId)
    if (!task) return null
    const cancelled: TaskRecord = { ...task, status: 'cancelled', updatedAt: Date.now() }
    this.tasks.set(taskId, cancelled)
    return cancelled
  }

  getLiveStates(): Record<string, MuseLiveStateView> {
    return {}
  }
}

async function mcpRpc(
  endpoint: string,
  token: string | null,
  method: string,
  params?: Record<string, unknown>
): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream'
  }
  if (token) {
    headers['Authorization'] = `Bearer ${token}`
  }
  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: params ?? {}
    })
  })
  const text = await res.text()
  return {
    status: res.status,
    body: text ? (JSON.parse(text) as Record<string, unknown>) : {}
  }
}

function parseToolText(rpcBody: Record<string, unknown>): {
  isError: boolean
  payload: Record<string, unknown>
} {
  const result = rpcBody.result as {
    isError?: boolean
    content?: Array<{ type: string; text: string }>
  }
  const text = result.content?.[0]?.text ?? '{}'
  return {
    isError: Boolean(result.isError),
    payload: JSON.parse(text) as Record<string, unknown>
  }
}

describe('MuseIsleMcpServer & ApprovalGate', () => {
  let tempDir: string
  let appStore: AppStore
  let secretStore: SecretStore
  let memoryStore: MemoryStore
  let dispatcher: FakeDispatcher
  let mcpServer: MuseIsleMcpServer | null = null

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'museisle-mcp-test-'))
    appStore = new AppStore(tempDir)
    secretStore = new SecretStore({ dataDir: tempDir, safeStorage: createFakeSafeStorage() })
    memoryStore = new MemoryStore(tempDir)
    dispatcher = new FakeDispatcher()
  })

  afterEach(async () => {
    if (mcpServer) {
      await mcpServer.stop()
      mcpServer = null
    }
    rmSync(tempDir, { recursive: true, force: true })
  })

  function createStubOrchestrator(): OrchestratorEngine {
    return {
      runDelegatedGoal: async (goal: string): Promise<RunDelegatedGoalResult> => ({
        message: {
          id: 'orch_mcp_1',
          sessionId: 'mcp',
          role: 'assistant',
          content: `Orchestrated answer for: ${goal}`,
          createdAt: Date.now()
        },
        dispatchedTaskIds: [],
        iterations: 1
      })
    } as unknown as OrchestratorEngine
  }

  it('enforces loopback Bearer auth, token rotation, routingPolicy tool exposure, and standalone anti-enumeration', async () => {
    const teamAcc = await appStore.createAccount({
      name: 'Muse Builder',
      roleNote: 'TypeScript & Electron builds',
      visibility: 'team'
    })
    const standaloneAcc = await appStore.createAccount({
      name: 'Private Vault',
      roleNote: 'Hidden personal account',
      visibility: 'standalone'
    })

    await appStore.updateMcpSettings({
      routingPolicy: 'both',
      approvalMode: 'allow_authorized',
      cooldownSec: 0,
      maxTasksPerHour: 20
    })

    mcpServer = new MuseIsleMcpServer({
      appStore,
      secretStore,
      memoryStore,
      orchestratorEngine: createStubOrchestrator(),
      dispatcher
    })

    const status = await mcpServer.start(0)
    expect(status.running).toBe(true)
    expect(status.host).toBe('127.0.0.1')
    const endpoint = status.endpointUrl
    const token = await mcpServer.ensureBearerToken()

    // 1. Missing or invalid Bearer token -> 401
    const unauth = await mcpRpc(endpoint, null, 'tools/list')
    expect(unauth.status).toBe(401)
    const badAuth = await mcpRpc(endpoint, 'wrong-token', 'tools/list')
    expect(badAuth.status).toBe(401)

    // 2. Default `both` routing policy exposes all 6 tools
    const listBoth = await mcpRpc(endpoint, token, 'tools/list')
    expect(listBoth.status).toBe(200)
    const namesBoth = (listBoth.body.result as { tools: Array<{ name: string }> }).tools.map(
      (t) => t.name
    )
    expect(namesBoth).toEqual(
      expect.arrayContaining([
        'list_muses',
        'get_workspace_brief',
        'get_task_result',
        'cancel_task',
        'delegate_task',
        'send_to_muse'
      ])
    )

    // 3. `orchestrator_only` hides `send_to_muse`
    await appStore.updateMcpSettings({ routingPolicy: 'orchestrator_only' })
    const listOrch = await mcpRpc(endpoint, token, 'tools/list')
    const namesOrch = (listOrch.body.result as { tools: Array<{ name: string }> }).tools.map(
      (t) => t.name
    )
    expect(namesOrch).toContain('delegate_task')
    expect(namesOrch).not.toContain('send_to_muse')

    // 4. `direct_only` hides `delegate_task`
    await appStore.updateMcpSettings({ routingPolicy: 'direct_only' })
    const listDirect = await mcpRpc(endpoint, token, 'tools/list')
    const namesDirect = (listDirect.body.result as { tools: Array<{ name: string }> }).tools.map(
      (t) => t.name
    )
    expect(namesDirect).toContain('send_to_muse')
    expect(namesDirect).not.toContain('delegate_task')

    // Restore `both`
    await appStore.updateMcpSettings({ routingPolicy: 'both' })

    // 5. `list_muses` NEVER leaks standalone account
    const listMusesRes = await mcpRpc(endpoint, token, 'tools/call', {
      name: 'list_muses',
      arguments: {}
    })
    const musesParsed = parseToolText(listMusesRes.body)
    expect(musesParsed.isError).toBe(false)
    expect(musesParsed.payload.count).toBe(1)
    expect(JSON.stringify(musesParsed.payload)).toContain(teamAcc.id)
    expect(JSON.stringify(musesParsed.payload)).not.toContain(standaloneAcc.id)
    expect(JSON.stringify(musesParsed.payload)).not.toContain('Private Vault')

    // 6. Anti-enumeration: standalone ID and nonexistent ID return exact same `Account not found`
    const probeStandalone = await mcpRpc(endpoint, token, 'tools/call', {
      name: 'send_to_muse',
      arguments: { muse_id: standaloneAcc.id, prompt: 'Hello' }
    })
    const probeMissing = await mcpRpc(endpoint, token, 'tools/call', {
      name: 'send_to_muse',
      arguments: { muse_id: 'nonexistent-uuid', prompt: 'Hello' }
    })
    const standaloneParsed = parseToolText(probeStandalone.body)
    const missingParsed = parseToolText(probeMissing.body)
    expect(standaloneParsed.isError).toBe(true)
    expect(missingParsed.isError).toBe(true)
    expect(standaloneParsed.payload.error).toBe(UNIFORM_NOT_FOUND_MESSAGE)
    expect(missingParsed.payload.error).toBe(UNIFORM_NOT_FOUND_MESSAGE)

    // 7. `send_to_muse` + `delegate_task` + `get_task_result` end-to-end
    const directRes = await mcpRpc(endpoint, token, 'tools/call', {
      name: 'send_to_muse',
      arguments: { muse_id: teamAcc.id, prompt: 'Run smoke build', wait_sec: 5 }
    })
    const directParsed = parseToolText(directRes.body)
    expect(directParsed.isError).toBe(false)
    expect(directParsed.payload.status).toBe('completed')
    expect(directParsed.payload.resultText).toBe('Direct Muse Output: Run smoke build')

    const delegateRes = await mcpRpc(endpoint, token, 'tools/call', {
      name: 'delegate_task',
      arguments: { goal: 'Summarize recent releases', wait_sec: 5 }
    })
    const delegateParsed = parseToolText(delegateRes.body)
    expect(delegateParsed.isError).toBe(false)
    expect(delegateParsed.payload.status).toBe('completed')
    expect(delegateParsed.payload.resultText).toBe(
      'Orchestrated answer for: Summarize recent releases'
    )

    const queryResult = await mcpRpc(endpoint, token, 'tools/call', {
      name: 'get_task_result',
      arguments: { task_id: delegateParsed.payload.task_id }
    })
    expect(parseToolText(queryResult.body).payload.status).toBe('completed')

    // 8. stdioBridge forwarding helper works seamlessly against loopback HTTP MCP
    const stdioLines = await forwardJsonRpcMessage(
      JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'tools/list', params: {} }),
      { endpointUrl: endpoint, token }
    )
    expect(stdioLines).toHaveLength(1)
    expect(stdioLines[0]).toContain('list_muses')

    // 9. Token rotation invalidates old token & client snippets reflect new token
    const rotated = await mcpServer.rotateToken()
    expect(rotated.token).not.toBe(token)
    const oldTokenCheck = await mcpRpc(endpoint, token, 'tools/list')
    expect(oldTokenCheck.status).toBe(401)
    const newTokenCheck = await mcpRpc(endpoint, rotated.token, 'tools/list')
    expect(newTokenCheck.status).toBe(200)

    const snippets = await mcpServer.generateClientSnippets()
    expect(snippets.claudeCode).toContain(endpoint)
    expect(snippets.claudeCode).toContain(rotated.token)
    expect(snippets.codex).toContain(endpoint)
  })

  it('enforces desktop approval gate (prompt_every_write / read_only), cooldown, and hourly rate limit', async () => {
    const teamAcc = await appStore.createAccount({
      name: 'Muse Guarded',
      roleNote: 'Guarded worker',
      visibility: 'team'
    })

    let fakeNow = 1_700_000_000_000
    const pendingRequests: McpApprovalRequest[] = []
    const gate = new ApprovalGate({
      approvalTimeoutMs: 5000,
      now: () => fakeNow,
      onApprovalRequested: (req) => pendingRequests.push(req)
    })

    await appStore.updateMcpSettings({
      routingPolicy: 'both',
      approvalMode: 'prompt_every_write',
      cooldownSec: 15,
      maxTasksPerHour: 2
    })

    mcpServer = new MuseIsleMcpServer({
      appStore,
      secretStore,
      memoryStore,
      orchestratorEngine: createStubOrchestrator(),
      dispatcher,
      approvalGate: gate
    })

    const status = await mcpServer.start(0)
    const token = await mcpServer.ensureBearerToken()

    // 1. Prompt approval -> deny
    const deniedCallPromise = mcpRpc(status.endpointUrl, token, 'tools/call', {
      name: 'send_to_muse',
      arguments: { muse_id: teamAcc.id, prompt: 'First attempt', wait_sec: 2 }
    })
    await new Promise((r) => setTimeout(r, 30))
    expect(pendingRequests).toHaveLength(1)
    mcpServer.resolveApproval(pendingRequests[0]!.id, 'denied')
    const deniedParsed = parseToolText((await deniedCallPromise).body)
    expect(deniedParsed.isError).toBe(true)
    expect(deniedParsed.payload.code).toBe('APPROVAL_DENIED')

    // 2. Prompt approval -> approve
    const approvedCallPromise = mcpRpc(status.endpointUrl, token, 'tools/call', {
      name: 'send_to_muse',
      arguments: { muse_id: teamAcc.id, prompt: 'Approved task 1', wait_sec: 2 }
    })
    await new Promise((r) => setTimeout(r, 30))
    expect(pendingRequests).toHaveLength(2)
    mcpServer.resolveApproval(pendingRequests[1]!.id, 'approved')
    const approvedParsed = parseToolText((await approvedCallPromise).body)
    expect(approvedParsed.isError).toBe(false)
    expect(approvedParsed.payload.status).toBe('completed')

    // 3. Immediate second dispatch hits 15s cooldown
    const cooldownRes = await mcpRpc(status.endpointUrl, token, 'tools/call', {
      name: 'send_to_muse',
      arguments: { muse_id: teamAcc.id, prompt: 'Too fast', wait_sec: 2 }
    })
    const cooldownParsed = parseToolText(cooldownRes.body)
    expect(cooldownParsed.isError).toBe(true)
    expect(cooldownParsed.payload.code).toBe('COOLDOWN_ACTIVE')

    // 4. Advance clock past cooldown, switch to allow_authorized -> 2nd task succeeds, 3rd hits hourly limit (2/hr)
    await appStore.updateMcpSettings({ approvalMode: 'allow_authorized' })
    fakeNow += 20_000
    const secondOk = await mcpRpc(status.endpointUrl, token, 'tools/call', {
      name: 'send_to_muse',
      arguments: { muse_id: teamAcc.id, prompt: 'Approved task 2', wait_sec: 2 }
    })
    expect(parseToolText(secondOk.body).isError).toBe(false)

    fakeNow += 20_000
    const rateLimited = await mcpRpc(status.endpointUrl, token, 'tools/call', {
      name: 'send_to_muse',
      arguments: { muse_id: teamAcc.id, prompt: 'Exceeds hourly cap', wait_sec: 2 }
    })
    const rateParsed = parseToolText(rateLimited.body)
    expect(rateParsed.isError).toBe(true)
    expect(rateParsed.payload.code).toBe('RATE_LIMIT_EXCEEDED')

    // 5. read_only blocks all writes immediately
    await appStore.updateMcpSettings({ approvalMode: 'read_only' })
    fakeNow += 61 * 60 * 1000
    const readOnlyRes = await mcpRpc(status.endpointUrl, token, 'tools/call', {
      name: 'delegate_task',
      arguments: { goal: 'Should be blocked' }
    })
    const readOnlyParsed = parseToolText(readOnlyRes.body)
    expect(readOnlyParsed.isError).toBe(true)
    expect(readOnlyParsed.payload.code).toBe('READ_ONLY_MODE')
  })
  it('answers inherited object names as unknown tools without exposing any account', async () => {
    const hidden = await appStore.createAccount({ name: 'Private Vault', visibility: 'standalone' })
    await appStore.updateMcpSettings({
      routingPolicy: 'both',
      approvalMode: 'allow_authorized',
      cooldownSec: 0
    })
    mcpServer = new MuseIsleMcpServer({
      appStore,
      secretStore,
      memoryStore,
      orchestratorEngine: createStubOrchestrator(),
      dispatcher
    })
    const { endpointUrl } = await mcpServer.start(0)
    const token = await mcpServer.ensureBearerToken()

    for (const name of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      const res = await mcpRpc(endpointUrl, token, 'tools/call', { name, arguments: {} })
      expect(parseToolText(res.body)).toEqual({
        isError: true,
        payload: { error: `Unknown tool: ${name}` }
      })
      expect(JSON.stringify(res.body)).not.toContain(hidden.id)
    }
  })
})
