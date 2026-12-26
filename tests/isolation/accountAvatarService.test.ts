import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MuseAccount } from '@shared/types'
import {
  AccountAvatarService,
  createAvatarProtocolHandler,
  detectAvatarMediaType,
  isMuseOriginUrl,
  type ExtractedAvatarPayload
} from '../../src/main/isolation/views/accountAvatarService'
import type { WebContentsLike } from '../../src/main/isolation/views/runtimeProvider'
import { ElectronIsolatedRuntime } from '../../src/main/isolation/views/accountRuntime'
import { AppStore } from '../../src/main/store/appStore'

// Minimal valid headers for magic-byte detection
const WEBM_SAMPLE = Buffer.from([
  0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81, 0x01, 0x42, 0xf2, 0x81
])
const MP4_SAMPLE = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00
])
const PNG_SAMPLE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52
])

function createMockWebContents(opts: {
  id?: number
  url?: string
  extractResult?: ExtractedAvatarPayload | (() => ExtractedAvatarPayload | null | undefined)
}): WebContentsLike & { emit: (event: string, ...args: unknown[]) => void } {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  let currentUrl = opts.url ?? 'https://muse.ai/'
  let destroyed = false

  return {
    id: opts.id ?? 101,
    debugger: {
      isAttached: () => false,
      attach: () => undefined,
      detach: () => undefined,
      sendCommand: async () => ({})
    },
    isDestroyed: () => destroyed,
    loadURL: async (nextUrl: string) => {
      currentUrl = nextUrl
    },
    reload: () => undefined,
    getURL: () => currentUrl,
    getTitle: () => 'Muse',
    setUserAgent: () => undefined,
    setWebRTCIPHandlingPolicy: () => undefined,
    openDevTools: () => undefined,
    close: () => {
      destroyed = true
    },
    executeJavaScript: async <T = unknown>(_code: string) => {
      const value =
        typeof opts.extractResult === 'function' ? opts.extractResult() : opts.extractResult
      return (value ?? { found: false, reason: 'not_configured' }) as T
    },
    send: () => undefined,
    setWindowOpenHandler: () => undefined,
    on: (event: string, listener: (...args: unknown[]) => void) => {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
    },
    removeListener: (event: string, listener: (...args: unknown[]) => void) => {
      const list = listeners.get(event) ?? []
      listeners.set(
        event,
        list.filter((fn) => fn !== listener)
      )
    },
    emit: (event: string, ...args: unknown[]) => {
      for (const fn of listeners.get(event) ?? []) {
        fn(...args)
      }
    }
  }
}

