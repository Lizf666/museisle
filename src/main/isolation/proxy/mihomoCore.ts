/**
 * Built-in Mihomo (Clash Meta) proxy core controller for MuseIsle.
 *
 * Enables native userspace support for Clash YAML / URI / OpenVPN subscriptions including
 * VLESS+REALITY, Hysteria2, AnyTLS, OpenVPN, Shadowsocks, VMess, Trojan, WireGuard, Snell, Mieru, SSR.
 *
 * Isolation & security guarantees:
 * - Per-slot isolated subprocesses so adding/probing/stopping one slot never disturbs other active accounts.
 * - Temp configs written into `0o700` runtime directory with `0o600` permissions and immediately unlinked on ready/stop.
 * - Unexpected core process crashes fire `onTunnelError` immediately so caller triggers Fail-Closed blocking.
 * - Batch temporary listener mode (`withTempListeners`) bisects chunks automatically if an invalid node crashes startup.
 *
 * Responsibility: orchestrate per-slot long-lived tunnels and batch temporary listeners via mihomo
 * Features: built-in multi-protocol proxy core, host TUN bypass, batch subscription probing
 * Depends on: node:child_process, node:crypto, node:fs, node:path, mihomoBinaryInstaller, mihomoConfigBuilder, mihomoProcessRunner, networkInterface, proxyTransport
 */

