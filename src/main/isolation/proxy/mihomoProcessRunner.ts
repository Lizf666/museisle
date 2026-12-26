/**
 * Low-level Mihomo child process spawning, loopback port allocation, readiness probing,
 * and graceful termination helpers.
 *
 * Responsibility: allocate loopback ports, launch mihomo with ephemeral 0o600 YAML configs, wait until ready, and clean up
 * Features: built-in proxy core lifecycle
 * Depends on: node:child_process, node:crypto, node:fs, node:net, node:path, coreDialErrors
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { rmSync, writeFileSync } from 'node:fs'
import * as net from 'node:net'
import { join } from 'node:path'
import { trackCoreDialErrors } from './coreDialErrors'

const LISTENER_READY_TIMEOUT_MS = 6_000
const LISTENER_POLL_INTERVAL_MS = 60
const POST_BIND_SETTLE_MS = 100
const PORT_PROBE_TIMEOUT_MS = 200
const KILL_GRACE_TIMEOUT_MS = 2_000
const STDERR_TAIL_LIMIT = 4_096

export function safeUnlink(filePath: string): void {
  try {
    rmSync(filePath, { force: true })
  } catch {
    // Ignore transient Windows EBUSY/EPERM locks (e.g. Defender scanning temp config).
  }
}

export async function allocateFreeLoopbackPorts(count: number): Promise<number[]> {
  const servers: net.Server[] = []
  const ports: number[] = []
  try {
    for (let i = 0; i < count; i += 1) {
      const server = net.createServer()
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => resolve())
      })
      const addr = server.address()
      if (!addr || typeof addr === 'string') {
        throw new Error('Failed to allocate loopback port for proxy core listener')
      }
      servers.push(server)
      ports.push(addr.port)
    }
    return ports
  } finally {
    await Promise.allSettled(
      servers.map(
        (srv) =>
          new Promise<void>((resolve) => {
            srv.close(() => resolve())
          })
      )
    )
  }
}

function probeTcpPortOpen(port: number, timeoutMs = PORT_PROBE_TIMEOUT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port })
    let settled = false
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      sock.destroy()
      resolve(ok)
    }
    sock.setTimeout(timeoutMs)
    sock.once('connect', () => finish(true))
    sock.once('timeout', () => finish(false))
    sock.once('error', () => finish(false))
  })
}

export async function terminateChildProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.killed) return
  await new Promise<void>((resolve) => {
    let settled = false
    const done = (): void => {
      if (settled) return
      settled = true
      clearTimeout(killTimer)
      resolve()
    }
    child.once('exit', done)
    child.once('close', done)
    try {
      child.kill('SIGTERM')
    } catch {
      done()
      return
    }
    const killTimer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // Ignore kill failures on already-exited processes.
      }
      done()
    }, KILL_GRACE_TIMEOUT_MS)
    killTimer.unref()
  })
}

async function probePendingPorts(ports: readonly number[], readyPorts: Set<number>): Promise<void> {
  const pendingPorts = ports.filter((p) => !readyPorts.has(p))
  if (pendingPorts.length === 0) return
  const results = await Promise.all(
    pendingPorts.map(async (p) => ({ port: p, open: await probeTcpPortOpen(p) }))
  )
  for (const res of results) {
    if (res.open) readyPorts.add(res.port)
  }
}

export async function spawnMihomoProcessAndWait(params: {
  binaryPath: string
  homeDir: string
  runtimeDir: string
  configYaml: string
  ports: readonly number[]
  label: string
}): Promise<{ child: ChildProcess; configPath: string; stderrRef: { text: string } }> {
  const { binaryPath, homeDir, runtimeDir, configYaml, ports, label } = params
  const configPath = join(runtimeDir, `${label}-${randomUUID().slice(0, 8)}.yaml`)
  writeFileSync(configPath, configYaml, { mode: 0o600 })

  const stderrRef = { text: '' }
  const child = spawn(binaryPath, ['-d', homeDir, '-f', configPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  })

  const dialErrors = trackCoreDialErrors(ports.map((port) => `http://127.0.0.1:${port}`))
  const appendLog = (chunk: Buffer): void => {
    const text = chunk.toString('utf8')
    // Keep the end of the log: a crash or failure is explained by its last lines.
    stderrRef.text = (stderrRef.text + text).slice(-STDERR_TAIL_LIMIT)
    dialErrors.append(text)
  }
  child.once('exit', dialErrors.dispose)
  child.stdout?.on('data', appendLog)
  child.stderr?.on('data', appendLog)

  let exitedEarly: string | null = null
  const onEarlyExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    exitedEarly = `mihomo 提前退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'}): ${stderrRef.text.trim().slice(-400)}`
  }
  child.once('exit', onEarlyExit)
  child.once('error', (err) => {
    exitedEarly = `无法启动 mihomo 核心: ${err.message}`
  })

  try {
    const deadline = Date.now() + LISTENER_READY_TIMEOUT_MS
    const readyPorts = new Set<number>()
    while (Date.now() < deadline) {
      if (exitedEarly) throw new Error(exitedEarly)
      await probePendingPorts(ports, readyPorts)
      if (readyPorts.size === ports.length) {
        // mihomo binds its listener sockets slightly before finishing provider/outbound registration;
        // wait briefly so the first request never hits a transient 502/ECONNRESET startup window.
        await new Promise((r) => setTimeout(r, POST_BIND_SETTLE_MS))
        if (exitedEarly) throw new Error(exitedEarly)
        child.off('exit', onEarlyExit)
        // mihomo reads and closes `-f configPath` completely before binding listeners;
        // unlink immediately so decrypted proxy secrets do not linger on disk.
        safeUnlink(configPath)
        return { child, configPath, stderrRef }
      }
      await new Promise((r) => setTimeout(r, LISTENER_POLL_INTERVAL_MS))
    }
    throw new Error(
      `mihomo 核心监听端口启动超时（>${Math.round(LISTENER_READY_TIMEOUT_MS / 1000)}s）${
        stderrRef.text.trim() ? `: ${stderrRef.text.trim().slice(-300)}` : ''
      }`
    )
  } catch (err) {
    child.off('exit', onEarlyExit)
    await terminateChildProcess(child)
    safeUnlink(configPath)
    throw err
  }
}

export async function runTempMihomoBatch<R>(params: {
  items: ReadonlyArray<{ key: string; node: Record<string, unknown> }>
  maxPerProcess: number
  spawnAndBuild: (
    chunk: ReadonlyArray<{ key: string; node: Record<string, unknown> }>,
    ports: number[],
    label: string
  ) => Promise<{ child: ChildProcess; configPath: string }>
  onChildSpawned: (child: ChildProcess) => void
  onChildCleaned: (child: ChildProcess) => void
  evictDispatcher: (url: string) => Promise<void>
  fn: (localUrlByKey: Map<string, string>, startupErrorByKey: Map<string, string>) => Promise<R>
}): Promise<R> {
  const {
    items,
    maxPerProcess,
    spawnAndBuild,
    onChildSpawned,
    onChildCleaned,
    evictDispatcher,
    fn
  } = params
  const spawned: Array<{ child: ChildProcess; configPath: string }> = []
  const localUrlByKey = new Map<string, string>()
  const startupErrorByKey = new Map<string, string>()

  const spawnChunk = async (
    chunk: ReadonlyArray<{ key: string; node: Record<string, unknown> }>,
    label: string
  ): Promise<void> => {
    if (chunk.length === 0) return
    const ports = await allocateFreeLoopbackPorts(chunk.length)
    try {
      const { child, configPath } = await spawnAndBuild(chunk, ports, label)
      spawned.push({ child, configPath })
      onChildSpawned(child)
      for (let i = 0; i < chunk.length; i += 1) {
        localUrlByKey.set(chunk[i]!.key, `http://127.0.0.1:${ports[i]!}`)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      // Binary itself could not be spawned (e.g. ENOENT / EACCES): do not waste time bisecting.
      if (msg.startsWith('无法启动 mihomo 核心')) throw err
      if (chunk.length === 1) {
        startupErrorByKey.set(chunk[0]!.key, msg)
        return
      }
      const mid = Math.ceil(chunk.length / 2)
      await spawnChunk(chunk.slice(0, mid), `${label}a`)
      await spawnChunk(chunk.slice(mid), `${label}b`)
    }
  }

  try {
    for (let offset = 0; offset < items.length; offset += maxPerProcess) {
      await spawnChunk(items.slice(offset, offset + maxPerProcess), `batch-${offset}`)
    }
    return await fn(localUrlByKey, startupErrorByKey)
  } finally {
    await Promise.allSettled([
      ...Array.from(localUrlByKey.values()).map((url) => evictDispatcher(url)),
      ...spawned.map(async ({ child, configPath }) => {
        onChildCleaned(child)
        await terminateChildProcess(child)
        safeUnlink(configPath)
      })
    ])
  }
}