describe('AccountAvatarService & local avatar protocol', () => {
  let tempDir: string
  let store: AppStore

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'museisle-avatar-test-'))
    store = new AppStore(tempDir)
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('detects video and image media types from magic bytes and validates muse.ai origins', () => {
    expect(detectAvatarMediaType(WEBM_SAMPLE)).toEqual({
      mimeType: 'video/webm',
      ext: 'webm',
      kind: 'video'
    })
    expect(detectAvatarMediaType(MP4_SAMPLE)).toEqual({
      mimeType: 'video/mp4',
      ext: 'mp4',
      kind: 'video'
    })
    expect(detectAvatarMediaType(PNG_SAMPLE)).toEqual({
      mimeType: 'image/png',
      ext: 'png',
      kind: 'image'
    })
    expect(detectAvatarMediaType(Buffer.from('not-media-payload'))).toBeNull()

    expect(isMuseOriginUrl('https://muse.ai')).toBe(true)
    expect(isMuseOriginUrl('https://app.muse.ai/chat')).toBe(true)
    expect(isMuseOriginUrl('about:blank')).toBe(false)
    expect(isMuseOriginUrl('https://accounts.google.com/signin')).toBe(false)
  })

  it('caches animated video avatar locally, deduplicates unchanged hashes, preserves cache when logged out, and updates when avatar changes', async () => {
    const account = await store.createAccount({
      name: 'Muse-Standalone',
      visibility: 'standalone',
      strictProxyOnly: false
    })

    const emitted: MuseAccount[] = []
    const service = new AccountAvatarService({
      userDataDir: tempDir,
      store,
      onAccountUpdated: (acc) => emitted.push(acc),
      retryDelaysMs: [],
      pollIntervalMs: 0
    })

    let payload: ExtractedAvatarPayload = {
      found: true,
      kind: 'video',
      mimeType: 'video/webm',
      base64: WEBM_SAMPLE.toString('base64'),
      sourceUrl: 'blob:https://muse.ai/avatar-v1'
    }
    const wc = createMockWebContents({
      url: 'https://muse.ai/',
      extractResult: () => payload
    })

    // 1. Initial sync writes WebM file to disk and persists account.avatar metadata.
    const first = await service.syncFromWebContents(account.id, wc)
    expect(first.found).toBe(true)
    expect(first.updated).toBe(true)
    expect(first.account?.avatar?.kind).toBe('video')
    expect(first.account?.avatar?.mimeType).toBe('video/webm')
    expect(first.account?.avatar?.fileName).toBe(`${account.id}.webm`)
    expect(emitted).toHaveLength(1)

    const webmPath = join(service.avatarsDir, `${account.id}.webm`)
    expect(existsSync(webmPath)).toBe(true)
    expect(readFileSync(webmPath)).toEqual(WEBM_SAMPLE)

    // 2. Re-syncing identical bytes (even with a new blob URL after reload) is a no-op.
    payload = {
      found: true,
      kind: 'video',
      mimeType: 'video/webm',
      base64: WEBM_SAMPLE.toString('base64'),
      sourceUrl: 'blob:https://muse.ai/avatar-v1-reloaded'
    }
    const same = await service.syncFromWebContents(account.id, wc, { force: true })
    expect(same.found).toBe(true)
    expect(same.updated).toBe(false)
    expect(emitted).toHaveLength(1)

    // 3. When logged out / avatar missing in DOM, existing local cache file & metadata are preserved.
    payload = { found: false, reason: 'avatar_element_not_found' }
    const loggedOut = await service.syncFromWebContents(account.id, wc, { force: true })
    expect(loggedOut.found).toBe(false)
    expect(loggedOut.updated).toBe(false)
    expect(existsSync(webmPath)).toBe(true)
    expect(store.getAccount(account.id)?.avatar?.fileName).toBe(`${account.id}.webm`)

    // 4. When logged in again with an updated avatar (different bytes & format), cache updates and removes stale file.
    payload = {
      found: true,
      kind: 'video',
      mimeType: 'video/mp4',
      base64: MP4_SAMPLE.toString('base64'),
      sourceUrl: 'blob:https://muse.ai/avatar-v2'
    }
    const changed = await service.syncFromWebContents(account.id, wc, { force: true })
    expect(changed.found).toBe(true)
    expect(changed.updated).toBe(true)
    expect(changed.account?.avatar?.fileName).toBe(`${account.id}.mp4`)
    expect(changed.account?.avatar?.mimeType).toBe('video/mp4')
    expect(emitted).toHaveLength(2)

    const mp4Path = join(service.avatarsDir, `${account.id}.mp4`)
    expect(existsSync(mp4Path)).toBe(true)
    expect(existsSync(webmPath)).toBe(false)
    expect(readFileSync(mp4Path)).toEqual(MP4_SAMPLE)

    // 5. Explicit clear removes file & resets metadata.
    const cleared = await service.clearAvatar(account.id)
    expect(cleared.avatar).toBeUndefined()
    expect(existsSync(mp4Path)).toBe(false)

    service.dispose()
  })

  it('serves cached avatar files via museisle-avatar:// with 200 and 206 Range responses and blocks traversal', async () => {
    const account = await store.createAccount({
      name: 'Muse-Range',
      visibility: 'team',
      strictProxyOnly: false
    })
    const service = new AccountAvatarService({
      userDataDir: tempDir,
      store,
      retryDelaysMs: [],
      pollIntervalMs: 0
    })

    const wc = createMockWebContents({
      url: 'https://muse.ai/',
      extractResult: {
        found: true,
        kind: 'video',
        mimeType: 'video/mp4',
        base64: MP4_SAMPLE.toString('base64'),
        sourceUrl: 'blob:https://muse.ai/mp4'
      }
    })
    await service.syncFromWebContents(account.id, wc)

    const handler = createAvatarProtocolHandler(service.avatarsDir)

    // Full 200 response
    const fullRes = handler(
      new Request(`museisle-avatar://cache/${encodeURIComponent(`${account.id}.mp4`)}?v=abc`)
    )
    expect(fullRes.status).toBe(200)
    expect(fullRes.headers.get('Content-Type')).toBe('video/mp4')
    expect(fullRes.headers.get('Accept-Ranges')).toBe('bytes')
    expect(Buffer.from(await fullRes.arrayBuffer())).toEqual(MP4_SAMPLE)

    // Partial 206 Range response (required for smooth HTML5 <video> seeking & looping)
    const rangeRes = handler(
      new Request(`museisle-avatar://cache/${encodeURIComponent(`${account.id}.mp4`)}`, {
        headers: { Range: 'bytes=4-11' }
      })
    )
    expect(rangeRes.status).toBe(206)
    expect(rangeRes.headers.get('Content-Range')).toBe(`bytes 4-11/${MP4_SAMPLE.length}`)
    expect(Buffer.from(await rangeRes.arrayBuffer())).toEqual(MP4_SAMPLE.subarray(4, 12))

    // Path traversal blocked
    const traversalRes = handler(new Request('museisle-avatar://cache/..%2Faccounts.json'))
    expect(traversalRes.status).toBe(404)

    service.dispose()
  })

  it('triggers read-only onViewLoaded for standalone views while keeping preloadPath undefined and bridgeInjected false', async () => {
    const standalone = await store.createAccount({
      name: 'Solo-Avatar',
      visibility: 'standalone',
      strictProxyOnly: false
    })

    const createdPreloads: Array<string | undefined> = []
    const onTeamViewLoaded = vi.fn()
    const onViewLoaded = vi.fn()
    const onViewNavigated = vi.fn()
    let createdWc:
      (WebContentsLike & { emit: (event: string, ...args: unknown[]) => void }) | null = null

    const runtime = new ElectronIsolatedRuntime({
      store,
      teamPreloadPath: '/fake/museTeamPreload.js',
      electronDeps: {
        fromPartition: () => ({
          setProxy: async () => undefined,
          closeAllConnections: async () => undefined,
          setPermissionRequestHandler: () => undefined,
          webRequest: {
            onBeforeSendHeaders: () => undefined
          }
        }),
        createView: ({ preloadPath }) => {
          createdPreloads.push(preloadPath)
          createdWc = createMockWebContents({ url: 'https://muse.ai/' })
          return {
            webContents: createdWc,
            setBounds: () => undefined
          }
        }
      },
      onTeamViewLoaded,
      onViewLoaded,
      onViewNavigated
    })

    const snapshot = await runtime.activateAccount(standalone.id, {
      x: 0,
      y: 0,
      width: 900,
      height: 700
    })

    expect(createdPreloads).toEqual([undefined])
    expect(snapshot.network.bridgeInjected).toBe(false)

    createdWc!.emit('did-finish-load')
    createdWc!.emit('did-navigate-in-page', {}, 'https://muse.ai/chat/123')

    expect(onTeamViewLoaded).not.toHaveBeenCalled()
    expect(onViewLoaded).toHaveBeenCalledTimes(1)
    expect(onViewLoaded).toHaveBeenCalledWith(standalone.id, createdWc)
    expect(onViewNavigated).toHaveBeenCalledWith(
      standalone.id,
      createdWc,
      'https://muse.ai/chat/123'
    )

    await runtime.dispose()
  })
  it('ignores inherited object names reported as a MIME type', () => {
    const unknownBytes = Buffer.from('not an image')
    expect(detectAvatarMediaType(unknownBytes, 'image/png')?.ext).toBe('png')
    for (const mime of ['constructor', '__proto__', 'toString']) {
      expect(detectAvatarMediaType(unknownBytes, mime)).toBeNull()
    }
  })

  it('tells a page without an avatar apart from a script that failed, and never rejects', async () => {
    const account = await store.createAccount({ name: 'Muse-Reloading', strictProxyOnly: false })
    const service = new AccountAvatarService({
      userDataDir: tempDir,
      store,
      retryDelaysMs: [],
      pollIntervalMs: 0
    })
    const sync = (extractResult: () => ExtractedAvatarPayload | null | undefined) =>
      service.syncFromWebContents(account.id, createMockWebContents({ extractResult }))

    // The mock turns a missing value into `not_configured`, so return it from the script directly.
    const emptyPage = createMockWebContents({})
    for (const value of [undefined, null]) {
      emptyPage.executeJavaScript = async <T>() => value as T
      await expect(service.syncFromWebContents(account.id, emptyPage)).resolves.toMatchObject({
        found: false,
        reason: 'avatar_not_found'
      })
    }
    await expect(
      sync(() => {
        throw new Error('page is gone')
      })
    ).resolves.toMatchObject({ found: false, reason: 'execute_js_failed' })
  })
})
