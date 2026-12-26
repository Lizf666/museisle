/**
 * Stateful container for proxy outbound routing and isolation policy settings cards.
 *
 * Responsibility: hold local isolation policy draft state, detect system proxy/NIC, validate relay URLs, and persist changes
 * Features: host TUN bypass, mainland relay chaining, CN-leak & stagger policy persistence
 * Depends on: react, proxyPool, proxyUrl, types, ipcClient, useAppStore, ProxyIsolationSections
 */

import { useEffect, useState } from 'react'
import { clampMaxAccountsPerProxy } from '@shared/proxyPool'
import { sanitizeProxyEndpoint } from '@shared/proxyUrl'
import type { AppSettings } from '@shared/types'
import { getMuseIsleApi } from '@/lib/ipcClient'
import { useAppStore } from '@/store/useAppStore'
import { RelayAndCapacityCard, WarmPoolAndStaggerCard } from './ProxyIsolationSections'

type IsolationDraft = AppSettings['isolation']

function normalizeDraftFromSettings(isolation: IsolationDraft): IsolationDraft {
  return {
    warmPoolSize: isolation.warmPoolSize,
    staggerMinMs: isolation.staggerMinMs,
    staggerMaxMs: isolation.staggerMaxMs,
    enforceExitIpCheck: isolation.enforceExitIpCheck,
    preLaunchProxyCheck: isolation.preLaunchProxyCheck,
    checkCnLeakOnProbe: isolation.checkCnLeakOnProbe !== false,
    blockCnLeakedProxy: Boolean(isolation.blockCnLeakedProxy),
    blockDirectIpMatch: Boolean(isolation.blockDirectIpMatch),
    maxAccountsPerProxy: clampMaxAccountsPerProxy(isolation.maxAccountsPerProxy),
    relayProxyEnabled: Boolean(isolation.relayProxyEnabled),
    relayProxyUrl: isolation.relayProxyUrl ?? '',
    chainCoreThroughRelay: Boolean(isolation.chainCoreThroughRelay),
    bypassHostTun: isolation.bypassHostTun !== false,
    bypassTunInterface: isolation.bypassTunInterface ?? '',
    proxyCoreBinaryPath: isolation.proxyCoreBinaryPath ?? ''
  }
}

function finalizeIsolationDraft(raw: IsolationDraft): IsolationDraft {
  const safeMin = Math.max(500, Math.min(raw.staggerMinMs, raw.staggerMaxMs))
  const safeMax = Math.max(safeMin, raw.staggerMaxMs)
  return {
    ...raw,
    warmPoolSize: Math.max(1, Math.min(8, Math.round(raw.warmPoolSize))),
    staggerMinMs: safeMin,
    staggerMaxMs: safeMax,
    maxAccountsPerProxy: clampMaxAccountsPerProxy(raw.maxAccountsPerProxy),
    relayProxyUrl: (raw.relayProxyUrl ?? '').trim(),
    bypassTunInterface: (raw.bypassTunInterface ?? '').trim(),
    proxyCoreBinaryPath: (raw.proxyCoreBinaryPath ?? '').trim()
  }
}

function describeTunPolicy(draft: IsolationDraft, detectedPhysicalInterface?: string): string {
  if (draft.relayProxyEnabled && draft.chainCoreThroughRelay) return '内置核心走前置中转'
  if (!draft.bypassHostTun) return '未开启绕过宿主机 TUN'
  const iface = draft.bypassTunInterface || detectedPhysicalInterface
  return iface ? `绕过宿主机 TUN (${iface})` : '未识别到物理网卡，绕过宿主机 TUN 暂不生效'
}

function validateRelayInput(
  draft: IsolationDraft,
  pushToast: ReturnType<typeof useAppStore.getState>['pushToast']
): boolean {
  if (!draft.relayProxyEnabled) return true
  const trimmed = (draft.relayProxyUrl ?? '').trim()
  if (!trimmed) {
    pushToast({
      tone: 'error',
      title: '请填写前置中转代理地址',
      detail: '已启用前置中转代理，可点击「自动检测系统代理」或手动输入如 http://127.0.0.1:7890'
    })
    return false
  }
  if (!/^(https?|socks5h?):\/\/[^/\s]+:\d+/i.test(trimmed)) {
    pushToast({
      tone: 'error',
      title: '前置中转代理格式无效',
      detail:
        '请使用 http://host:port、https://host:port、socks5://host:port 或 socks5h://host:port 格式'
    })
    return false
  }
  return true
}

