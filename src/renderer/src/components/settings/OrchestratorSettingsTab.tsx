/**
 * Orchestrator LLM settings tab (OpenAI-compatible endpoint, credentials, headers, and egress).
 *
 * Responsibility: edit, probe, and save built-in Orchestrator model settings without sharing Muse account proxies
 * Features: Orchestrator API configuration, /models discovery, custom User-Agent & headers, connection probe
 * Depends on: react, lucide-react, types, cn, ipcClient, useAppStore
 */

import { useEffect, useState } from 'react'
import { Plus, Save, Trash2, Zap } from 'lucide-react'
import type {
  OrchestratorProxyMode,
  OrchestratorTestResult,
  OrchestratorToolCallMode
} from '@shared/types'
import { cn } from '@/lib/cn'
import { getMuseIsleApi } from '@/lib/ipcClient'
import { useAppStore } from '@/store/useAppStore'

interface HeaderPair {
  key: string
  value: string
}

const PROXY_MODE_OPTIONS: ReadonlyArray<{ id: OrchestratorProxyMode; label: string }> = [
  { id: 'system', label: '跟随系统网络' },
  { id: 'direct', label: '本机直连' },
  { id: 'custom', label: '独立自定义代理' }
]

function recordToPairs(headers: Record<string, string>): HeaderPair[] {
  const entries = Object.entries(headers)
  return entries.length > 0 ? entries.map(([key, value]) => ({ key, value })) : []
}

function pairsToRecord(pairs: HeaderPair[]): Record<string, string> {
  const result: Record<string, string> = {}
  for (const pair of pairs) {
    const k = pair.key.trim()
    if (k) result[k] = pair.value
  }
  return result
}

interface BasicCardProps {
  baseUrl: string
  setBaseUrl: (v: string) => void
  apiKeyInput: string
  setApiKeyInput: (v: string) => void
  hasApiKey: boolean
  model: string
  setModel: (v: string) => void
  availableModels: string[]
  fetchingModels: boolean
  onFetchModels: () => void
  temperature: number
  setTemperature: (v: number) => void
  maxTokens: number
  setMaxTokens: (v: number) => void
  toolCallMode: OrchestratorToolCallMode
  setToolCallMode: (v: OrchestratorToolCallMode) => void
}

