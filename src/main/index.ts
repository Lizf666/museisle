/**
 * MuseIsle Electron Main Process Entrypoint.
 *
 * Boot sequence:
 * 1. Apply anti-leak Chromium command-line switches BEFORE `app.whenReady()`:
 *    - `disable-quic` (prevents HTTP/3 UDP bypasses around local proxy bridges)
 *    - `host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost , EXCLUDE 127.0.0.1 , EXCLUDE ::1` (blocks local DNS leaks while allowing loopback dev/bridge hosts)
 * 2. Initialize persisted stores (`SecretStore`, `AppStore`, `MemoryStore`), isolated runtime
 *    (`LocalProxyBridge`, `ElectronIsolatedRuntime`), team bridge (`MuseBridge`),
 *    staggered scheduler (`StaggeredTaskScheduler`), `OrchestratorEngine`, `DiarySummarizer`,
 *    `RoomEngine`, and loopback `MuseIsleMcpServer`.
 * 3. Wire push events (`IPC_CHANNELS.events.*`) and register all IPC handlers.
 * 4. Launch main `BrowserWindow`, attach isolated runtime, auto-start MCP if enabled,
 *    optionally summarize yesterday's diary in the background, and cleanly dispose on quit.
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { app, BrowserWindow, nativeTheme, protocol, safeStorage, session, shell } from 'electron'
import { IPC_CHANNELS } from '@shared/ipc'
import type { MuseAccount, RuntimeStatusSnapshot, TaskRecord, ThemeMode } from '@shared/types'
import { registerIpcHandlers } from './ipc/registerIpcHandlers'
import {
  AccountAvatarService,
  AVATAR_PROTOCOL_SCHEME,
  createAvatarProtocolHandler
} from './isolation/views/accountAvatarService'
import { LocalProxyBridge } from './isolation/proxy/localProxyBridge'
import { installSessionPermissionGuard, isSafeExternalHttpUrl } from './isolation/views/oauthGuard'
import { MihomoCore } from './isolation/proxy/mihomoCore'
import { closeProxyDispatchers } from './isolation/proxy/proxyTransport'
import type { BrowserWindowLike } from './isolation/views/runtimeProvider'
import { SubscriptionService } from './isolation/subscription/subscriptionService'
import { resolveConfiguredRelayProxy } from './isolation/proxy/systemProxy'
import { ElectronIsolatedRuntime } from './isolation/views/accountRuntime'
import { MuseIsleMcpServer } from './mcp/mcpServer'
import { DiarySummarizer } from './memory/diarySummarizer'
import { MemoryStore } from './memory/memoryStore'
import { MuseBridge } from './muse/museBridge'
import { StaggeredTaskScheduler } from './muse/staggeredScheduler'
import { OrchestratorEngine } from './orchestrator/orchestratorEngine'
import { RoomEngine } from './rooms/roomEngine'
import { LocalKeyCipher } from './security/localKeyCipher'
import { AppStore } from './store/appStore'
import { SecretStore } from './store/secretStore'

// -----------------------------------------------------------------------------
// Anti-Chain-Ban Chromium Switches (MUST run before app.whenReady())
// -----------------------------------------------------------------------------

app.commandLine.appendSwitch('disable-quic')
if (app.isPackaged || process.env.MUSEISLE_SKIP_HOST_RESOLVER_RULES !== '1') {
  app.commandLine.appendSwitch(
    'host-resolver-rules',
    'MAP * ~NOTFOUND , EXCLUDE localhost , EXCLUDE 127.0.0.1 , EXCLUDE ::1'
  )
}

// Register privileged custom protocol for locally cached Muse avatars BEFORE app.whenReady().
protocol.registerSchemesAsPrivileged([
  {
    scheme: AVATAR_PROTOCOL_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true
    }
  }
])

// -----------------------------------------------------------------------------
// Application Lifecycle State
// -----------------------------------------------------------------------------

let mainWindow: BrowserWindow | null = null
let disposeServices: (() => Promise<void>) | null = null
let isShuttingDown = false

function sendToRenderer(channel: string, payload: unknown): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  const wc = mainWindow.webContents
  if (!wc || wc.isDestroyed()) return
  wc.send(channel, payload)
}

function resolveAppIconPath(): string | undefined {
  const appPath = app.getAppPath()
  const candidates =
    process.platform === 'win32'
      ? [
          join(process.resourcesPath, 'resources/icon.ico'),
          join(appPath, 'build/icon.ico'),
          join(__dirname, '../../build/icon.ico'),
          join(process.resourcesPath, 'resources/icon.png'),
          join(appPath, 'resources/icon.png'),
          join(__dirname, '../../resources/icon.png'),
          join(__dirname, '../../build/icon.png')
        ]
      : [
          join(process.resourcesPath, 'resources/icon.png'),
          join(appPath, 'resources/icon.png'),
          join(__dirname, '../../resources/icon.png'),
          join(appPath, 'build/icon.png'),
          join(__dirname, '../../build/icon.png')
        ]

  return candidates.find((candidate) => existsSync(candidate))
}

function getWindowBackgroundColor(theme: ThemeMode): string {
  if (theme === 'dark') return '#1e1e20'
  return '#ffffff'
}

function syncNativeWindowTheme(theme: ThemeMode): void {
  nativeTheme.themeSource = theme
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setBackgroundColor(getWindowBackgroundColor(theme))
  }
}

function createMainWindow(theme: ThemeMode): BrowserWindow {
  const iconPath = resolveAppIconPath()
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1080,
    minHeight: 700,
    backgroundColor: getWindowBackgroundColor(theme),
    title: 'MuseIsle',
    ...(iconPath ? { icon: iconPath } : {}),
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/appPreload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  win.once('ready-to-show', () => {
    if (!win.isDestroyed()) {
      win.show()
    }
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalHttpUrl(url)) {
      void shell.openExternal(url)
    }
    return { action: 'deny' }
  })

  const devServerUrl = app.isPackaged ? undefined : process.env.ELECTRON_RENDERER_URL
  if (devServerUrl) {
    void win.loadURL(devServerUrl)
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'))
  }

  return win
}

function installTrackADedupWrapper(memoryStore: MemoryStore): void {
  const recordedTaskIds = new Set<string>()
  const originalRecordDispatchedTask = memoryStore.recordDispatchedTask.bind(memoryStore)
  memoryStore.recordDispatchedTask = (task: TaskRecord, account: MuseAccount): boolean => {
    if (recordedTaskIds.has(task.id)) return false
    const wrote = originalRecordDispatchedTask(task, account)
    if (wrote) {
      recordedTaskIds.add(task.id)
      if (recordedTaskIds.size > 2000) {
        const oldest = recordedTaskIds.values().next().value
        if (oldest !== undefined) recordedTaskIds.delete(oldest)
      }
    }
    return wrote
  }
}

function createCoreServices(userDataDir: string, appStore: AppStore, secretStore: SecretStore) {
  const bridgeManager = new LocalProxyBridge()
  const coreManager = new MihomoCore({
    userDataDir,
    resourceDirs: [
      join(process.resourcesPath, 'resources'),
      join(app.getAppPath(), 'resources'),
      join(__dirname, '../../resources')
    ],
    getCustomBinaryPath: () => appStore.getSettings().isolation.proxyCoreBinaryPath,
    getRelayProxyUrl: () => {
      try {
        return resolveConfiguredRelayProxy(appStore.getSettings().isolation)
      } catch {
        return undefined
      }
    }
  })
  const subscriptionService = new SubscriptionService({ appStore, secretStore, coreManager })
  return { bridgeManager, coreManager, subscriptionService }
}

function createCollaborationStack(params: {
  appStore: AppStore
  secretStore: SecretStore
  memoryStore: MemoryStore
  runtime: ElectronIsolatedRuntime
  emitRuntimeUpdated: () => void
}) {
  const { appStore, secretStore, memoryStore, runtime, emitRuntimeUpdated } = params
  const museBridge = new MuseBridge({
    store: appStore,
    runtime,
    onActivity: (event) => {
      if (event.kind !== 'manual_activity') return
      const account = appStore.getAccount(event.accountId)
      if (!account) return
      memoryStore.recordManualActivity(event, account, appStore.getMemorySettings())
    },
    onIsolationAlert: (alert) => sendToRenderer(IPC_CHANNELS.events.isolationAlert, alert)
  })
  museBridge.start()

  const scheduler = new StaggeredTaskScheduler({
    store: appStore,
    bridge: museBridge,
    runtime,
    onTaskUpdated: (task) => sendToRenderer(IPC_CHANNELS.events.taskUpdated, task),
    onTaskCompleted: (task, account) => {
      memoryStore.recordDispatchedTask(task, account)
      sendToRenderer(IPC_CHANNELS.events.taskUpdated, task)
    }
  })

  const orchestratorEngine = new OrchestratorEngine({
    appStore,
    secretStore,
    memoryStore,
    dispatcher: scheduler,
    onStreamEvent: (event) => sendToRenderer(IPC_CHANNELS.events.orchestratorStream, event)
  })

  const diarySummarizer = new DiarySummarizer(memoryStore, () => orchestratorEngine.createClient())
  const roomEngine = new RoomEngine({
    appStore,
    orchestratorEngine,
    dispatcher: scheduler,
    memoryStore,
    onRoomMessage: (message) => sendToRenderer(IPC_CHANNELS.events.roomMessage, message)
  })

  const mcpServer = new MuseIsleMcpServer({
    appStore,
    secretStore,
    memoryStore,
    orchestratorEngine,
    dispatcher: scheduler,
    onStatusChanged: (status) => {
      sendToRenderer(IPC_CHANNELS.events.mcpStatusChanged, status)
      emitRuntimeUpdated()
    },
    onApprovalRequested: (request) => {
      sendToRenderer(IPC_CHANNELS.events.mcpApprovalRequested, request)
      emitRuntimeUpdated()
    }
  })

  return { museBridge, scheduler, orchestratorEngine, diarySummarizer, roomEngine, mcpServer }
}

async function bootstrap(): Promise<void> {
  // Replace Electron's allow-all default on defaultSession as defense-in-depth.
  installSessionPermissionGuard(
    session.defaultSession as unknown as Parameters<typeof installSessionPermissionGuard>[0]
  )

  const userDataDir = app.getPath('userData')
  const secretStore = new SecretStore({
    dataDir: userDataDir,
    safeStorage,
    localKey: process.platform === 'darwin' ? new LocalKeyCipher(userDataDir) : undefined
  })
  const appStore = new AppStore(userDataDir)
  await appStore.migrateStaleChromeVersions().catch(() => 0)
  const initialSettings = appStore.getSettings()
  syncNativeWindowTheme(initialSettings.theme)

  const memoryStore = new MemoryStore(userDataDir)
  installTrackADedupWrapper(memoryStore)

  const { bridgeManager, coreManager, subscriptionService } = createCoreServices(
    userDataDir,
    appStore,
    secretStore
  )

  // Forward-declared references so early runtime callbacks can safely enrich snapshots.
  let museBridgeRef: MuseBridge | null = null
  let mcpServerRef: MuseIsleMcpServer | null = null

  const getEnrichedRuntimeStatus = (): RuntimeStatusSnapshot => {
    const base = runtime.getRuntimeStatus()
    if (!mcpServerRef) return base
    const mcpStatus = mcpServerRef.getStatus()
    return {
      ...base,
      mcpRunning: mcpStatus.running,
      mcpPort: mcpStatus.port,
      mcpPendingApprovals: mcpStatus.pendingApprovals
    }
  }
  const emitRuntimeUpdated = (): void => {
    sendToRenderer(IPC_CHANNELS.events.runtimeUpdated, getEnrichedRuntimeStatus())
  }
  const emitAccountUpdated = (account: MuseAccount): void => {
    sendToRenderer(IPC_CHANNELS.events.accountUpdated, account)
  }

  const avatarService = new AccountAvatarService({
    userDataDir,
    store: appStore,
    onAccountUpdated: emitAccountUpdated
  })
  protocol.handle(AVATAR_PROTOCOL_SCHEME, createAvatarProtocolHandler(avatarService.avatarsDir))

  const runtime = new ElectronIsolatedRuntime({
    store: appStore,
    secretStore,
    coreManager,
    teamPreloadPath: join(__dirname, '../preload/museTeamPreload.js'),
    bridgeManager,
    onRuntimeUpdated: emitRuntimeUpdated,
    onAccountUpdated: emitAccountUpdated,
    onIsolationAlert: (alert) => sendToRenderer(IPC_CHANNELS.events.isolationAlert, alert),
    onTeamViewLoaded: (accountId, webContents) => {
      if (museBridgeRef) {
        void museBridgeRef.attachTeamWebContents(accountId, webContents).catch((err) => {
          console.error('[MuseIsle] Failed to attach MuseBridge to team view:', err)
        })
      }
    },
    onViewLoaded: (accountId, webContents) =>
      avatarService.handleViewActive(accountId, webContents),
    onViewNavigated: (accountId, webContents) =>
      avatarService.handleViewActive(accountId, webContents),
    onViewDestroyed: (accountId, webContentsId) => {
      avatarService.handleViewDestroyed(accountId)
      if (webContentsId !== undefined && museBridgeRef) {
        museBridgeRef.detachWebContents(webContentsId)
      }
    }
  })
  runtime.startNetworkMonitor()

  const collab = createCollaborationStack({
    appStore,
    secretStore,
    memoryStore,
    runtime,
    emitRuntimeUpdated
  })
  museBridgeRef = collab.museBridge
  mcpServerRef = collab.mcpServer

  const unregisterIpc = registerIpcHandlers({
    appStore,
    secretStore,
    runtime,
    coreManager,
    subscriptionService,
    avatarService,
    memoryStore,
    ...collab,
    getRuntimeStatus: getEnrichedRuntimeStatus,
    emitRuntimeUpdated,
    emitAccountUpdated,
    emitMcpStatusChanged: (status) => sendToRenderer(IPC_CHANNELS.events.mcpStatusChanged, status),
    onThemeChanged: (theme) => syncNativeWindowTheme(theme)
  })

  const openWindow = (): BrowserWindow => {
    const win = createMainWindow(appStore.getSettings().theme)
    mainWindow = win
    runtime.attachWindow(win as unknown as BrowserWindowLike)
    win.on('closed', () => {
      if (mainWindow === win) {
        mainWindow = null
        runtime.attachWindow(null)
      }
    })
    return win
  }
  openWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) openWindow()
  })

  if (initialSettings.mcp.enabled) {
    void collab.mcpServer.start(initialSettings.mcp.port).catch((err) => {
      console.error('[MuseIsle] Failed to auto-start local MCP server:', err)
    })
  }
  if (
    initialSettings.memory.autoDailySummary &&
    secretStore.hasSecret(initialSettings.orchestrator.apiKeyRef)
  ) {
    void collab.diarySummarizer.maybeAutoSummarizeYesterday(initialSettings.memory).catch((err) => {
      console.warn('[MuseIsle] Background daily diary summary skipped:', err)
    })
  }

  disposeServices = async () => {
    unregisterIpc()
    avatarService.dispose()
    await collab.mcpServer.stop().catch(() => undefined)
    await collab.scheduler.dispose().catch(() => undefined)
    collab.museBridge.dispose()
    await runtime.dispose().catch(() => undefined)
    await coreManager.closeAll().catch(() => undefined)
    await bridgeManager.closeAll().catch(() => undefined)
    await closeProxyDispatchers().catch(() => undefined)
  }
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

app.on('before-quit', (event) => {
  if (isShuttingDown || !disposeServices) return
  event.preventDefault()
  isShuttingDown = true
  const cleanup = disposeServices
  disposeServices = null
  void cleanup().finally(() => {
    app.quit()
  })
})

const hasSingleInstanceLock = app.requestSingleInstanceLock()
if (!hasSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })

  void app
    .whenReady()
    .then(bootstrap)
    .catch((err) => {
      console.error('[MuseIsle] Fatal startup error:', err)
      app.quit()
    })
}
