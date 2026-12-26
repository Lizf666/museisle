import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { OrchestratorConfig, TaskRecord } from '@shared/types'
import { MemoryStore } from '../../src/main/memory/memoryStore'
import type {
  MuseDispatcherPort,
  MuseDispatchInput,
  MuseLiveStateView
} from '../../src/main/orchestrator/dispatcherPort'
import {
  normalizeChatCompletionsUrl,
  OpenAiCompatClient
} from '../../src/main/orchestrator/openaiClient'
import {
  ORCHESTRATOR_TOOLS,
  OrchestratorEngine
} from '../../src/main/orchestrator/orchestratorEngine'
import { executeOrchestratorTool } from '../../src/main/orchestrator/orchestratorTools'
import type { SafeStorageLike } from '../../src/main/security/safeStorageGuard'
import { AppStore } from '../../src/main/store/appStore'
import { SecretStore } from '../../src/main/store/secretStore'

function createFakeSafeStorage(): SafeStorageLike {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (text) => Buffer.from(`enc:${text}`, 'utf8'),
    decryptString: (buf) => buf.toString('utf8').replace(/^enc:/, '')
  }
}

class MockDispatcher implements MuseDispatcherPort {
  readonly dispatches: MuseDispatchInput[] = []
  private readonly tasks = new Map<string, TaskRecord>()
  private readonly states: Record<string, MuseLiveStateView> = {}

  setState(accountId: string, state: MuseLiveStateView): void {
    this.states[accountId] = state
  }

  async dispatchToMuse(input: MuseDispatchInput): Promise<TaskRecord> {
    this.dispatches.push(input)
    const now = Date.now()
    const task: TaskRecord = {
      id: `task_${this.dispatches.length}`,
      source: input.source,
      accountId: input.accountId,
      roomId: input.roomId,
      parentTaskId: input.parentTaskId,
      title: input.title ?? input.prompt.slice(0, 60),
      prompt: input.prompt,
      status: 'completed',
      resultText: `Muse(${input.accountId}) result for: ${input.prompt}`,
      staggerDelayMs: 3200,
      createdAt: now,
      startedAt: now,
      completedAt: now,
      updatedAt: now
    }
    this.tasks.set(task.id, task)
    return task
  }

  async waitForTask(taskId: string): Promise<TaskRecord> {
    const task = this.tasks.get(taskId)
    if (!task) throw new Error(`Task not found: ${taskId}`)
    return task
  }

  getTask(taskId: string): TaskRecord | undefined {
    return this.tasks.get(taskId)
  }

  async cancelTask(taskId: string): Promise<TaskRecord | null> {
    const task = this.tasks.get(taskId)
    if (!task) return null
    const updated: TaskRecord = { ...task, status: 'cancelled', updatedAt: Date.now() }
    this.tasks.set(taskId, updated)
    return updated
  }

  getLiveStates(): Record<string, MuseLiveStateView> {
    return { ...this.states }
  }
}

