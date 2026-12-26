/**
 * Local MCP server settings tab (routing policy, approval mode, token rotation, and client snippets).
 *
 * Responsibility: manage local loopback MCP server controls, rate/approval policies, Bearer token rotation, and client snippets
 * Features: local MCP server control, Claude Code & Codex config snippets, Bearer token management
 * Depends on: react, lucide-react, ipc, types, cn, ipcClient, useAppStore
 */

import { useEffect, useState } from 'react'
import { Check, Copy, KeyRound, RotateCcw, Save } from 'lucide-react'
import type { McpClientSnippets } from '@shared/ipc'
import type { McpApprovalMode, McpRoutingPolicy } from '@shared/types'
import { cn } from '@/lib/cn'
import { getMuseIsleApi } from '@/lib/ipcClient'
import { useAppStore } from '@/store/useAppStore'

const ROUTING_POLICY_OPTIONS: ReadonlyArray<{
  id: McpRoutingPolicy
  title: string
  desc: string
}> = [
  {
    id: 'both',
    title: '双模式（推荐默认）',
    desc: '同时暴露 delegate_task 与 send_to_muse，由调用方按需自选'
  },
  {
    id: 'orchestrator_only',
    title: '仅经协调者',
    desc: '仅暴露 delegate_task，统一经内置协调者统筹审核'
  },
  {
    id: 'direct_only',
    title: '仅直连 Muse',
    desc: '仅暴露 send_to_muse，零协调模型额外开销'
  }
]

function McpPolicyCard(props: {
  routingPolicy: McpRoutingPolicy
  setRoutingPolicy: (v: McpRoutingPolicy) => void
  approvalMode: McpApprovalMode
  setApprovalMode: (v: McpApprovalMode) => void
  mcpPort: number
  setMcpPort: (v: number) => void
  cooldownSec: number
  setCooldownSec: (v: number) => void
  maxTasksPerHour: number
  setMaxTasksPerHour: (v: number) => void
  tokenPreview?: string
  token?: string
  copiedKey: string | null
  mcpBusy: boolean
  onCopy: (key: string, text: string) => void
  onRotateToken: () => void
  onSave: () => void
}) {
  return (
    <div className="space-y-4 rounded-2xl border border-line bg-surface p-5 shadow-card">
      <div>
        <label className="mb-1.5 block text-[12.5px] font-semibold text-ink">
          MCP 路由策略（三档可配）
        </label>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          {ROUTING_POLICY_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => props.setRoutingPolicy(opt.id)}
              className={cn(
                'press rounded-xl border p-3 text-left transition-colors',
                props.routingPolicy === opt.id
                  ? 'border-accent-500 bg-accent-50/70'
                  : 'border-line bg-main hover:border-line-strong'
              )}
            >
              <div className="text-[12.5px] font-semibold text-ink">{opt.title}</div>
              <div className="mt-1 text-[11px] leading-4 text-ink-muted">{opt.desc}</div>
            </button>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div>
          <label className="mb-1 block text-[12.5px] font-medium text-ink">桌面审批模式</label>
          <select
            value={props.approvalMode}
            onChange={(e) => props.setApprovalMode(e.target.value as McpApprovalMode)}
            className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 text-[12.5px] text-ink"
          >
            <option value="prompt_every_write">每次写入派发均弹窗审批（安全默认）</option>
            <option value="allow_authorized">允许持有效 Token 客户端免批执行</option>
            <option value="read_only">仅只读模式（禁用外部派发）</option>
          </select>
        </div>

        <div>
          <label className="mb-1 block text-[12.5px] font-medium text-ink">
            本机监听端口 (127.0.0.1)
          </label>
          <input
            type="number"
            min={1024}
            max={65535}
            value={props.mcpPort}
            onChange={(e) => props.setMcpPort(Number(e.target.value))}
            className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 font-mono text-[12.5px] text-ink"
          />
        </div>

        <div>
          <label className="mb-1 block text-[12.5px] font-medium text-ink">
            单账号最小派发冷却 (秒)
          </label>
          <input
            type="number"
            min={1}
            value={props.cooldownSec}
            onChange={(e) => props.setCooldownSec(Number(e.target.value))}
            className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 text-[12.5px] text-ink"
          />
        </div>

        <div>
          <label className="mb-1 block text-[12.5px] font-medium text-ink">
            单账号每小时最高派发次数
          </label>
          <input
            type="number"
            min={1}
            value={props.maxTasksPerHour}
            onChange={(e) => props.setMaxTasksPerHour(Number(e.target.value))}
            className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 text-[12.5px] text-ink"
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-main px-3.5 py-2.5">
        <div className="flex items-center gap-2 text-[12.5px]">
          <KeyRound className="size-4 text-accent-500" />
          <span className="font-medium text-ink">Bearer Token:</span>
          <code className="font-mono text-[12px] text-ink-secondary">
            {props.tokenPreview || '已加密保存'}
          </code>
        </div>
        <div className="flex items-center gap-1.5">
          {props.token && (
            <button
              type="button"
              onClick={() => props.onCopy('token', props.token!)}
              className="press inline-flex items-center gap-1 rounded-lg border border-line-strong bg-surface px-2.5 py-1 text-[11.5px] text-ink hover:bg-hover"
            >
              {props.copiedKey === 'token' ? (
                <Check className="size-3 text-status-online-ink" />
              ) : (
                <Copy className="size-3" />
              )}
              复制 Token
            </button>
          )}
          <button
            type="button"
            disabled={props.mcpBusy}
            onClick={props.onRotateToken}
            className="press inline-flex items-center gap-1 rounded-lg border border-line-strong bg-surface px-2.5 py-1 text-[11.5px] text-ink hover:bg-hover"
          >
            <RotateCcw className="size-3" />
            轮换 Token
          </button>
        </div>
      </div>

      <div className="flex justify-end">
        <button
          type="button"
          disabled={props.mcpBusy}
          onClick={props.onSave}
          className="press inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-4 py-1.5 text-[12.5px] font-medium text-accent-fg hover:bg-accent-700"
        >
          <Save className="size-3.5" />
          保存 MCP 策略
        </button>
      </div>
    </div>
  )
}

