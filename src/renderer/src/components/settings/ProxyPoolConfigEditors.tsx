/**
 * Proxy pool create and active-pool config/subscription-sync editor forms.
 *
 * Responsibility: render inline pool creation and active pool editing, one-click subscription sync, and delete confirmation
 * Features: create proxy pool, edit pool subscription URL & auto-failover, one-click sync, delete pool confirmation
 * Depends on: react, lucide-react, types, cn, useAppStore
 */

import { useEffect, useState } from 'react'
import { Plus, RefreshCw, Save, Trash2 } from 'lucide-react'
import type { ProxyPool } from '@shared/types'
import { cn } from '@/lib/cn'
import { useAppStore } from '@/store/useAppStore'

export function CreateProxyPoolForm(props: {
  onCreated: (poolId: string) => void
  onCancel: () => void
}) {
  const createProxyPool = useAppStore((s) => s.createProxyPool)
  const pushToast = useAppStore((s) => s.pushToast)
  const [name, setName] = useState('')
  const [note, setNote] = useState('')
  const [subUrl, setSubUrl] = useState('')
  const [autoFailover, setAutoFailover] = useState(false)
  const [saving, setSaving] = useState(false)

  const handleSubmit = async () => {
    const trimmedName = name.trim()
    if (!trimmedName) {
      pushToast({ tone: 'warning', title: '请输入代理池名称' })
      return
    }
    setSaving(true)
    try {
      const created = await createProxyPool({
        name: trimmedName,
        note: note.trim() || undefined,
        subscriptionUrl: subUrl.trim() || undefined,
        autoFailover
      })
      if (created) props.onCreated(created.id)
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '新建代理池失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="space-y-2.5 rounded-xl border border-accent-500/30 bg-main p-3.5">
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <div>
          <label className="mb-1 block text-[11.5px] font-medium text-ink">
            代理池名称 <span className="text-status-error-ink">*</span>
          </label>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="例如：日本住宅 / 主力机场 / 备用 OpenVPN"
            className="w-full rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 text-[12px] text-ink placeholder:text-ink-faint focus:border-accent-500"
          />
        </div>
        <div>
          <label className="mb-1 block text-[11.5px] font-medium text-ink">备注（可选）</label>
          <input
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="例如：仅给主力协作账号使用"
            className="w-full rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 text-[12px] text-ink placeholder:text-ink-faint focus:border-accent-500"
          />
        </div>
      </div>

      <div>
        <label className="mb-1 block text-[11.5px] font-medium text-ink">
          绑定订阅链接（可选 · 直接保存在本地 proxy-pools.json，可随时查看修改）
        </label>
        <input
          value={subUrl}
          onChange={(e) => setSubUrl(e.target.value)}
          placeholder="https://example.com/sub.yaml（留空则仅手动导入节点）"
          className="w-full rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 font-mono text-[11.5px] text-ink placeholder:text-ink-faint focus:border-accent-500"
        />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
        <label className="flex cursor-pointer items-center gap-2 text-[11.5px] text-ink-secondary">
          <input
            type="checkbox"
            checked={autoFailover}
            onChange={(e) => setAutoFailover(e.target.checked)}
            className="accent-accent-600"
          />
          故障或送中时，自动切换本池下一个未送中节点（可选，默认关闭）
        </label>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={props.onCancel}
            className="press rounded-lg border border-line-strong bg-surface px-3 py-1 text-[11.5px] text-ink-secondary hover:bg-hover"
          >
            取消
          </button>
          <button
            type="button"
            disabled={saving || !name.trim()}
            onClick={() => void handleSubmit()}
            className="press inline-flex items-center gap-1 rounded-lg bg-accent-600 px-3 py-1 text-[11.5px] font-medium text-accent-fg hover:bg-accent-700 disabled:opacity-45"
          >
            <Plus className="size-3.5" />
            {saving ? '创建中…' : '确认创建'}
          </button>
        </div>
      </div>
    </div>
  )
}

interface PoolDraft {
  name: string
  note: string
  subUrl: string
  fetchProxy: string
  autoFailover: boolean
}

function poolToDraft(pool: ProxyPool): PoolDraft {
  return {
    name: pool.name,
    note: pool.note ?? '',
    subUrl: pool.subscriptionUrl ?? '',
    fetchProxy: pool.subscriptionFetchProxy ?? '',
    autoFailover: Boolean(pool.autoFailover)
  }
}

function hasPoolDraftChanges(pool: ProxyPool, draft: PoolDraft): boolean {
  return (
    draft.subUrl.trim() !== (pool.subscriptionUrl ?? '') ||
    draft.fetchProxy.trim() !== (pool.subscriptionFetchProxy ?? '') ||
    draft.name.trim() !== pool.name ||
    draft.note.trim() !== (pool.note ?? '') ||
    draft.autoFailover !== Boolean(pool.autoFailover)
  )
}

function PoolDeleteConfirmBanner(props: {
  poolName: string
  slotCount: number
  onDelete: (deleteSlots: boolean) => void
  onCancel: () => void
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-status-error/35 bg-status-error/8 px-3 py-2 text-[11.5px]">
      <span className="font-medium text-status-error-ink">
        确认删除「{props.poolName}」（含 {props.slotCount} 个节点）？
      </span>
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => props.onDelete(false)}
          className="press rounded-md border border-line-strong bg-surface px-2.5 py-1 text-[11px] font-medium text-ink hover:bg-hover"
        >
          仅删除池（节点移回默认池）
        </button>
        <button
          type="button"
          onClick={() => props.onDelete(true)}
          className="press rounded-md bg-status-error px-2.5 py-1 text-[11px] font-medium text-white hover:opacity-90"
        >
          删除池并清空池内节点
        </button>
        <button
          type="button"
          onClick={props.onCancel}
          className="press rounded-md px-2 py-1 text-[11px] text-ink-muted hover:text-ink"
        >
          取消
        </button>
      </div>
    </div>
  )
}