function OrchestratorBasicCard(props: BasicCardProps) {
  return (
    <div className="space-y-4 rounded-2xl border border-line bg-surface p-5 shadow-card">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div className="sm:col-span-2">
          <label className="mb-1 block text-[12.5px] font-medium text-ink">
            Base URL（自动拼接 `/chat/completions`）
          </label>
          <input
            value={props.baseUrl}
            onChange={(e) => props.setBaseUrl(e.target.value)}
            placeholder="https://api.openai.com/v1"
            className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 font-mono text-[12.5px] text-ink focus:border-accent-500"
          />
        </div>

        <div className="sm:col-span-2">
          <div className="mb-1 flex items-center justify-between">
            <label className="text-[12.5px] font-medium text-ink">API Key</label>
            <span className="text-[11px] text-ink-muted">
              {props.hasApiKey ? '已安全加密存储（留空保持不变）' : '尚未配置密钥'}
            </span>
          </div>
          <input
            type="password"
            value={props.apiKeyInput}
            onChange={(e) => props.setApiKeyInput(e.target.value)}
            placeholder={props.hasApiKey ? '••••••••••••••••（输入新密钥可覆盖）' : 'sk-...'}
            className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 font-mono text-[12.5px] text-ink focus:border-accent-500"
          />
        </div>

        <div className="sm:col-span-2">
          <div className="mb-1 flex items-center justify-between">
            <label className="text-[12.5px] font-medium text-ink">Model ID</label>
            <button
              type="button"
              disabled={props.fetchingModels}
              onClick={props.onFetchModels}
              className="text-[11.5px] font-medium text-accent-500 hover:underline disabled:opacity-50"
            >
              {props.fetchingModels ? '拉取中…' : '拉取 /models 列表'}
            </button>
          </div>
          <input
            list="orchestrator-models-list"
            value={props.model}
            onChange={(e) => props.setModel(e.target.value)}
            placeholder="例如：gpt-4.1 / deepseek-chat"
            className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 font-mono text-[12.5px] text-ink focus:border-accent-500"
          />
          {props.availableModels.length > 0 && (
            <datalist id="orchestrator-models-list">
              {props.availableModels.map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
          )}
        </div>

        <div>
          <label className="mb-1 block text-[12.5px] font-medium text-ink">
            Temperature ({props.temperature})
          </label>
          <input
            type="number"
            step={0.1}
            min={0}
            max={2}
            value={props.temperature}
            onChange={(e) => props.setTemperature(Number(e.target.value))}
            className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 text-[12.5px] text-ink"
          />
        </div>

        <div>
          <label className="mb-1 block text-[12.5px] font-medium text-ink">Max Tokens</label>
          <input
            type="number"
            step={256}
            min={256}
            max={65536}
            value={props.maxTokens}
            onChange={(e) => props.setMaxTokens(Number(e.target.value))}
            className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 text-[12.5px] text-ink"
          />
        </div>

        <div className="sm:col-span-2">
          <label className="mb-1.5 block text-[12.5px] font-medium text-ink">
            Tool Calling 模式
          </label>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => props.setToolCallMode('native_tools')}
              className={cn(
                'press rounded-xl border p-2.5 text-left',
                props.toolCallMode === 'native_tools'
                  ? 'border-accent-500 bg-accent-50/70'
                  : 'border-line bg-main'
              )}
            >
              <div className="text-[12.5px] font-semibold text-ink">原生 OpenAI tools（推荐）</div>
              <div className="text-[11px] text-ink-muted">
                标准 Function Calling，调度准确率最高
              </div>
            </button>
            <button
              type="button"
              onClick={() => props.setToolCallMode('json_fallback')}
              className={cn(
                'press rounded-xl border p-2.5 text-left',
                props.toolCallMode === 'json_fallback'
                  ? 'border-accent-500 bg-accent-50/70'
                  : 'border-line bg-main'
              )}
            >
              <div className="text-[12.5px] font-semibold text-ink">JSON 协议降级兼容</div>
              <div className="text-[11px] text-ink-muted">适配不支持原生 tools 参数的中转网关</div>
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

interface AdvancedCardProps {
  customUserAgent: string
  setCustomUserAgent: (v: string) => void
  headerPairs: HeaderPair[]
  setHeaderPairs: React.Dispatch<React.SetStateAction<HeaderPair[]>>
  orchProxyMode: OrchestratorProxyMode
  setOrchProxyMode: (v: OrchestratorProxyMode) => void
  orchCustomProxy: string
  setOrchCustomProxy: (v: string) => void
  testingOrch: boolean
  savingOrch: boolean
  testResult: OrchestratorTestResult | null
  onTest: () => void
  onSave: () => void
}

function OrchestratorAdvancedCard(props: AdvancedCardProps) {
  return (
    <div className="space-y-4 rounded-2xl border border-accent-500/25 bg-surface p-5 shadow-card">
      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-[14px] font-semibold text-ink">
            高级设置 · 自定义 User-Agent 与独立出口
          </h3>
          <p className="mt-0.5 text-[11.5px] text-ink-muted">
            精确覆盖 HTTP User-Agent 与请求头，防止默认 Node/Undici UA 被上游或中转网关拦截。
          </p>
        </div>
      </div>

      <div>
        <label className="mb-1 block text-[12.5px] font-medium text-ink">自定义 User-Agent</label>
        <input
          value={props.customUserAgent}
          onChange={(e) => props.setCustomUserAgent(e.target.value)}
          placeholder="例如：Mozilla/5.0 ... 或自定义网关白名单 UA"
          className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 font-mono text-[12.5px] text-ink focus:border-accent-500"
        />
      </div>

      <div>
        <div className="mb-1.5 flex items-center justify-between">
          <label className="text-[12.5px] font-medium text-ink">自定义附加 HTTP Headers (KV)</label>
          <button
            type="button"
            onClick={() => props.setHeaderPairs((prev) => [...prev, { key: '', value: '' }])}
            className="press inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11.5px] font-medium text-accent-500 hover:bg-accent-50"
          >
            <Plus className="size-3" />
            添加 Header
          </button>
        </div>
        {props.headerPairs.length === 0 ? (
          <div className="rounded-xl border border-dashed border-line px-3 py-2.5 text-[11.5px] text-ink-faint">
            暂无附加 Headers（可选，如 HTTP-Referer / X-Title / 自定义路由头）
          </div>
        ) : (
          <div className="space-y-2">
            {props.headerPairs.map((pair, idx) => (
              <div key={idx} className="flex items-center gap-2">
                <input
                  value={pair.key}
                  onChange={(e) =>
                    props.setHeaderPairs((prev) =>
                      prev.map((item, i) => (i === idx ? { ...item, key: e.target.value } : item))
                    )
                  }
                  placeholder="Header Name"
                  className="w-44 rounded-lg border border-line-strong bg-main px-2.5 py-1.5 font-mono text-[12px] text-ink"
                />
                <input
                  value={pair.value}
                  onChange={(e) =>
                    props.setHeaderPairs((prev) =>
                      prev.map((item, i) => (i === idx ? { ...item, value: e.target.value } : item))
                    )
                  }
                  placeholder="Header Value"
                  className="min-w-0 flex-1 rounded-lg border border-line-strong bg-main px-2.5 py-1.5 font-mono text-[12px] text-ink"
                />
                <button
                  type="button"
                  title="删除 Header"
                  onClick={() => props.setHeaderPairs((prev) => prev.filter((_, i) => i !== idx))}
                  className="press-icon rounded-lg p-1.5 text-ink-muted hover:bg-status-error/10 hover:text-status-error-ink"
                >
                  <Trash2 className="size-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div>
        <label className="mb-1.5 block text-[12.5px] font-medium text-ink">
          独立网络出口（物理禁止复用任何 Muse 账号代理）
        </label>
        <div className="grid grid-cols-3 gap-2">
          {PROXY_MODE_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => props.setOrchProxyMode(opt.id)}
              className={cn(
                'press rounded-xl border px-3 py-2 text-[12px] font-medium',
                props.orchProxyMode === opt.id
                  ? 'border-accent-500 bg-accent-50/70 text-ink'
                  : 'border-line bg-main text-ink-secondary hover:text-ink'
              )}
            >
              {opt.label}
            </button>
          ))}
        </div>
        {props.orchProxyMode === 'custom' && (
          <input
            value={props.orchCustomProxy}
            onChange={(e) => props.setOrchCustomProxy(e.target.value)}
            placeholder="http://127.0.0.1:7890 或 socks5h://..."
            className="mt-2 w-full rounded-xl border border-line-strong bg-main px-3 py-2 font-mono text-[12.5px] text-ink"
          />
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <button
          type="button"
          disabled={props.testingOrch}
          onClick={props.onTest}
          className="press inline-flex items-center gap-1.5 rounded-xl border border-line-strong bg-main px-3.5 py-2 text-[12.5px] font-medium text-ink hover:bg-hover disabled:opacity-50"
        >
          <Zap className="size-3.5 text-accent-500" />
          {props.testingOrch ? '正在探测连接…' : '测试连接（回显实发 UA）'}
        </button>

        <button
          type="button"
          disabled={props.savingOrch}
          onClick={props.onSave}
          className="press inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-4 py-2 text-[12.5px] font-medium text-accent-fg hover:bg-accent-700 disabled:opacity-50"
        >
          <Save className="size-3.5" />
          {props.savingOrch ? '保存中…' : '保存协调者配置'}
        </button>
      </div>

      {props.testResult && (
        <div
          className={cn(
            'rounded-xl border p-3 font-mono text-[11.5px]',
            props.testResult.ok
              ? 'border-status-online/30 bg-status-online/10 text-status-online-ink'
              : 'border-status-error/30 bg-status-error/10 text-status-error-ink'
          )}
        >
          <div className="font-sans text-[12.5px] font-semibold">
            {props.testResult.ok ? '连接成功' : '连接失败'} · HTTP{' '}
            {props.testResult.statusCode ?? '--'} · {props.testResult.latencyMs}ms
          </div>
          <div className="mt-1">Endpoint: {props.testResult.endpoint}</div>
          <div>Sent User-Agent: {props.testResult.sentUserAgent || '(empty)'}</div>
          {props.testResult.modelReply && (
            <div className="mt-1 text-ink">Model Reply: {props.testResult.modelReply}</div>
          )}
          {props.testResult.error && <div className="mt-1">Error: {props.testResult.error}</div>}
        </div>
      )}
    </div>
  )
}

export function OrchestratorSettingsTab() {
  const orchestrator = useAppStore((s) => s.settings.orchestrator)
  const updateOrchestratorConfig = useAppStore((s) => s.updateOrchestratorConfig)
  const pushToast = useAppStore((s) => s.pushToast)

  const [baseUrl, setBaseUrl] = useState(orchestrator.baseUrl)
  const [apiKeyInput, setApiKeyInput] = useState('')
  const [model, setModel] = useState(orchestrator.model)
  const [availableModels, setAvailableModels] = useState<string[]>([])
  const [fetchingModels, setFetchingModels] = useState(false)
  const [temperature, setTemperature] = useState(orchestrator.temperature)
  const [maxTokens, setMaxTokens] = useState(orchestrator.maxTokens)
  const [toolCallMode, setToolCallMode] = useState<OrchestratorToolCallMode>(
    orchestrator.toolCallMode
  )
  const [customUserAgent, setCustomUserAgent] = useState(orchestrator.customUserAgent)
  const [headerPairs, setHeaderPairs] = useState<HeaderPair[]>(() =>
    recordToPairs(orchestrator.customHeaders)
  )
  const [orchProxyMode, setOrchProxyMode] = useState<OrchestratorProxyMode>(orchestrator.proxyMode)
  const [orchCustomProxy, setOrchCustomProxy] = useState(orchestrator.customProxyUrl ?? '')
  const [savingOrch, setSavingOrch] = useState(false)
  const [testingOrch, setTestingOrch] = useState(false)
  const [testResult, setTestResult] = useState<OrchestratorTestResult | null>(null)

  useEffect(() => {
    setBaseUrl(orchestrator.baseUrl)
    setModel(orchestrator.model)
    setTemperature(orchestrator.temperature)
    setMaxTokens(orchestrator.maxTokens)
    setToolCallMode(orchestrator.toolCallMode)
    setCustomUserAgent(orchestrator.customUserAgent)
    setHeaderPairs(recordToPairs(orchestrator.customHeaders))
    setOrchProxyMode(orchestrator.proxyMode)
    setOrchCustomProxy(orchestrator.customProxyUrl ?? '')
  }, [orchestrator])

  const buildOrchDraft = () => ({
    baseUrl: baseUrl.trim(),
    model: model.trim(),
    temperature: Number(temperature),
    maxTokens: Number(maxTokens),
    toolCallMode,
    customUserAgent: customUserAgent.trim(),
    customHeaders: pairsToRecord(headerPairs),
    proxyMode: orchProxyMode,
    customProxyUrl: orchProxyMode === 'custom' ? orchCustomProxy.trim() || undefined : undefined,
    apiKey: apiKeyInput.trim() || undefined
  })

  const handleSaveOrch = async () => {
    setSavingOrch(true)
    try {
      await updateOrchestratorConfig(buildOrchDraft())
      setApiKeyInput('')
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '保存协调者配置失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setSavingOrch(false)
    }
  }

  const handleTestOrch = async () => {
    const api = getMuseIsleApi()
    if (!api) return
    setTestingOrch(true)
    setTestResult(null)
    try {
      setTestResult(await api.orchestrator.testConnection(buildOrchDraft()))
    } catch (err) {
      setTestResult({
        ok: false,
        endpoint: baseUrl,
        sentUserAgent: customUserAgent,
        latencyMs: 0,
        error: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setTestingOrch(false)
    }
  }

  const handleFetchModels = async () => {
    const api = getMuseIsleApi()
    if (!api) return
    setFetchingModels(true)
    try {
      const list = await api.orchestrator.listModels(buildOrchDraft())
      setAvailableModels(list)
      pushToast({ tone: 'success', title: `已拉取 ${list.length} 个可用模型` })
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '拉取模型列表失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setFetchingModels(false)
    }
  }

  return (
    <>
      <div>
        <h2 className="text-[16px] font-semibold text-ink">
          内置协调者模型（仅 OpenAI `/chat/completions`）
        </h2>
        <p className="mt-1 text-[12.5px] text-ink-muted">
          兼容 OpenAI 官方、DeepSeek、OpenRouter 及各类 OneAPI / NewAPI 网关。API Key
          加密保存在本机，不落明文。
        </p>
      </div>

      <OrchestratorBasicCard
        baseUrl={baseUrl}
        setBaseUrl={setBaseUrl}
        apiKeyInput={apiKeyInput}
        setApiKeyInput={setApiKeyInput}
        hasApiKey={Boolean(orchestrator.hasApiKey)}
        model={model}
        setModel={setModel}
        availableModels={availableModels}
        fetchingModels={fetchingModels}
        onFetchModels={() => void handleFetchModels()}
        temperature={temperature}
        setTemperature={setTemperature}
        maxTokens={maxTokens}
        setMaxTokens={setMaxTokens}
        toolCallMode={toolCallMode}
        setToolCallMode={setToolCallMode}
      />

      <OrchestratorAdvancedCard
        customUserAgent={customUserAgent}
        setCustomUserAgent={setCustomUserAgent}
        headerPairs={headerPairs}
        setHeaderPairs={setHeaderPairs}
        orchProxyMode={orchProxyMode}
        setOrchProxyMode={setOrchProxyMode}
        orchCustomProxy={orchCustomProxy}
        setOrchCustomProxy={setOrchCustomProxy}
        testingOrch={testingOrch}
        savingOrch={savingOrch}
        testResult={testResult}
        onTest={() => void handleTestOrch()}
        onSave={() => void handleSaveOrch()}
      />
    </>
  )
}