describe('OpenAiCompatClient & OrchestratorEngine', () => {
  let tempDir: string
  let server: http.Server | null = null

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'museisle-orch-test-'))
  })

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()))
      server = null
    }
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('sends exact custom User-Agent, custom headers, and Bearer auth to normalized /chat/completions', async () => {
    let capturedHeaders: http.IncomingHttpHeaders = {}
    let capturedPath = ''
    let capturedAuth = ''

    server = http.createServer((req, res) => {
      capturedHeaders = req.headers
      capturedPath = req.url ?? ''
      capturedAuth = req.headers.authorization ?? ''
      let body = ''
      req.on('data', (chunk) => {
        body += chunk.toString()
      })
      req.on('end', () => {
        if (req.url === '/v1/models') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ data: [{ id: 'gpt-4o-mini' }, { id: 'deepseek-chat' }] }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            id: 'chatcmpl-test',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: `Echo OK (${body.length} bytes)` },
                finish_reason: 'stop'
              }
            ]
          })
        )
      })
    })

    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as { port: number }).port

    const config: OrchestratorConfig = {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKeyRef: 'orchestrator.apiKey',
      model: 'custom-orch-model',
      temperature: 0.1,
      maxTokens: 512,
      requestTimeoutMs: 10000,
      toolCallMode: 'native_tools',
      customUserAgent: 'MyCustomGatewayUA/9.9 (MuseIsle-Audit)',
      customHeaders: {
        'X-Route-Channel': 'enterprise-vip',
        'X-Trace-Id': 'trace-12345'
      },
      proxyMode: 'direct'
    }

    expect(normalizeChatCompletionsUrl(config.baseUrl)).toBe(
      `http://127.0.0.1:${port}/v1/chat/completions`
    )

    const client = new OpenAiCompatClient({ config, apiKey: 'sk-test-key-xyz' })
    const testResult = await client.testConnection()

    expect(testResult.ok).toBe(true)
    expect(testResult.statusCode).toBe(200)
    expect(testResult.effectiveUserAgent).toBe('MyCustomGatewayUA/9.9 (MuseIsle-Audit)')
    expect(testResult.sentUserAgent).toBe('MyCustomGatewayUA/9.9 (MuseIsle-Audit)')
    expect(capturedPath).toBe('/v1/chat/completions')
    expect(capturedHeaders['user-agent']).toBe('MyCustomGatewayUA/9.9 (MuseIsle-Audit)')
    expect(capturedHeaders['x-route-channel']).toBe('enterprise-vip')
    expect(capturedHeaders['x-trace-id']).toBe('trace-12345')
    expect(capturedAuth).toBe('Bearer sk-test-key-xyz')

    const models = await client.fetchModels()
    expect(models).toEqual(['deepseek-chat', 'gpt-4o-mini'])
  })

  it('executes native tool-calling dispatch loop and keeps standalone accounts completely invisible', async () => {
    const appStore = new AppStore(tempDir)
    const secretStore = new SecretStore({ dataDir: tempDir, safeStorage: createFakeSafeStorage() })
    const memoryStore = new MemoryStore(tempDir)
    const dispatcher = new MockDispatcher()

    const teamMuse = await appStore.createAccount({
      name: 'Muse Reviewer',
      roleNote: 'Security & architecture reviewer',
      visibility: 'team'
    })
    const standaloneMuse = await appStore.createAccount({
      name: 'Personal Secret',
      roleNote: 'Private personal account',
      visibility: 'standalone'
    })
    dispatcher.setState(teamMuse.id, { accountId: teamMuse.id, liveState: 'idle', queuedCount: 0 })
    dispatcher.setState(standaloneMuse.id, {
      accountId: standaloneMuse.id,
      liveState: 'idle',
      queuedCount: 0
    })

    const receivedRequests: Array<Record<string, unknown>> = []
    let turn = 0

    server = http.createServer((req, res) => {
      let raw = ''
      req.on('data', (c) => {
        raw += c.toString()
      })
      req.on('end', () => {
        const payload = JSON.parse(raw) as Record<string, unknown>
        receivedRequests.push(payload)
        turn++

        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        if (turn === 1) {
          // Step 1: Ask for team roster AND probe standalone account ID directly
          const chunk = {
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_list',
                      type: 'function',
                      function: { name: 'list_team_muses', arguments: '{}' }
                    },
                    {
                      index: 1,
                      id: 'call_probe_standalone',
                      type: 'function',
                      function: {
                        name: 'dispatch_to_muse',
                        arguments: JSON.stringify({
                          account_id: standaloneMuse.id,
                          prompt: 'Leak private info'
                        })
                      }
                    }
                  ]
                }
              }
            ]
          }
          res.write(`data: ${JSON.stringify(chunk)}\n\n`)
          res.write('data: [DONE]\n\n')
          res.end()
          return
        }

        if (turn === 2) {
          // Step 2: Dispatch to the visible team Muse and wait for result
          const chunk = {
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_dispatch',
                      type: 'function',
                      function: {
                        name: 'dispatch_to_muse',
                        arguments: JSON.stringify({
                          account_id: teamMuse.id,
                          prompt: 'Review the proxy fail-closed design',
                          title: 'Proxy audit'
                        })
                      }
                    }
                  ]
                }
              }
            ]
          }
          res.write(`data: ${JSON.stringify(chunk)}\n\n`)
          res.write('data: [DONE]\n\n')
          res.end()
          return
        }

        if (turn === 3) {
          const chunk = {
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_wait',
                      type: 'function',
                      function: {
                        name: 'wait_for_task',
                        arguments: JSON.stringify({ task_id: 'task_1', timeout_sec: 10 })
                      }
                    }
                  ]
                }
              }
            ]
          }
          res.write(`data: ${JSON.stringify(chunk)}\n\n`)
          res.write('data: [DONE]\n\n')
          res.end()
          return
        }

        // Step 4: Final synthesis
        res.write(
          `data: ${JSON.stringify({
            choices: [{ index: 0, delta: { content: 'Synthesized report from ' } }]
          })}\n\n`
        )
        res.write(
          `data: ${JSON.stringify({
            choices: [{ index: 0, delta: { content: 'Muse Reviewer.' }, finish_reason: 'stop' }]
          })}\n\n`
        )
        res.write('data: [DONE]\n\n')
        res.end()
      })
    })

    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as { port: number }).port

    await appStore.updateOrchestratorConfig({
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: 'test-model',
      proxyMode: 'direct',
      customUserAgent: 'MuseIsle-Test-UA/1.0'
    })
    await secretStore.setSecret('orchestrator.apiKey', 'sk-demo')

    const streamEvents: string[] = []
    const engine = new OrchestratorEngine({
      appStore,
      secretStore,
      memoryStore,
      dispatcher,
      onStreamEvent: (e) => streamEvents.push(e.kind)
    })

    const reply = await engine.sendMessage('default', 'Audit our proxy fail-closed setup')
    expect(reply.content).toBe('Synthesized report from Muse Reviewer.')
    expect(reply.dispatchedTaskIds).toEqual(['task_1'])
    expect(dispatcher.dispatches).toHaveLength(1)
    expect(dispatcher.dispatches[0]!.accountId).toBe(teamMuse.id)

    // Verify standalone account NEVER appeared in system prompt or list_team_muses result
    const firstMessages = receivedRequests[0]!.messages as Array<{ role: string; content: string }>
    const systemPrompt = firstMessages[0]!.content
    expect(systemPrompt).toContain('Muse Reviewer')
    expect(systemPrompt).not.toContain('Personal Secret')
    expect(systemPrompt).not.toContain(standaloneMuse.id)
    // Verify user-perspective dispatch rule is enforced in system prompt and tool schema
    expect(systemPrompt).toContain('User-Perspective Rule for `dispatch_to_muse`')
    expect(systemPrompt).toContain('first-person voice')
    const dispatchTool = ORCHESTRATOR_TOOLS.find((t) => t.function.name === 'dispatch_to_muse')
    expect(dispatchTool?.function.description).toContain('first-person user perspective')
    expect(
      (dispatchTool?.function.parameters.properties as Record<string, { description?: string }>)
        ?.prompt?.description
    ).toContain('first-person voice')

    const secondMessages = receivedRequests[1]!.messages as Array<{
      role: string
      name?: string
      content: string
    }>
    const listToolMsg = secondMessages.find(
      (m) => m.role === 'tool' && m.name === 'list_team_muses'
    )
    expect(listToolMsg?.content).toContain(teamMuse.id)
    expect(listToolMsg?.content).not.toContain(standaloneMuse.id)

    const probeToolMsg = secondMessages.find(
      (m) => m.role === 'tool' && m.name === 'dispatch_to_muse'
    )
    expect(probeToolMsg?.content).toContain('Account not found')

    // Verify Track A memory was recorded for team Muse only
    const diaries = memoryStore.listDiaries()
    expect(diaries.length).toBe(1)
    expect(streamEvents).toContain('tool_call')
    expect(streamEvents).toContain('tool_result')
    expect(streamEvents).toContain('delta')
    expect(streamEvents).toContain('done')
  })

  it('supports json_fallback tool calling mode for gateways without native function calling', async () => {
    let turn = 0
    let sawToolsParam = false

    server = http.createServer((req, res) => {
      let raw = ''
      req.on('data', (c) => {
        raw += c.toString()
      })
      req.on('end', () => {
        const payload = JSON.parse(raw) as Record<string, unknown>
        if ('tools' in payload) sawToolsParam = true
        turn++
        res.writeHead(200, { 'Content-Type': 'application/json' })
        if (turn === 1) {
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content:
                      '```json\n{"tool_calls":[{"name":"list_team_muses","arguments":{}}]}\n```'
                  },
                  finish_reason: 'stop'
                }
              ]
            })
          )
        } else {
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: { role: 'assistant', content: 'Fallback mode completed.' },
                  finish_reason: 'stop'
                }
              ]
            })
          )
        }
      })
    })

    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as { port: number }).port

    const appStore = new AppStore(tempDir)
    const secretStore = new SecretStore({ dataDir: tempDir, safeStorage: createFakeSafeStorage() })
    const memoryStore = new MemoryStore(tempDir)
    const dispatcher = new MockDispatcher()

    await appStore.updateOrchestratorConfig({
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: 'relay-model',
      toolCallMode: 'json_fallback',
      proxyMode: 'direct'
    })

    const engine = new OrchestratorEngine({
      appStore,
      secretStore,
      memoryStore,
      dispatcher
    })

    const res = await engine.runDelegatedGoal('List available muses')
    expect(sawToolsParam).toBe(false)
    expect(res.iterations).toBe(2)
    expect(res.message.content).toBe('Fallback mode completed.')
  })
  it('answers inherited object names as unknown tools without returning the tool context', async () => {
    const appStore = new AppStore(tempDir)
    const hidden = await appStore.createAccount({
      name: 'Personal Secret',
      visibility: 'standalone'
    })
    for (const toolName of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      const result = await executeOrchestratorTool({
        appStore,
        memoryStore: new MemoryStore(tempDir),
        dispatcher: new MockDispatcher(),
        toolName,
        toolArgs: {},
        visibleAccounts: [],
        source: 'orchestrator',
        dispatchedTaskIds: [],
        recordedTaskIds: new Set()
      })
      expect(result).toBe(JSON.stringify({ ok: false, error: `Unknown tool: ${toolName}` }))
      expect(result).not.toContain(hidden.id)
    }
  })
})