function PoolEditorFields(props: {
  pool: ProxyPool
  draft: PoolDraft
  onChange: <K extends keyof PoolDraft>(key: K, value: PoolDraft[K]) => void
}) {
  const { pool, draft, onChange } = props
  return (
    <>
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <div>
          <label className="mb-1 block text-[11px] font-medium text-ink-secondary">
            代理池名称{pool.isDefault ? '（默认内置池，不可删除但可改名）' : ''}
          </label>
          <input
            value={draft.name}
            onChange={(e) => onChange('name', e.target.value)}
            className="w-full rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 text-[12px] text-ink focus:border-accent-500"
          />
        </div>
        <div>
          <label className="mb-1 block text-[11px] font-medium text-ink-secondary">
            备注（可选）
          </label>
          <input
            value={draft.note}
            onChange={(e) => onChange('note', e.target.value)}
            placeholder="例如：JP 专线 / 仅限低频号"
            className="w-full rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 text-[12px] text-ink placeholder:text-ink-faint focus:border-accent-500"
          />
        </div>
      </div>

      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
        <div className="sm:col-span-2">
          <label className="mb-1 block text-[11px] font-medium text-ink-secondary">
            绑定的订阅链接（明文保存于本地 proxy-pools.json，可随时修改后点击刷新）
          </label>
          <input
            value={draft.subUrl}
            onChange={(e) => onChange('subUrl', e.target.value)}
            placeholder="https://example.com/sub.yaml（留空表示不绑定订阅）"
            className="w-full rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 font-mono text-[11.5px] text-ink placeholder:text-ink-faint focus:border-accent-500"
          />
        </div>
        <div>
          <label className="mb-1 block text-[11px] font-medium text-ink-secondary">
            拉取订阅代理（可选）
          </label>
          <input
            value={draft.fetchProxy}
            onChange={(e) => onChange('fetchProxy', e.target.value)}
            placeholder="留空自动直连/DoH/系统代理"
            className="w-full rounded-lg border border-line-strong bg-surface px-2.5 py-1.5 font-mono text-[11.5px] text-ink placeholder:text-ink-faint focus:border-accent-500"
          />
        </div>
      </div>

      <label className="flex cursor-pointer items-start gap-2 text-[12px] text-ink-secondary">
        <input
          type="checkbox"
          checked={draft.autoFailover}
          onChange={(e) => onChange('autoFailover', e.target.checked)}
          className="mt-0.5 accent-accent-600"
        />
        <span>
          <strong className="font-medium text-ink">
            节点不可用或送中时，自动切换本池下一个未送中节点（可选）
          </strong>
          <span className="block text-[11px] text-ink-muted">
            默认关闭。开启后，本池内的账号遇到启动失败、使用途中节点无响应、核心隧道异常或送中拦截时，会自动尝试同池其他未送中健康节点；若全池无可用节点，账号仍绑定原节点并保持断网，不会改走本机网络。
          </span>
        </span>
      </label>
    </>
  )
}

