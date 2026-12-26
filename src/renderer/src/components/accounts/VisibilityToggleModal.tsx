/**
 * Confirmation modal for switching a Muse account between team and standalone visibility.
 *
 * Responsibility: explain isolation effects, optionally erase history, and dispatch visibility updates
 * Features: account visibility isolation
 * Depends on: siteProviders, useAppStore
 */

import { useEffect, useState } from 'react'
import { AlertTriangle, Lock, ShieldCheck, Users, X } from 'lucide-react'
import { providerSupportsTeamMode } from '@shared/siteProviders'
import { cn } from '@/lib/cn'
import { useAppStore } from '@/store/useAppStore'

function StandaloneTransitionBody({
  eraseHistory,
  onChangeEraseHistory
}: {
  eraseHistory: boolean
  onChangeEraseHistory: (erase: boolean) => void
}) {
  return (
    <>
      <div className="rounded-xl border border-status-attention/30 bg-status-attention/10 p-3 text-[12px] text-status-attention-ink">
        <div className="flex items-start gap-2">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          <div className="space-y-1">
            <p className="font-semibold">切换后将立即在主进程执行五重硬隔离：</p>
            <ul className="list-disc space-y-0.5 pl-4">
              <li>从所有协作群聊成员列表中自动移出，群内 @ 无法触达；</li>
              <li>内置协调者与本地 MCP 对该账号彻底隐身（直调统一返回 Account not found）；</li>
              <li>移除页面内的 MuseBridge 协作脚本（不挂载协作预加载与适配器）；</li>
              <li>停止写入每日日记与 Muse 档案。</li>
            </ul>
          </div>
        </div>
      </div>

      <div className="space-y-2 pt-1">
        <p className="text-[12.5px] font-medium text-ink">
          如何处理该账号过去产生的记忆与日记记录？
        </p>

        <button
          type="button"
          onClick={() => onChangeEraseHistory(false)}
          className={cn(
            'press flex w-full items-start gap-2.5 rounded-xl border p-3 text-left transition-colors',
            !eraseHistory
              ? 'border-accent-500 bg-accent-50/60'
              : 'border-line bg-main hover:border-line-strong'
          )}
        >
          <span
            className={cn(
              'mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border',
              !eraseHistory ? 'border-accent-600 bg-accent-600' : 'border-line-strong'
            )}
          >
            {!eraseHistory && <span className="size-1.5 rounded-full bg-accent-fg" />}
          </span>
          <div>
            <div className="text-[12.5px] font-semibold text-ink">仅停止后续记录</div>
            <div className="text-[11.5px] text-ink-muted">
              保留此前已生成的历史日记文本，今后不再产生任何新记录。
            </div>
          </div>
        </button>

        <button
          type="button"
          onClick={() => onChangeEraseHistory(true)}
          className={cn(
            'press flex w-full items-start gap-2.5 rounded-xl border p-3 text-left transition-colors',
            eraseHistory
              ? 'border-status-error bg-status-error/10'
              : 'border-line bg-main hover:border-line-strong'
          )}
        >
          <span
            className={cn(
              'mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border',
              eraseHistory ? 'border-status-error bg-status-error' : 'border-line-strong'
            )}
          >
            {eraseHistory && <span className="size-1.5 rounded-full bg-white" />}
          </span>
          <div>
            <div className="text-[12.5px] font-semibold text-status-error-ink">
              同时擦除该账号在记忆与日记中的所有历史记录
            </div>
            <div className="text-[11.5px] text-ink-muted">
              立即删除该账号的 Muse 档案并清理日记中与其相关的所有历史条目（不可撤销）。
            </div>
          </div>
        </button>
      </div>
    </>
  )
}

function TeamTransitionNotice() {
  return (
    <div className="rounded-xl border border-line bg-main p-3.5 text-[12.5px] text-ink-secondary">
      <div className="flex items-start gap-2">
        <ShieldCheck className="mt-0.5 size-4 shrink-0 text-accent-500" />
        <div>
          转为协作团队后，该账号将继续保持独立的 Cookie 分区、1:1
          代理与冻结指纹，但会被纳入内置协调者、协作群聊与本地 MCP
          的可见名录，并按需加载轻量桥接器。
        </div>
      </div>
    </div>
  )
}

