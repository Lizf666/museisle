import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { IPC_CHANNELS } from '@shared/ipc'
import { registerAccountsAndViewsIpc } from '../../src/main/ipc/accountsIpc'
import type { IpcRegistrationContext } from '../../src/main/ipc/ipcContext'
import {
  attachOAuthPopupGuard,
  installSessionHeaderGuard,
  installSessionPermissionGuard,
  type PopupGuardWebContentsLike,
  type SessionHeaderGuardTarget,
  type SessionPermissionGuardOptions
} from '../../src/main/isolation/views/oauthGuard'
import {
  ElectronIsolatedRuntime,
  type ElectronRuntimeDependencies
} from '../../src/main/isolation/views/accountRuntime'
import { AppStore, createDeterministicFingerprint } from '../../src/main/store/appStore'
import { SecretStore } from '../../src/main/store/secretStore'
import type { AccountProvider, MicrophoneAccess, MuseAccount } from '../../src/shared/types'

type SessionLike = ReturnType<ElectronRuntimeDependencies['fromPartition']>
type WebContentsViewLike = ReturnType<ElectronRuntimeDependencies['createView']>

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'museisle-mic-perm-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

interface MockSessionHarness {
  ses: SessionHeaderGuardTarget
  check: (
    wc: unknown,
    permission: string,
    requestingOrigin: string,
    details?: Record<string, unknown>
  ) => boolean
  request: (wc: unknown, permission: string, details?: Record<string, unknown>) => Promise<boolean>
  checkDevice: (details?: unknown) => boolean
  requestDisplayMedia: () => Promise<Record<string, never>>
}

function createMockSessionHarness(): MockSessionHarness {
  let checkHandler:
    | ((wc: unknown, permission: string, requestingOrigin: string, details?: unknown) => boolean)
    | null = null
  let requestHandler:
    | ((
        wc: unknown,
        permission: string,
        callback: (allow: boolean) => void,
        details?: unknown
      ) => void)
    | null = null
  let deviceHandler: ((details: unknown) => boolean) | null = null
  let displayMediaHandler:
    ((request: unknown, callback: (streams: Record<string, never>) => void) => void) | null = null

  const ses: SessionHeaderGuardTarget = {
    webRequest: {
      onBeforeRequest: () => undefined,
      onBeforeSendHeaders: () => undefined
    },
    setUserAgent: () => undefined,
    setPermissionCheckHandler: (h) => {
      checkHandler = h
    },
    setPermissionRequestHandler: (h) => {
      requestHandler = h
    },
    setDevicePermissionHandler: (h) => {
      deviceHandler = h
    },
    setDisplayMediaRequestHandler: (h) => {
      displayMediaHandler = h
    }
  }

  return {
    ses,
    check: (wc, permission, requestingOrigin, details) => {
      if (!checkHandler) return false
      return checkHandler(wc, permission, requestingOrigin, details)
    },
    request: (wc, permission, details) =>
      new Promise<boolean>((resolve) => {
        if (!requestHandler) {
          resolve(false)
          return
        }
        requestHandler(wc, permission, (allow) => resolve(allow), details)
      }),
    checkDevice: (details) => (deviceHandler ? deviceHandler(details) : false),
    requestDisplayMedia: () =>
      new Promise<Record<string, never>>((resolve) => {
        if (!displayMediaHandler) {
          resolve({})
          return
        }
        displayMediaHandler({}, (streams) => resolve(streams))
      })
  }
}

function makeAccount(
  id: string,
  provider: AccountProvider,
  microphoneAccess?: MicrophoneAccess
): MuseAccount {
  return {
    id,
    name: `${provider}-${id}`,
    provider,
    roleNote: '',
    visibility: provider === 'muse' ? 'team' : 'standalone',
    pinned: false,
    proxySlotId: null,
    strictProxyOnly: true,
    fingerprint: createDeterministicFingerprint(`seed-${id}`),
    microphoneAccess,
    health: 'active',
    createdAt: Date.now(),
    updatedAt: Date.now()
  }
}

