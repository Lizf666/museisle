import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LocalProxyBridge } from '../../src/main/isolation/proxy/localProxyBridge'
import type {
  BrowserWindowLike,
  WebContentsViewLike
} from '../../src/main/isolation/views/runtimeProvider'
import { ElectronIsolatedRuntime } from '../../src/main/isolation/views/accountRuntime'
import { AppStore } from '../../src/main/store/appStore'

const BOUNDS = { x: 0, y: 0, width: 800, height: 600 }
const tempDirs: string[] = []

/** Runtime whose node checks wait for `finishNodeChecks()`, plus the pages currently on screen. */
async function createRuntime(accountCount = 1) {
  const dir = mkdtempSync(join(tmpdir(), 'museisle-hidden-pages-'))
  tempDirs.push(dir)
  const store = new AppStore(dir)
  const { added } = await store.addProxySlots([
    { creds: { scheme: 'http', host: '203.0.113.10', port: 8080 } }
  ])
  const accountIds: string[] = []
  for (let i = 0; i < accountCount; i += 1) {
    accountIds.push(
      (await store.createAccount({ name: `Muse ${i}`, proxySlotId: added[0]!.id })).id
    )
  }

  const bridgeManager = new LocalProxyBridge()
  vi.spyOn(bridgeManager, 'start').mockResolvedValue('http://127.0.0.1:50000')
  vi.spyOn(bridgeManager, 'stop').mockResolvedValue()

  let finishNodeChecks: () => void = () => undefined
  const nodeChecksDone = new Promise<void>((resolve) => {
    finishNodeChecks = resolve
  })
  const onScreen = new Set<unknown>()
  let viewCount = 0
  const runtime = new ElectronIsolatedRuntime({
    store,
    bridgeManager,
    teamPreloadPath: '/mock/museTeamPreload.js',
    hostNetwork: { listPhysicalInterfaceNames: () => [], detectHostTun: () => undefined },
    electronDeps: {
      fromPartition: () =>
        ({
          webRequest: { onBeforeSendHeaders: () => undefined },
          setProxy: async () => undefined,
          closeAllConnections: async () => undefined
        }) as never,
      createView: () => {
        viewCount += 1
        const id = viewCount
        return {
          setBounds: () => undefined,
          setVisible: () => undefined,
          webContents: {
            id,
            isDestroyed: () => false,
            close: () => undefined,
            loadURL: async () => undefined,
            reload: () => undefined,
            getURL: () => '',
            getTitle: () => '',
            setUserAgent: () => undefined,
            openDevTools: () => undefined,
            executeJavaScript: async () => undefined,
            send: () => undefined,
            setWindowOpenHandler: () => undefined,
            on: () => undefined
          }
        } as unknown as WebContentsViewLike
      }
    },
    verifyEgress: async () => {
      await nodeChecksDone
      return {
        ok: true,
        probe: { ok: true, exitIp: '203.0.113.10', country: 'US', checkedAt: Date.now() },
        collision: { ok: true }
      }
    }
  })
  runtime.attachWindow({
    isDestroyed: () => false,
    contentView: {
      addChildView: (view: unknown) => void onScreen.add(view),
      removeChildView: (view: unknown) => void onScreen.delete(view)
    }
  } as unknown as BrowserWindowLike)

  return { runtime, accountIds, onScreen, finishNodeChecks }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('pages hidden behind a dialog', () => {
  it('stays hidden when a slow page finishes loading after the dialog was opened', async () => {
    const t = await createRuntime()
    const opening = t.runtime.activateAccount(t.accountIds[0]!, BOUNDS)
    await t.runtime.hideAll()
    t.finishNodeChecks()
    expect((await opening).network.proxyStatus).toBe('connected')
    expect(t.onScreen.size).toBe(0)

    await t.runtime.activateAccount(t.accountIds[0]!, BOUNDS)
    expect(t.onScreen.size).toBe(1)
  })

  it('stays hidden while background work touches the page', async () => {
    const t = await createRuntime(2)
    t.finishNodeChecks()
    await t.runtime.activateAccount(t.accountIds[0]!, BOUNDS)
    expect(t.onScreen.size).toBe(1)

    await t.runtime.hideAll()
    await t.runtime.reloadAccount(t.accountIds[0]!)
    await t.runtime.setSplitLayout({
      enabled: true,
      primaryAccountId: t.accountIds[0]!,
      secondaryAccountId: t.accountIds[1]!
    })
    expect(t.onScreen.size).toBe(0)

    await t.runtime.activateAccount(t.accountIds[0]!, BOUNDS)
    expect(t.onScreen.size).toBe(2)
  })

  it('shows a page that is opened right after the dialog closed, even if the first load is still running', async () => {
    const t = await createRuntime()
    const first = t.runtime.activateAccount(t.accountIds[0]!, BOUNDS)
    await t.runtime.hideAll()
    const second = t.runtime.activateAccount(t.accountIds[0]!, BOUNDS)
    t.finishNodeChecks()
    await Promise.all([first, second])
    expect(t.onScreen.size).toBe(1)
  })
})