export interface PoolSyncOptions {
  probeAfterSync: boolean
  pruneUnboundRemoved: boolean
}

function ActivePoolActionsBar(props: {
  isDefault: boolean
  confirmDelete: boolean
  saving: boolean
  syncing: boolean
  canSync: boolean
  syncOptions: PoolSyncOptions
  onSyncOptionsChange: (options: PoolSyncOptions) => void
  onRequestDelete: () => void
  onSave: () => void
  onSync: () => void
}) {
  const { syncOptions, onSyncOptionsChange } = props
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2.5">
      <div className="flex flex-wrap items-center gap-3 text-[11.5px] text-ink-secondary">
        <label className="flex cursor-pointer items-center gap-1.5">
          <input
            type="checkbox"
            checked={syncOptions.probeAfterSync}
            onChange={(e) =>
              onSyncOptionsChange({ ...syncOptions, probeAfterSync: e.target.checked })
            }
            className="accent-accent-600"
          />
          刷新后探活 + 送中检测
        </label>
        <label className="flex cursor-pointer items-center gap-1.5">
          <input
            type="checkbox"
            checked={syncOptions.pruneUnboundRemoved}
            onChange={(e) =>
              onSyncOptionsChange({ ...syncOptions, pruneUnboundRemoved: e.target.checked })
            }
            className="accent-accent-600"
          />
          清理订阅中已移除的未绑定节点
        </label>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {!props.isDefault && !props.confirmDelete && (
          <button
            type="button"
            onClick={props.onRequestDelete}
            className="press inline-flex items-center gap-1 rounded-lg border border-status-error/30 bg-status-error/8 px-2.5 py-1.5 text-[11.5px] font-medium text-status-error-ink hover:bg-status-error/15"
          >
            <Trash2 className="size-3.5" />
            删除代理池
          </button>
        )}
        <button
          type="button"
          disabled={props.saving}
          onClick={props.onSave}
          className="press inline-flex items-center gap-1 rounded-lg border border-line-strong bg-surface px-3 py-1.5 text-[11.5px] font-medium text-ink hover:bg-hover disabled:opacity-50"
        >
          <Save className="size-3.5" />
          {props.saving ? '保存中…' : '保存池配置'}
        </button>
        <button
          type="button"
          disabled={props.syncing || !props.canSync}
          onClick={props.onSync}
          className="press inline-flex items-center gap-1.5 rounded-lg bg-accent-600 px-3 py-1.5 text-[11.5px] font-medium text-accent-fg hover:bg-accent-700 disabled:opacity-45"
        >
          <RefreshCw className={cn('size-3.5', props.syncing && 'animate-spin')} />
          {props.syncing ? '刷新订阅中…' : '一键刷新订阅'}
        </button>
      </div>
    </div>
  )
}