describe('Per-account microphone permission guard', () => {
  it('denies media and all sensitive permissions by default when installed without account options (defaultSession)', async () => {
    const harness = createMockSessionHarness()
    installSessionPermissionGuard(harness.ses)
    const wc = { id: 'default-wc' }

    expect(
      harness.check(wc, 'media', 'https://hey-momo.com', {
        isMainFrame: true,
        mediaType: 'audio',
        requestingUrl: 'https://hey-momo.com/app'
      })
    ).toBe(false)
    await expect(
      harness.request(wc, 'media', {
        isMainFrame: true,
        mediaTypes: ['audio'],
        requestingUrl: 'https://hey-momo.com/app',
        securityOrigin: 'https://hey-momo.com'
      })
    ).resolves.toBe(false)

    for (const perm of ['geolocation', 'notifications', 'clipboard-read', 'display-capture']) {
      expect(harness.check(wc, perm, 'https://hey-momo.com', { isMainFrame: true })).toBe(false)
      await expect(harness.request(wc, perm, { isMainFrame: true })).resolves.toBe(false)
    }
    expect(harness.check(wc, 'fullscreen', 'https://hey-momo.com', { isMainFrame: true })).toBe(
      true
    )
    expect(harness.checkDevice({})).toBe(false)
    await expect(harness.requestDisplayMedia()).resolves.toEqual({})
  })

  it('prompts on platform own-domain audio-only main-frame request, persists allow, and keeps check consistent', async () => {
    const dir = makeTempDir()
    const store = new AppStore(dir)
    const account = await store.createAccount({ name: 'Momo Voice', provider: 'heymomo' })
    expect(account.microphoneAccess).toBeUndefined()

    const mainWc = { id: 'main-momo-wc' }
    const confirmMock = vi.fn(async () => true)
    const osRequestMock = vi.fn(async () => true)
    const osCheckMock = vi.fn(() => true)

    const harness = createMockSessionHarness()
    const guardOpts: SessionPermissionGuardOptions = {
      accountId: account.id,
      getAccount: () => store.getAccount(account.id),
      setMicrophoneAccess: async (access) => {
        await store.updateAccount(account.id, { microphoneAccess: access })
      },
      isMainAccountWebContents: (wc) => wc === mainWc,
      confirmMicrophoneAccess: confirmMock,
      requestOsMicrophoneAccess: osRequestMock,
      checkOsMicrophoneAccess: osCheckMock
    }
    installSessionHeaderGuard(harness.ses, account.fingerprint, guardOpts)

    // Before prompt: check returns false (not yet granted).
    expect(
      harness.check(mainWc, 'media', 'https://hey-momo.com', {
        isMainFrame: true,
        mediaType: 'audio',
        requestingUrl: 'https://hey-momo.com/app'
      })
    ).toBe(false)

    // First audio-only request triggers native confirmation dialog once and persists 'allowed'.
    const granted1 = await harness.request(mainWc, 'media', {
      isMainFrame: true,
      mediaTypes: ['audio'],
      requestingUrl: 'https://hey-momo.com/app',
      securityOrigin: 'https://hey-momo.com'
    })
    expect(granted1).toBe(true)
    expect(confirmMock).toHaveBeenCalledTimes(1)
    expect(confirmMock).toHaveBeenCalledWith({
      accountId: account.id,
      accountName: 'Momo Voice',
      platformName: 'Hey Momo',
      origin: 'https://hey-momo.com'
    })
    expect(osRequestMock).toHaveBeenCalledTimes(1)
    expect(store.getAccount(account.id)?.microphoneAccess).toBe('allowed')

    // After allow: check returns true for audio on own domain, and subsequent requests do NOT re-prompt.
    expect(
      harness.check(mainWc, 'media', 'https://hey-momo.com', {
        isMainFrame: true,
        mediaType: 'audio',
        requestingUrl: 'https://hey-momo.com/app'
      })
    ).toBe(true)
    const granted2 = await harness.request(mainWc, 'media', {
      isMainFrame: true,
      mediaTypes: ['audio'],
      requestingUrl: 'https://hey-momo.com/app',
      securityOrigin: 'https://hey-momo.com'
    })
    expect(granted2).toBe(true)
    expect(confirmMock).toHaveBeenCalledTimes(1)

    // Camera, geolocation, notifications, clipboard-read, display-capture remain denied even after mic allow.
    expect(
      harness.check(mainWc, 'media', 'https://hey-momo.com', {
        isMainFrame: true,
        mediaType: 'video',
        requestingUrl: 'https://hey-momo.com/app'
      })
    ).toBe(false)
    await expect(
      harness.request(mainWc, 'media', {
        isMainFrame: true,
        mediaTypes: ['video'],
        requestingUrl: 'https://hey-momo.com/app'
      })
    ).resolves.toBe(false)
    for (const denied of ['geolocation', 'notifications', 'clipboard-read', 'display-capture']) {
      expect(harness.check(mainWc, denied, 'https://hey-momo.com', { isMainFrame: true })).toBe(
        false
      )
      await expect(harness.request(mainWc, denied, { isMainFrame: true })).resolves.toBe(false)
    }

    // Revoking immediately makes check and request deny without prompting again.
    await store.updateAccount(account.id, { microphoneAccess: 'blocked' })
    expect(
      harness.check(mainWc, 'media', 'https://hey-momo.com', {
        isMainFrame: true,
        mediaType: 'audio',
        requestingUrl: 'https://hey-momo.com/app'
      })
    ).toBe(false)
    const deniedAfterRevoke = await harness.request(mainWc, 'media', {
      isMainFrame: true,
      mediaTypes: ['audio'],
      requestingUrl: 'https://hey-momo.com/app',
      securityOrigin: 'https://hey-momo.com'
    })
    expect(deniedAfterRevoke).toBe(false)
    expect(confirmMock).toHaveBeenCalledTimes(1)

    // Clearing choice (`null`) restores ask-next-time behavior.
    await store.updateAccount(account.id, { microphoneAccess: null })
    expect(store.getAccount(account.id)?.microphoneAccess).toBeUndefined()
    confirmMock.mockResolvedValueOnce(false)
    const deniedOnReask = await harness.request(mainWc, 'media', {
      isMainFrame: true,
      mediaTypes: ['audio'],
      requestingUrl: 'https://hey-momo.com/app',
      securityOrigin: 'https://hey-momo.com'
    })
    expect(deniedOnReask).toBe(false)
    expect(confirmMock).toHaveBeenCalledTimes(2)
    expect(store.getAccount(account.id)?.microphoneAccess).toBe('blocked')
  })

  it('denies third-party domains, OAuth domains, subframes, video requests, and login popups without prompting', async () => {
    const harkAccount = makeAccount('hark-1', 'hark')
    const mainWc = { id: 'hark-main' }
    const popupWc = { id: 'hark-popup' }
    const confirmMock = vi.fn(async () => true)

    const harness = createMockSessionHarness()
    installSessionPermissionGuard(harness.ses, {
      accountId: harkAccount.id,
      getAccount: () => harkAccount,
      isMainAccountWebContents: (wc) => wc === mainWc,
      confirmMicrophoneAccess: confirmMock,
      requestOsMicrophoneAccess: async () => true,
      checkOsMicrophoneAccess: () => true
    })

    // Third-party, OAuth, spoofed suffix, and non-HTTPS URLs must be denied silently.
    const rejectedUrls = [
      'https://evil.example.com/',
      'https://accounts.google.com/signin',
      'https://e2b.dev/sandbox',
      'https://hark.com.evil.com/',
      'https://muse.ai/',
      'https://hey-momo.com/app',
      'http://app.hark.com/'
    ]
    for (const url of rejectedUrls) {
      await expect(
        harness.request(mainWc, 'media', {
          isMainFrame: true,
          mediaTypes: ['audio'],
          requestingUrl: url,
          securityOrigin: url
        })
      ).resolves.toBe(false)
    }

    // Subframe on own domain must be denied silently.
    await expect(
      harness.request(mainWc, 'media', {
        isMainFrame: false,
        mediaTypes: ['audio'],
        requestingUrl: 'https://app.hark.com/embed',
        securityOrigin: 'https://app.hark.com'
      })
    ).resolves.toBe(false)

    // Video-only and audio+video requests must be denied silently.
    await expect(
      harness.request(mainWc, 'media', {
        isMainFrame: true,
        mediaTypes: ['video'],
        requestingUrl: 'https://app.hark.com/'
      })
    ).resolves.toBe(false)
    await expect(
      harness.request(mainWc, 'media', {
        isMainFrame: true,
        mediaTypes: ['audio', 'video'],
        requestingUrl: 'https://app.hark.com/'
      })
    ).resolves.toBe(false)

    // Login popup window even on own domain must be denied silently.
    await expect(
      harness.request(popupWc, 'media', {
        isMainFrame: true,
        mediaTypes: ['audio'],
        requestingUrl: 'https://app.hark.com/login'
      })
    ).resolves.toBe(false)

    // Even without isMainAccountWebContents, child popups created by attachOAuthPopupGuard are tagged and denied.
    const listeners = new Map<string, (...args: unknown[]) => void>()
    const noopDebugger = {
      isAttached: () => false,
      attach: () => undefined,
      detach: () => undefined,
      sendCommand: async () => ({})
    }
    const parentWc: PopupGuardWebContentsLike = {
      debugger: noopDebugger,
      setWindowOpenHandler: () => undefined,
      on: (event, listener) => {
        listeners.set(event, listener)
      }
    }
    const createdChildWc: PopupGuardWebContentsLike = {
      debugger: noopDebugger,
      setWindowOpenHandler: () => undefined,
      on: () => undefined
    }
    attachOAuthPopupGuard(parentWc, {
      partition: 'persist:muse-hark-1',
      provider: 'hark',
      fingerprint: harkAccount.fingerprint
    })
    listeners.get('did-create-window')?.({ webContents: createdChildWc })

    const harnessNoMainCheck = createMockSessionHarness()
    installSessionPermissionGuard(harnessNoMainCheck.ses, {
      accountId: harkAccount.id,
      getAccount: () => harkAccount,
      confirmMicrophoneAccess: confirmMock,
      requestOsMicrophoneAccess: async () => true,
      checkOsMicrophoneAccess: () => true
    })
    await expect(
      harnessNoMainCheck.request(createdChildWc, 'media', {
        isMainFrame: true,
        mediaTypes: ['audio'],
        requestingUrl: 'https://app.hark.com/login'
      })
    ).resolves.toBe(false)

    expect(confirmMock).not.toHaveBeenCalled()
  })

  it('deduplicates concurrent prompts for the same account and isolates permissions across accounts', async () => {
    const dir = makeTempDir()
    const store = new AppStore(dir)
    const accA = await store.createAccount({ name: 'Momo A', provider: 'heymomo' })
    const accB = await store.createAccount({ name: 'Momo B', provider: 'heymomo' })

    const wcA = { id: 'wc-a' }
    const wcB = { id: 'wc-b' }
    let resolvePromptA!: (v: boolean) => void
    const confirmA = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolvePromptA = resolve
        })
    )
    const confirmB = vi.fn(async () => false)

    const harnessA = createMockSessionHarness()
    installSessionPermissionGuard(harnessA.ses, {
      accountId: accA.id,
      getAccount: () => store.getAccount(accA.id),
      setMicrophoneAccess: async (access) => {
        await store.updateAccount(accA.id, { microphoneAccess: access })
      },
      isMainAccountWebContents: (wc) => wc === wcA,
      confirmMicrophoneAccess: confirmA,
      requestOsMicrophoneAccess: async () => true,
      checkOsMicrophoneAccess: () => true
    })

    const harnessB = createMockSessionHarness()
    installSessionPermissionGuard(harnessB.ses, {
      accountId: accB.id,
      getAccount: () => store.getAccount(accB.id),
      setMicrophoneAccess: async (access) => {
        await store.updateAccount(accB.id, { microphoneAccess: access })
      },
      isMainAccountWebContents: (wc) => wc === wcB,
      confirmMicrophoneAccess: confirmB,
      requestOsMicrophoneAccess: async () => true,
      checkOsMicrophoneAccess: () => true
    })

    // Fire two simultaneous requests on Account A -> only ONE dialog should open.
    const p1 = harnessA.request(wcA, 'media', {
      isMainFrame: true,
      mediaTypes: ['audio'],
      requestingUrl: 'https://hey-momo.com/app'
    })
    const p2 = harnessA.request(wcA, 'media', {
      isMainFrame: true,
      mediaTypes: ['audio'],
      requestingUrl: 'https://hey-momo.com/app'
    })
    expect(confirmA).toHaveBeenCalledTimes(1)
    resolvePromptA(true)
    expect(await Promise.all([p1, p2])).toEqual([true, true])

    // Account A is now allowed; Account B is still unaffected (check=false, must prompt separately).
    expect(
      harnessA.check(wcA, 'media', 'https://hey-momo.com', {
        isMainFrame: true,
        mediaType: 'audio',
        requestingUrl: 'https://hey-momo.com/app'
      })
    ).toBe(true)
    expect(
      harnessB.check(wcB, 'media', 'https://hey-momo.com', {
        isMainFrame: true,
        mediaType: 'audio',
        requestingUrl: 'https://hey-momo.com/app'
      })
    ).toBe(false)

    const resB = await harnessB.request(wcB, 'media', {
      isMainFrame: true,
      mediaTypes: ['audio'],
      requestingUrl: 'https://hey-momo.com/app'
    })
    expect(resB).toBe(false)
    expect(confirmB).toHaveBeenCalledTimes(1)
    expect(store.getAccount(accA.id)?.microphoneAccess).toBe('allowed')
    expect(store.getAccount(accB.id)?.microphoneAccess).toBe('blocked')
  })

  it('respects OS-level microphone denial (e.g. macOS askForMediaAccess returns false)', async () => {
    const account = makeAccount('muse-1', 'muse', 'allowed')
    const mainWc = { id: 'muse-main' }
    const harness = createMockSessionHarness()
    installSessionPermissionGuard(harness.ses, {
      accountId: account.id,
      getAccount: () => account,
      isMainAccountWebContents: (wc) => wc === mainWc,
      requestOsMicrophoneAccess: async () => false,
      checkOsMicrophoneAccess: () => false
    })

    expect(
      harness.check(mainWc, 'media', 'https://muse.ai', {
        isMainFrame: true,
        mediaType: 'audio',
        requestingUrl: 'https://muse.ai/'
      })
    ).toBe(false)
    await expect(
      harness.request(mainWc, 'media', {
        isMainFrame: true,
        mediaTypes: ['audio'],
        requestingUrl: 'https://muse.ai/'
      })
    ).resolves.toBe(false)
  })

  it('wires per-account microphone guard and preserves WebRTC policy in ElectronIsolatedRuntime', async () => {
    const dir = makeTempDir()
    const store = new AppStore(dir)
    const secrets = new SecretStore({
      dataDir: dir,
      safeStorage: {
        isEncryptionAvailable: () => false,
        encryptString: (text: string) => Buffer.from(text, 'utf8'),
        decryptString: (buf: Buffer) => buf.toString('utf8')
      }
    })
    const acc = await store.createAccount({
      name: 'Momo Runtime',
      provider: 'heymomo',
      strictProxyOnly: false
    })

    const sessions = new Map<string, MockSessionHarness>()
    const webrtcPolicies: string[] = []
    const createdWebContents = new Map<string, unknown>()

    const deps: ElectronRuntimeDependencies = {
      fromPartition: (partition) => {
        let h = sessions.get(partition)
        if (!h) {
          h = createMockSessionHarness()
          sessions.set(partition, h)
        }
        return {
          ...h.ses,
          setProxy: async () => undefined,
          closeAllConnections: async () => undefined
        } as unknown as SessionLike
      },
      createView: ({ account }) => {
        const wc = {
          isDestroyed: () => false,
          loadURL: async () => undefined,
          reload: () => undefined,
          getURL: () => 'https://hey-momo.com/app',
          setWindowOpenHandler: () => undefined,
          setUserAgent: () => undefined,
          setWebRTCIPHandlingPolicy: (p: string) => {
            webrtcPolicies.push(p)
          },
          on: () => undefined,
          send: () => undefined
        }
        createdWebContents.set(account.id, wc)
        return {
          webContents: wc,
          setBounds: () => undefined,
          setVisible: () => undefined
        } as unknown as WebContentsViewLike
      }
    }

    const confirmMock = vi.fn(async () => true)
    const runtime = new ElectronIsolatedRuntime({
      store,
      secretStore: secrets,
      electronDeps: deps,
      confirmMicrophoneAccess: confirmMock,
      requestOsMicrophoneAccess: async () => true,
      checkOsMicrophoneAccess: () => true
    })

    await runtime.activateAccount(acc.id, { x: 0, y: 0, width: 1200, height: 800 })

    expect(webrtcPolicies).toEqual(['disable_non_proxied_udp'])
    const harness = [...sessions.values()][0]!
    const mainWc = createdWebContents.get(acc.id)!
    const granted = await harness.request(mainWc, 'media', {
      isMainFrame: true,
      mediaTypes: ['audio'],
      requestingUrl: 'https://hey-momo.com/app'
    })
    expect(granted).toBe(true)
    expect(confirmMock).toHaveBeenCalledTimes(1)
    expect(store.getAccount(acc.id)?.microphoneAccess).toBe('allowed')

    await runtime.dispose()
  })
  it('closes the open page when access is revoked and asks the OS once when it is granted', async () => {
    const store = new AppStore(makeTempDir())
    const acc = await store.createAccount({ name: 'Momo', provider: 'heymomo' })
    const runtime = {
      destroyAccountView: vi.fn(async () => undefined),
      clearBlockedState: vi.fn(),
      requestOsMicrophone: vi.fn(() => new Promise<boolean>(() => undefined))
    }
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
    registerAccountsAndViewsIpc({
      deps: {
        appStore: store,
        runtime,
        emitAccountUpdated: () => undefined,
        emitRuntimeUpdated: () => undefined
      },
      handle: (channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) =>
        handlers.set(channel, listener)
    } as unknown as IpcRegistrationContext)
    const setAccess = (microphoneAccess: MicrophoneAccess | null) =>
      handlers.get(IPC_CHANNELS.accounts.update)!({}, acc.id, { microphoneAccess })

    // Saving must not wait for the system prompt, which never answers here.
    await setAccess('allowed')
    await setAccess('allowed')
    expect(runtime.requestOsMicrophone).toHaveBeenCalledTimes(1)
    expect(runtime.destroyAccountView).not.toHaveBeenCalled()

    await setAccess('blocked')
    expect(runtime.destroyAccountView).toHaveBeenCalledTimes(1)
    await setAccess(null)
    expect(runtime.destroyAccountView).toHaveBeenCalledTimes(1)

    await setAccess('allowed')
    await setAccess(null)
    expect(runtime.destroyAccountView).toHaveBeenCalledTimes(2)
    expect(runtime.requestOsMicrophone).toHaveBeenCalledTimes(2)
  })

  it('ignores rejections from requestOsMicrophone without failing accounts.update or leaking unhandled rejections', async () => {
    const store = new AppStore(makeTempDir())
    const acc = await store.createAccount({ name: 'Momo', provider: 'heymomo' })
    const runtime = {
      destroyAccountView: vi.fn(async () => undefined),
      clearBlockedState: vi.fn(),
      requestOsMicrophone: vi.fn(() => Promise.reject(new Error('os tcc unavailable')))
    }
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
    registerAccountsAndViewsIpc({
      deps: {
        appStore: store,
        runtime,
        emitAccountUpdated: () => undefined,
        emitRuntimeUpdated: () => undefined
      },
      handle: (channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) =>
        handlers.set(channel, listener)
    } as unknown as IpcRegistrationContext)

    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      const updated = await handlers.get(IPC_CHANNELS.accounts.update)!({}, acc.id, {
        microphoneAccess: 'allowed'
      })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(updated).toMatchObject({ id: acc.id, microphoneAccess: 'allowed' })
      expect(runtime.requestOsMicrophone).toHaveBeenCalledTimes(1)
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})