export function VisibilityToggleModal() {
  const visibilityModal = useAppStore((s) => s.visibilityModal)
  const closeVisibilityModal = useAppStore((s) => s.closeVisibilityModal)
  const accounts = useAppStore((s) => s.accounts)
  const updateAccount = useAppStore((s) => s.updateAccount)
  const pushToast = useAppStore((s) => s.pushToast)

  const [eraseHistory, setEraseHistory] = useState(false)
  const [submitting, setSubmitting] = useState(false)

  const account = accounts.find((a) => a.id === visibilityModal.accountId) ?? null
  const toStandalone = visibilityModal.targetVisibility === 'standalone'

  useEffect(() => {
    if (visibilityModal.open) {
      setEraseHistory(false)
      setSubmitting(false)
    }
  }, [visibilityModal.open])

  useEffect(() => {
    if (!visibilityModal.open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeVisibilityModal()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [visibilityModal.open, closeVisibilityModal])

  if (!visibilityModal.open || !account || !providerSupportsTeamMode(account)) return null

  const handleConfirm = async () => {
    setSubmitting(true)
    try {
      await updateAccount(account.id, {
        visibility: visibilityModal.targetVisibility,
        eraseHistoryOnStandalone: toStandalone ? eraseHistory : undefined
      })
      const detail = !toStandalone
        ? '现在协调者、群聊和本地 MCP 均可发现此账号'
        : eraseHistory
          ? '已移出全部群聊，并同步擦除历史记忆与日记记录'
          : '已移出全部群聊并停止后续记录，且移除桥接脚本'
      pushToast({
        tone: 'success',
        title: toStandalone
          ? `「${account.name}」已切换为独立不可见空间`
          : `「${account.name}」已加入协作团队`,
        detail
      })
      closeVisibilityModal()
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '切换可见性模式失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setSubmitting(false)
    }
  }

  const confirmButtonLabel = submitting
    ? '正在切换…'
    : toStandalone
      ? '确认切换为独立空间'
      : '确认加入协作团队'

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4 backdrop-blur-[3px] dark:bg-black/55"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) closeVisibilityModal()
      }}
    >
      <div className="animate-dialog-rise w-full max-w-[480px] overflow-hidden rounded-2xl border border-line-strong bg-surface shadow-dialog">
        <div className="flex items-center justify-between border-b border-line px-5 py-3.5">
          <div className="flex items-center gap-2">
            {toStandalone ? (
              <Lock className="size-4 text-[var(--color-standalone-ink)]" />
            ) : (
              <Users className="size-4 text-accent-500" />
            )}
            <h2 className="text-[15px] font-semibold text-ink">
              {toStandalone ? '切换为「🔒 独立不可见空间」' : '转为「👥 协作团队模式」'}
            </h2>
          </div>
          <button
            type="button"
            onClick={closeVisibilityModal}
            className="press-icon grid size-7 place-items-center rounded-lg text-ink-muted hover:bg-hover hover:text-ink"
          >
            <X className="size-4" />
          </button>
        </div>

        <div className="space-y-3.5 px-5 py-4 text-[13px] leading-relaxed text-ink-secondary">
          <p>
            目标账号：<strong className="font-semibold text-ink">{account.name}</strong>
          </p>
          {toStandalone ? (
            <StandaloneTransitionBody
              eraseHistory={eraseHistory}
              onChangeEraseHistory={setEraseHistory}
            />
          ) : (
            <TeamTransitionNotice />
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-line px-5 py-3">
          <button
            type="button"
            onClick={closeVisibilityModal}
            className="press rounded-xl border border-line-strong px-3.5 py-1.5 text-[12.5px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
          >
            取消
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={() => void handleConfirm()}
            className={cn(
              'press rounded-xl px-4 py-1.5 text-[12.5px] font-medium disabled:opacity-60',
              toStandalone && eraseHistory
                ? 'bg-status-error text-white hover:opacity-90'
                : 'bg-accent-600 text-accent-fg hover:bg-accent-700'
            )}
          >
            {confirmButtonLabel}
          </button>
        </div>
      </div>
    </div>
  )
}