import type { ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { ProxyCoreStatus } from '@shared/types'
import { SUPPORTED_CORE_PROTOCOLS } from '../subscription/subscriptionParser'
import {
  DEFAULT_MIHOMO_VERSION,
  downloadAndInstallMihomoBinary,
  extractBinaryFromZip,
  getMihomoExecutableName,
  MIHOMO_ASSET_SHA256,
  readMihomoBinaryVersion,
  resolveMihomoBinary,
  resolveMihomoReleaseAsset,
  verifyArchiveSha256,
  type MihomoAssetDescriptor
} from './mihomoBinaryInstaller'
import {
  buildMihomoConfigYaml,
  prepareMihomoProxyEntry,
  type MihomoConfigBuildOptions,
  type MihomoListenerEntry
} from './mihomoConfigBuilder'
import {
  allocateFreeLoopbackPorts,
  runTempMihomoBatch,
  safeUnlink,
  spawnMihomoProcessAndWait,
  terminateChildProcess
} from './mihomoProcessRunner'
import { detectPhysicalNetworkInterface } from './networkInterface'
import { evictProxyDispatcher } from './proxyTransport'

export {
  buildMihomoConfigYaml,
  DEFAULT_MIHOMO_VERSION,
  extractBinaryFromZip,
  getMihomoExecutableName,
  MIHOMO_ASSET_SHA256,
  prepareMihomoProxyEntry,
  resolveMihomoReleaseAsset,
  verifyArchiveSha256,
  type MihomoAssetDescriptor,
  type MihomoConfigBuildOptions,
  type MihomoListenerEntry
}

const MAX_BATCH_LISTENERS_PER_PROCESS = 40

export interface MihomoCoreOptions {
  /** Base userData directory (`bin/` and `core-runtime/` created underneath). */
  userDataDir: string
  /** Additional bundled resource directories to probe for pre-packaged `mihomo` binary. */
  resourceDirs?: string[]
  /** Dynamic getter for optional user-configured custom binary path. */
  getCustomBinaryPath?: () => string | undefined
  /** Dynamic getter for optional Mainland relay proxy URL (used when downloading binary). */
  getRelayProxyUrl?: () => string | undefined
}

export interface SlotTunnelStartOptions extends MihomoConfigBuildOptions {
  /** Fired immediately if the core process exits unexpectedly so caller can Fail-Closed. */
  onTunnelError?: (slotId: string, error: Error) => void
}

export interface SlotTunnelHandle {
  slotId: string
  localUrl: string
  port: number
  configHash: string
  stop: () => Promise<void>
}

interface ActiveSlotTunnel {
  slotId: string
  configHash: string
  port: number
  localUrl: string
  configPath: string
  child: ChildProcess
  /** Physical NIC this tunnel's sockets are bound to (undefined when not bypassing host TUN). */
  outboundInterface?: string
  stopping: boolean
  onTunnelErrorListeners: Set<(slotId: string, error: Error) => void>
}

function computeTunnelConfigHash(
  coreNode: Record<string, unknown>,
  opts?: SlotTunnelStartOptions
): string {
  const chained = Boolean(opts?.chainThroughRelay)
  return createHash('sha256')
    .update(
      JSON.stringify([
        coreNode,
        chained,
        chained ? (opts?.relayProxyUrl ?? '') : '',
        chained ? '' : (opts?.outboundInterface?.trim() ?? '')
      ])
    )
    .digest('hex')
}

export class MihomoCore {
  private readonly binDir: string
  private readonly runtimeDir: string
  private readonly homeDir: string
  private readonly resourceDirs: string[]
  private readonly getCustomBinaryPath?: () => string | undefined
  private readonly getRelayProxyUrl?: () => string | undefined

  private readonly slotTunnels = new Map<string, ActiveSlotTunnel>()
  private readonly pendingStarts = new Map<string, Promise<SlotTunnelHandle>>()
  private readonly slotGenerations = new Map<string, number>()
  private readonly tempChildren = new Set<ChildProcess>()
  private cachedVersion: { binaryPath: string; stamp: string; version: string } | undefined
  private inflightDownload: Promise<ProxyCoreStatus> | undefined

  constructor(opts: MihomoCoreOptions) {
    this.binDir = join(opts.userDataDir, 'bin')
    this.runtimeDir = join(opts.userDataDir, 'core-runtime')
    this.homeDir = join(opts.userDataDir, 'core-home')
    this.resourceDirs = opts.resourceDirs ?? []
    this.getCustomBinaryPath = opts.getCustomBinaryPath
    this.getRelayProxyUrl = opts.getRelayProxyUrl

    this.cleanupStaleTempConfigs()
  }

  private bumpSlotGeneration(slotId: string): number {
    const next = (this.slotGenerations.get(slotId) ?? 0) + 1
    this.slotGenerations.set(slotId, next)
    return next
  }

  private ensureDirs(): void {
    mkdirSync(this.binDir, { recursive: true, mode: 0o700 })
    mkdirSync(this.runtimeDir, { recursive: true, mode: 0o700 })
    mkdirSync(this.homeDir, { recursive: true, mode: 0o700 })
  }

  private cleanupStaleTempConfigs(): void {
    try {
      if (!existsSync(this.runtimeDir)) return
      for (const file of readdirSync(this.runtimeDir)) {
        if (file.endsWith('.yaml') || file.endsWith('.yml')) {
          safeUnlink(join(this.runtimeDir, file))
        }
      }
    } catch {
      // Best-effort cleanup of stale configs from crashed sessions.
    }
  }

  resolveCoreBinary(): {
    binaryPath: string
    source: NonNullable<ProxyCoreStatus['source']>
  } | null {
    return resolveMihomoBinary({
      binDir: this.binDir,
      resourceDirs: this.resourceDirs,
      customBinaryPath: this.getCustomBinaryPath?.()
    })
  }

  private async readBinaryVersion(binaryPath: string): Promise<string | undefined> {
    const res = await readMihomoBinaryVersion(binaryPath, this.cachedVersion)
    this.cachedVersion = res.nextCache
    return res.version
  }

  async getStatus(): Promise<ProxyCoreStatus> {
    const detectedPhysicalInterface = await detectPhysicalNetworkInterface()
      .then((res) => res?.name)
      .catch(() => undefined)
    const resolved = this.resolveCoreBinary()
    if (!resolved) {
      return {
        available: false,
        engine: 'mihomo',
        detectedPhysicalInterface,
        supportedProtocols: [...SUPPORTED_CORE_PROTOCOLS],
        error: '尚未安装内置代理核心（mihomo），请点击「一键安装内置核心」或指定本地核心路径'
      }
    }
    const version = await this.readBinaryVersion(resolved.binaryPath)
    if (!version) {
      return {
        available: false,
        engine: 'mihomo',
        binaryPath: resolved.binaryPath,
        source: resolved.source,
        detectedPhysicalInterface,
        supportedProtocols: [...SUPPORTED_CORE_PROTOCOLS],
        error: `代理核心无法执行：${resolved.binaryPath}`
      }
    }
    return {
      available: true,
      engine: 'mihomo',
      binaryPath: resolved.binaryPath,
      version,
      source: resolved.source,
      detectedPhysicalInterface,
      supportedProtocols: [...SUPPORTED_CORE_PROTOCOLS]
    }
  }

  /**
   * Ensure a working `mihomo` binary is available, downloading the official release
   * for the current OS/arch into `userData/bin/` if missing (or when `forceDownload` is true).
   */
  async ensureCoreBinary(opts?: { forceDownload?: boolean }): Promise<ProxyCoreStatus> {
    if (!opts?.forceDownload) {
      const current = await this.getStatus()
      if (current.available) return current
    }
    if (this.inflightDownload) return this.inflightDownload

    const run = downloadAndInstallMihomoBinary({
      binDir: this.binDir,
      forceDownload: Boolean(opts?.forceDownload),
      relayProxyUrl: this.getRelayProxyUrl?.()?.trim() || undefined,
      beforeWindowsReplace: () => this.closeAll(),
      readStatus: () => this.getStatus(),
      readDirectVersion: (targetPath) => this.readBinaryVersion(targetPath),
      clearVersionCache: () => {
        this.cachedVersion = undefined
      }
    }).finally(() => {
      this.inflightDownload = undefined
    })
    this.inflightDownload = run
    return run
  }

  private async requireBinaryPath(): Promise<string> {
    const resolved = this.resolveCoreBinary()
    if (resolved) return resolved.binaryPath
    throw new Error(
      '内置代理核心（mihomo）未安装。请在「设置 → 代理池与防连坐」中点击「一键安装内置核心」后重试。'
    )
  }

  private tryReuseActiveTunnel(
    slotId: string,
    configHash: string,
    onTunnelError?: (slotId: string, error: Error) => void
  ): SlotTunnelHandle | null {
    const existing = this.slotTunnels.get(slotId)
    if (!existing || existing.stopping || existing.child.exitCode !== null) return null
    if (existing.configHash !== configHash) return null
    if (onTunnelError) existing.onTunnelErrorListeners.add(onTunnelError)
    return this.toHandle(existing)
  }

  private async awaitMatchingInflightStart(
    slotId: string,
    inflight: Promise<SlotTunnelHandle>,
    configHash: string,
    onTunnelError?: (slotId: string, error: Error) => void
  ): Promise<SlotTunnelHandle | null> {
    try {
      const handle = await inflight
      if (handle.configHash !== configHash) return null
      return this.tryReuseActiveTunnel(slotId, configHash, onTunnelError)
    } catch {
      return null
    }
  }

  /**
   * Ensure a dedicated, long-lived local HTTP proxy tunnel (`http://127.0.0.1:<port>`)
   * backed by `mihomo` is running for `slotId`. Reuses the live tunnel if config is unchanged.
   */
  async ensureSlotTunnel(
    slotId: string,
    coreNode: Record<string, unknown>,
    opts?: SlotTunnelStartOptions
  ): Promise<SlotTunnelHandle> {
    const configHash = computeTunnelConfigHash(coreNode, opts)

    while (true) {
      const reused = this.tryReuseActiveTunnel(slotId, configHash, opts?.onTunnelError)
      if (reused) return reused

      const inflight = this.pendingStarts.get(slotId)
      if (inflight) {
        const joined = await this.awaitMatchingInflightStart(
          slotId,
          inflight,
          configHash,
          opts?.onTunnelError
        )
        if (joined) return joined
        continue
      }

      const startGen = this.bumpSlotGeneration(slotId)
      const run = this.doStartSlotTunnel(slotId, coreNode, configHash, startGen, opts).finally(
        () => {
          if (this.pendingStarts.get(slotId) === run) {
            this.pendingStarts.delete(slotId)
          }
        }
      )
      this.pendingStarts.set(slotId, run)
      return run
    }
  }

  private async teardownTunnelRecord(record: ActiveSlotTunnel): Promise<void> {
    record.stopping = true
    if (this.slotTunnels.get(record.slotId) === record) {
      this.slotTunnels.delete(record.slotId)
    }
    await terminateChildProcess(record.child)
    await evictProxyDispatcher(record.localUrl).catch(() => undefined)
    safeUnlink(record.configPath)
  }

  private spawnMihomoAndWait(
    binaryPath: string,
    configYaml: string,
    ports: readonly number[],
    label: string
  ): Promise<{ child: ChildProcess; configPath: string; stderrRef: { text: string } }> {
    this.ensureDirs()
    return spawnMihomoProcessAndWait({
      binaryPath,
      homeDir: this.homeDir,
      runtimeDir: this.runtimeDir,
      configYaml,
      ports,
      label
    })
  }

  private async doStartSlotTunnel(
    slotId: string,
    coreNode: Record<string, unknown>,
    configHash: string,
    startGen: number,
    opts?: SlotTunnelStartOptions
  ): Promise<SlotTunnelHandle> {
    const previous = this.slotTunnels.get(slotId)
    if (previous) await this.teardownTunnelRecord(previous)

    const binaryPath = await this.requireBinaryPath()
    if (this.slotGenerations.get(slotId) !== startGen) {
      throw new Error(`Proxy core tunnel startup cancelled for slot ${slotId}`)
    }

    const [port] = await allocateFreeLoopbackPorts(1)
    const configYaml = buildMihomoConfigYaml([{ key: slotId, port: port!, node: coreNode }], {
      relayProxyUrl: opts?.relayProxyUrl,
      chainThroughRelay: opts?.chainThroughRelay,
      outboundInterface: opts?.outboundInterface
    })

    const { child, configPath, stderrRef } = await this.spawnMihomoAndWait(
      binaryPath,
      configYaml,
      [port!],
      `slot-${slotId.replace(/[^a-zA-Z0-9_-]/g, '')}`
    )

    // If stopSlotTunnel() or closeAll() ran while mihomo was starting, terminate immediately.
    if (this.slotGenerations.get(slotId) !== startGen) {
      await terminateChildProcess(child)
      safeUnlink(configPath)
      throw new Error(`Proxy core tunnel startup cancelled for slot ${slotId}`)
    }

    const listeners = new Set<(slotId: string, error: Error) => void>()
    if (opts?.onTunnelError) listeners.add(opts.onTunnelError)
    const record: ActiveSlotTunnel = {
      slotId,
      configHash,
      port: port!,
      localUrl: `http://127.0.0.1:${port!}`,
      configPath,
      child,
      outboundInterface: opts?.chainThroughRelay
        ? undefined
        : opts?.outboundInterface?.trim() || undefined,
      stopping: false,
      onTunnelErrorListeners: listeners
    }

    this.attachTunnelExitHandler(record, stderrRef)
    this.slotTunnels.set(slotId, record)
    return this.toHandle(record)
  }

  private attachTunnelExitHandler(record: ActiveSlotTunnel, stderrRef: { text: string }): void {
    record.child.once('exit', (code, signal) => {
      safeUnlink(record.configPath)
      void evictProxyDispatcher(record.localUrl).catch(() => undefined)
      if (this.slotTunnels.get(record.slotId) === record) {
        this.slotTunnels.delete(record.slotId)
      }
      if (record.stopping) return

      const detail = stderrRef.text.trim().slice(-240)
      const crashErr = new Error(
        `内置代理核心隧道异常退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})${
          detail ? `: ${detail}` : ''
        }`
      )
      for (const cb of record.onTunnelErrorListeners) {
        try {
          cb(record.slotId, crashErr)
        } catch {
          // Isolate individual crash callback failures.
        }
      }
    })
  }

  getSlotTunnelUrl(slotId: string): string | undefined {
    return this.getSlotTunnelRoute(slotId)?.localUrl
  }

  /** Current loopback URL and bound NIC of a live slot tunnel, used to spot stale account bridges. */
  getSlotTunnelRoute(slotId: string): { localUrl: string; outboundInterface?: string } | undefined {
    const active = this.slotTunnels.get(slotId)
    if (!active || active.stopping || active.child.exitCode !== null) return undefined
    return { localUrl: active.localUrl, outboundInterface: active.outboundInterface }
  }

  async stopSlotTunnel(slotId: string): Promise<void> {
    this.bumpSlotGeneration(slotId)
    const inflight = this.pendingStarts.get(slotId)
    const active = this.slotTunnels.get(slotId)
    if (active) await this.teardownTunnelRecord(active)
    if (inflight) {
      await inflight.catch(() => undefined)
      const afterInflight = this.slotTunnels.get(slotId)
      if (afterInflight) await this.teardownTunnelRecord(afterInflight)
    }
  }

  /**
   * Run a batch operation against multiple core-managed nodes using temporary shared `mihomo`
   * process(es) (one process per 40 nodes), automatically bisecting any chunk containing an
   * invalid node config so healthy nodes still start and probe cleanly.
   */
  async withTempListeners<R>(
    items: ReadonlyArray<{ key: string; node: Record<string, unknown> }>,
    fn: (localUrlByKey: Map<string, string>, startupErrorByKey: Map<string, string>) => Promise<R>,
    opts?: MihomoConfigBuildOptions
  ): Promise<R> {
    if (items.length === 0) return await fn(new Map(), new Map())

    const binaryPath = await this.requireBinaryPath()
    return runTempMihomoBatch({
      items,
      maxPerProcess: MAX_BATCH_LISTENERS_PER_PROCESS,
      spawnAndBuild: async (chunk, ports, label) => {
        const entries: MihomoListenerEntry[] = chunk.map((item, idx) => ({
          key: item.key,
          port: ports[idx]!,
          node: item.node
        }))
        const configYaml = buildMihomoConfigYaml(entries, opts)
        return this.spawnMihomoAndWait(binaryPath, configYaml, ports, label)
      },
      onChildSpawned: (child) => {
        this.tempChildren.add(child)
        child.once('exit', () => this.tempChildren.delete(child))
      },
      onChildCleaned: (child) => {
        this.tempChildren.delete(child)
      },
      evictDispatcher: (url) => evictProxyDispatcher(url),
      fn
    })
  }

  async closeAll(): Promise<void> {
    const slotIds = new Set<string>([...this.slotTunnels.keys(), ...this.pendingStarts.keys()])
    const tempProcs = Array.from(this.tempChildren)
    this.tempChildren.clear()
    await Promise.allSettled([
      ...Array.from(slotIds).map((id) => this.stopSlotTunnel(id)),
      ...tempProcs.map((child) => terminateChildProcess(child))
    ])
    this.cleanupStaleTempConfigs()
  }

  private toHandle(active: ActiveSlotTunnel): SlotTunnelHandle {
    return {
      slotId: active.slotId,
      localUrl: active.localUrl,
      port: active.port,
      configHash: active.configHash,
      stop: () => this.stopSlotTunnel(active.slotId)
    }
  }
}