export function ActivePoolConfigEditor(props: {
  pool: ProxyPool
  slotCount: number
  syncing: boolean
  syncOptions: PoolSyncOptions
  onSyncingChange: (poolId: string, syncing: boolean) => void
  onSyncOptionsChange: (options: PoolSyncOptions) => void
  onDeleted: () => void
}) {
  const { pool, syncOptions, onSyncingChange, onSyncOptionsChange } = props
  const updateProxyPool = useAppStore((s) => s.updateProxyPool)
  const deleteProxyPool = useAppStore((s) => s.deleteProxyPool)
  const syncProxyPool = useAppStore((s) => s.syncProxyPool)
  const pushToast = useAppStore((s) => s.pushToast)

  const [draft, setDraft] = useState<PoolDraft>(() => poolToDraft(pool))
  const [saving, setSaving] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)

  useEffect(() => {
    setConfirmDelete(false)
    setDraft(poolToDraft(pool))
  }, [pool])

  const patchDraft = <K extends keyof PoolDraft>(key: K, value: PoolDraft[K]) => {
    setDraft((prev) => ({ ...prev, [key]: value }))
  }

  const handleSave = async () => {
    if (!draft.name.trim()) {
      pushToast({ tone: 'warning', title: '代理池名称不能为空' })
      return
    }
    setSaving(true)
    try {
      await updateProxyPool(pool.id, {
        name: draft.name.trim(),
        note: draft.note.trim(),
        subscriptionUrl: draft.subUrl.trim() || null,
        subscriptionFetchProxy: draft.fetchProxy.trim(),
        autoFailover: draft.autoFailover
      })
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '保存代理池配置失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setSaving(false)
    }
  }

  const handleSync = async () => {
    const trimmedUrl = draft.subUrl.trim()
    if (!trimmedUrl) {
      pushToast({ tone: 'warning', title: '请先为该代理池填写订阅链接' })
      return
    }
    onSyncingChange(pool.id, true)
    try {
      if (hasPoolDraftChanges(pool, draft)) {
        await updateProxyPool(pool.id, {
          name: draft.name.trim() || pool.name,
          note: draft.note.trim(),
          subscriptionUrl: trimmedUrl,
          subscriptionFetchProxy: draft.fetchProxy.trim(),
          autoFailover: draft.autoFailover
        })
      }
      await syncProxyPool(pool.id, { ...syncOptions, checkCnLeak: true })
    } catch (err) {
      pushToast({
        tone: 'error',
        title: `刷新代理池「${pool.name}」失败`,
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      onSyncingChange(pool.id, false)
    }
  }

  const handleDelete = async (deleteSlots: boolean) => {
    try {
      await deleteProxyPool(pool.id, { deleteSlots })
      setConfirmDelete(false)
      props.onDeleted()
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '删除代理池失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    }
  }

  return (
    <div className="space-y-3 rounded-xl border border-line bg-main p-3.5">
      <PoolEditorFields pool={pool} draft={draft} onChange={patchDraft} />

      {(pool.lastSyncedAt || pool.lastSyncError) && (
        <div className="flex flex-wrap items-center gap-2 text-[11px]">
          {pool.lastSyncedAt && (
            <span className="text-ink-muted">
              上次刷新：{new Date(pool.lastSyncedAt).toLocaleString()}
              {pool.lastSyncSummary ? ` · ${pool.lastSyncSummary}` : ''}
            </span>
          )}
          {pool.lastSyncError && (
            <span className="text-status-error-ink">上次错误：{pool.lastSyncError}</span>
          )}
        </div>
      )}

      <ActivePoolActionsBar
        isDefault={Boolean(pool.isDefault)}
        confirmDelete={confirmDelete}
        saving={saving}
        syncing={props.syncing}
        canSync={Boolean(draft.subUrl.trim())}
        syncOptions={syncOptions}
        onSyncOptionsChange={onSyncOptionsChange}
        onRequestDelete={() => setConfirmDelete(true)}
        onSave={() => void handleSave()}
        onSync={() => void handleSync()}
      />

      {!pool.isDefault && confirmDelete && (
        <PoolDeleteConfirmBanner
          poolName={pool.name}
          slotCount={props.slotCount}
          onDelete={(deleteSlots) => void handleDelete(deleteSlots)}
          onCancel={() => setConfirmDelete(false)}
        />
      )}
    </div>
  )
}