export function ProxyIsolationPolicyCards({ active }: { active: boolean }) {
  const isolation = useAppStore((s) => s.settings.isolation)
  const updateAppSettings = useAppStore((s) => s.updateAppSettings)
  const pushToast = useAppStore((s) => s.pushToast)

  const [draft, setDraft] = useState<IsolationDraft>(() => normalizeDraftFromSettings(isolation))
  const [detectedPhysicalInterface, setDetectedPhysicalInterface] = useState<string | undefined>()
  const [detectingSystemProxy, setDetectingSystemProxy] = useState(false)
  const [systemProxyHint, setSystemProxyHint] = useState<string | null>(null)
  const [savingRelay, setSavingRelay] = useState(false)

  useEffect(() => {
    setDraft(normalizeDraftFromSettings(isolation))
  }, [isolation])

  useEffect(() => {
    if (!active) return
    const api = getMuseIsleApi()
    if (!api) return
    void api.proxies
      .getCoreStatus()
      .then((res) => setDetectedPhysicalInterface(res.detectedPhysicalInterface))
      .catch(() => undefined)
  }, [active])

  const patchField = <K extends keyof IsolationDraft>(key: K, value: IsolationDraft[K]) => {
    setDraft((prev) => ({ ...prev, [key]: value }))
  }

  const handleDetectSystemProxy = async () => {
    const api = getMuseIsleApi()
    if (!api) return
    setDetectingSystemProxy(true)
    setSystemProxyHint(null)
    try {
      const res = await api.proxies.detectSystem()
      if (res.detected && res.proxyUrl) {
        setDraft((prev) => ({ ...prev, relayProxyUrl: res.proxyUrl, relayProxyEnabled: true }))
        // The address may carry a username and password; those only belong in the input field.
        const endpoint = sanitizeProxyEndpoint(res.proxyUrl) ?? '地址已填入'
        const sourceLabel =
          res.source === 'electron' ? '系统代理' : res.source === 'env' ? '环境变量' : '系统配置'
        setSystemProxyHint(`已从${sourceLabel}检测到：${endpoint}（请点击下方「保存策略」生效）`)
        pushToast({
          tone: 'success',
          title: `已检测到本地代理 ${endpoint}`,
          detail: '已自动填入并勾选启用，点击保存后立即生效'
        })
      } else {
        setSystemProxyHint(
          res.message ||
            '未检测到系统代理。若使用 Clash / v2rayN 等工具，请先开启系统代理或手动填写本地混合端口（如 http://127.0.0.1:7890）。'
        )
        pushToast({
          tone: 'warning',
          title: '未检测到系统代理',
          detail: '可手动填写本地代理端口，如 http://127.0.0.1:7890'
        })
      }
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '系统代理检测失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setDetectingSystemProxy(false)
    }
  }

  const handleSaveRelayAndCapacity = async () => {
    if (!validateRelayInput(draft, pushToast)) return
    setSavingRelay(true)
    try {
      const next = finalizeIsolationDraft(draft)
      await updateAppSettings({ isolation: next })
      setSystemProxyHint(null)
      const capDesc =
        next.maxAccountsPerProxy === 0
          ? '单 IP/代理不限号数'
          : `单代理上限 ${next.maxAccountsPerProxy} 账号`
      pushToast({
        tone: 'success',
        title: '代理出站与复用策略已保存',
        detail: `${describeTunPolicy(next, detectedPhysicalInterface)} · ${capDesc}`
      })
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '保存代理策略失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setSavingRelay(false)
    }
  }

  const handleSaveIsolation = async () => {
    if (!validateRelayInput(draft, pushToast)) return
    await updateAppSettings({ isolation: finalizeIsolationDraft(draft) })
    setSystemProxyHint(null)
    pushToast({ tone: 'success', title: '防连坐与保活池设置已保存' })
  }

  return (
    <>
      <RelayAndCapacityCard
        maxAccountsPerProxy={draft.maxAccountsPerProxy ?? 0}
        setMaxAccountsPerProxy={(v) => patchField('maxAccountsPerProxy', v)}
        bypassHostTun={Boolean(draft.bypassHostTun)}
        setBypassHostTun={(v) => patchField('bypassHostTun', v)}
        bypassTunInterface={draft.bypassTunInterface ?? ''}
        setBypassTunInterface={(v) => patchField('bypassTunInterface', v)}
        detectedPhysicalInterface={detectedPhysicalInterface}
        relayProxyEnabled={Boolean(draft.relayProxyEnabled)}
        setRelayProxyEnabled={(v) => patchField('relayProxyEnabled', v)}
        relayProxyUrl={draft.relayProxyUrl ?? ''}
        setRelayProxyUrl={(v) => patchField('relayProxyUrl', v)}
        chainCoreThroughRelay={Boolean(draft.chainCoreThroughRelay)}
        setChainCoreThroughRelay={(v) => patchField('chainCoreThroughRelay', v)}
        detectingSystemProxy={detectingSystemProxy}
        systemProxyHint={systemProxyHint}
        savingRelay={savingRelay}
        onDetectSystemProxy={() => void handleDetectSystemProxy()}
        onSaveRelayAndCapacity={() => void handleSaveRelayAndCapacity()}
      />
      <WarmPoolAndStaggerCard
        warmPoolSize={draft.warmPoolSize}
        setWarmPoolSize={(v) => patchField('warmPoolSize', v)}
        staggerMinMs={draft.staggerMinMs}
        setStaggerMinMs={(v) => patchField('staggerMinMs', v)}
        staggerMaxMs={draft.staggerMaxMs}
        setStaggerMaxMs={(v) => patchField('staggerMaxMs', v)}
        proxyCoreBinaryPath={draft.proxyCoreBinaryPath ?? ''}
        setProxyCoreBinaryPath={(v) => patchField('proxyCoreBinaryPath', v)}
        enforceExitIpCheck={draft.enforceExitIpCheck}
        setEnforceExitIpCheck={(v) => patchField('enforceExitIpCheck', v)}
        blockDirectIpMatch={Boolean(draft.blockDirectIpMatch)}
        setBlockDirectIpMatch={(v) => patchField('blockDirectIpMatch', v)}
        preLaunchProxyCheck={draft.preLaunchProxyCheck}
        setPreLaunchProxyCheck={(v) => patchField('preLaunchProxyCheck', v)}
        checkCnLeakOnProbe={Boolean(draft.checkCnLeakOnProbe)}
        setCheckCnLeakOnProbe={(v) => patchField('checkCnLeakOnProbe', v)}
        blockCnLeakedProxy={Boolean(draft.blockCnLeakedProxy)}
        setBlockCnLeakedProxy={(v) => patchField('blockCnLeakedProxy', v)}
        onSaveIsolation={() => void handleSaveIsolation()}
      />
    </>
  )
}