function McpClientSnippetsGrid(props: {
  snippets: McpClientSnippets
  copiedKey: string | null
  onCopy: (key: string, text: string) => void
}) {
  const { snippets, copiedKey, onCopy } = props
  const items = [
    { key: 'claude', title: 'Claude Code 配置片段', code: snippets.claudeCode },
    { key: 'codex', title: 'Codex 配置片段', code: snippets.codex }
  ]
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      {items.map((item) => (
        <div key={item.key} className="rounded-2xl border border-line bg-surface p-4 shadow-card">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-[13px] font-semibold text-ink">{item.title}</span>
            <button
              type="button"
              onClick={() => onCopy(item.key, item.code)}
              className="press inline-flex items-center gap-1 rounded-lg border border-line-strong bg-main px-2.5 py-1 text-[11.5px] text-ink hover:bg-hover"
            >
              {copiedKey === item.key ? (
                <Check className="size-3 text-status-online-ink" />
              ) : (
                <Copy className="size-3" />
              )}
              一键复制
            </button>
          </div>
          <pre className="max-h-48 overflow-auto rounded-xl bg-main p-3 font-mono text-[11px] leading-5 text-ink-secondary">
            {item.code}
          </pre>
        </div>
      ))}
    </div>
  )
}

export function McpSettingsTab({ active }: { active: boolean }) {
  const mcpSettings = useAppStore((s) => s.settings.mcp)
  const mcpStatus = useAppStore((s) => s.mcpStatus)
  const updateAppSettings = useAppStore((s) => s.updateAppSettings)
  const toggleMcpServer = useAppStore((s) => s.toggleMcpServer)
  const refreshMcpStatus = useAppStore((s) => s.refreshMcpStatus)
  const pushToast = useAppStore((s) => s.pushToast)

  const [mcpPort, setMcpPort] = useState(mcpSettings.port)
  const [routingPolicy, setRoutingPolicy] = useState<McpRoutingPolicy>(mcpSettings.routingPolicy)
  const [approvalMode, setApprovalMode] = useState<McpApprovalMode>(mcpSettings.approvalMode)
  const [cooldownSec, setCooldownSec] = useState(mcpSettings.cooldownSec)
  const [maxTasksPerHour, setMaxTasksPerHour] = useState(mcpSettings.maxTasksPerHour)
  const [snippets, setSnippets] = useState<McpClientSnippets | null>(null)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [mcpBusy, setMcpBusy] = useState(false)

  useEffect(() => {
    setMcpPort(mcpSettings.port)
    setRoutingPolicy(mcpSettings.routingPolicy)
    setApprovalMode(mcpSettings.approvalMode)
    setCooldownSec(mcpSettings.cooldownSec)
    setMaxTasksPerHour(mcpSettings.maxTasksPerHour)
  }, [mcpSettings])

  useEffect(() => {
    if (!active) return
    const api = getMuseIsleApi()
    if (!api) return
    void api.mcp
      .getClientSnippets()
      .then((res) => setSnippets(res))
      .catch(() => undefined)
  }, [active, mcpStatus.port, mcpStatus.tokenPreview, mcpStatus.running])

  const handleSaveMcpSettings = async () => {
    const api = getMuseIsleApi()
    if (!api) return
    setMcpBusy(true)
    try {
      const updated = await api.mcp.updateSettings({
        port: Number(mcpPort),
        routingPolicy,
        approvalMode,
        cooldownSec: Number(cooldownSec),
        maxTasksPerHour: Number(maxTasksPerHour)
      })
      await updateAppSettings({ mcp: updated })
      await refreshMcpStatus()
      const freshSnippets = await api.mcp.getClientSnippets().catch(() => null)
      if (freshSnippets) setSnippets(freshSnippets)
      pushToast({ tone: 'success', title: '本地 MCP 策略已更新' })
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '保存 MCP 配置失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setMcpBusy(false)
    }
  }

  const handleRotateToken = async () => {
    const api = getMuseIsleApi()
    if (!api) return
    setMcpBusy(true)
    try {
      await api.mcp.rotateToken()
      await refreshMcpStatus()
      const freshSnippets = await api.mcp.getClientSnippets().catch(() => null)
      if (freshSnippets) setSnippets(freshSnippets)
      pushToast({ tone: 'success', title: 'Bearer Token 已轮换，请同步更新外部客户端配置' })
    } finally {
      setMcpBusy(false)
    }
  }

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedKey(key)
      setTimeout(() => setCopiedKey(null), 1800)
    } catch {
      pushToast({ tone: 'error', title: '复制失败，请手动选中复制' })
    }
  }

  return (
    <>
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-[16px] font-semibold text-ink">
            本地 MCP 服务（对接 Claude Code / Codex）
          </h2>
          <p className="mt-1 text-[12.5px] text-ink-muted">
            仅监听本机回环 <code className="font-mono">127.0.0.1</code>，支持 Bearer Token
            鉴权、桌面审批弹窗与单号防刷封限流。独立空间账号对 MCP 彻底隐身。
          </p>
        </div>

        <button
          type="button"
          disabled={mcpBusy}
          onClick={() => void toggleMcpServer(!mcpStatus.running)}
          className={cn(
            'press shrink-0 rounded-xl px-4 py-2 text-[12.5px] font-semibold text-white',
            mcpStatus.running
              ? 'bg-status-error hover:opacity-90'
              : 'bg-status-online hover:opacity-90'
          )}
        >
          {mcpStatus.running ? '停止 MCP 服务' : '启动 MCP 服务'}
        </button>
      </div>

      <McpPolicyCard
        routingPolicy={routingPolicy}
        setRoutingPolicy={setRoutingPolicy}
        approvalMode={approvalMode}
        setApprovalMode={setApprovalMode}
        mcpPort={mcpPort}
        setMcpPort={setMcpPort}
        cooldownSec={cooldownSec}
        setCooldownSec={setCooldownSec}
        maxTasksPerHour={maxTasksPerHour}
        setMaxTasksPerHour={setMaxTasksPerHour}
        tokenPreview={mcpStatus.tokenPreview}
        token={snippets?.token}
        copiedKey={copiedKey}
        mcpBusy={mcpBusy}
        onCopy={(k, t) => void copyText(k, t)}
        onRotateToken={() => void handleRotateToken()}
        onSave={() => void handleSaveMcpSettings()}
      />

      {snippets && (
        <McpClientSnippetsGrid
          snippets={snippets}
          copiedKey={copiedKey}
          onCopy={(k, t) => void copyText(k, t)}
        />
      )}
    </>
  )
}
