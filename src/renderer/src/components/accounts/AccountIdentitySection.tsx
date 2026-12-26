/**
 * Platform selector, account name/role fields, and visibility mode picker for AccountModal.
 *
 * Responsibility: render target platform choice, name/role note inputs, and team vs standalone visibility options
 * Features: multi-platform account setup, account visibility isolation
 * Depends on: siteProviders, BrandIcons
 */

import { Lock, Sparkles, Users } from 'lucide-react'
import { SITE_PROVIDER_IDS, SITE_PROVIDERS, type SiteProviderSpec } from '@shared/siteProviders'
import type { AccountProvider, AccountVisibility } from '@shared/types'
import { ProviderIcon } from '@/components/common/BrandIcons'
import { cn } from '@/lib/cn'

const ROLE_NOTE_EXAMPLES = [
  '负责代码审查、架构拆解与边界条件核查',
  '负责论文检索、技术资料调研与竞品分析',
  '负责文案润色、文档撰写与周报总结',
  '个人日常私事与独立实验（不参与协作）'
]

function PlatformSelectorField(props: {
  isEditing: boolean
  effectiveProvider: AccountProvider
  providerSpec: SiteProviderSpec
  supportsTeamMode: boolean
  onSelectProvider: (pid: AccountProvider) => void
}) {
  return (
    <div>
      <label className="mb-1.5 block text-[12.5px] font-medium text-ink">目标平台</label>
      {props.isEditing ? (
        <div className="flex items-center justify-between gap-2 rounded-xl border border-line bg-sunken/70 px-3 py-2">
          <div className="flex items-center gap-2">
            <ProviderIcon provider={props.effectiveProvider} size={18} />
            <div>
              <div className="text-[12.5px] font-semibold text-ink">{props.providerSpec.name}</div>
              <div className="font-mono text-[11px] text-ink-muted">
                {props.providerSpec.displayHost}
              </div>
            </div>
          </div>
          <span className="rounded-md border border-line bg-surface px-2 py-0.5 text-[10.5px] text-ink-secondary">
            {props.supportsTeamMode ? '支持协作 / 独立隔离' : '独立隔离 · 不挂载协作脚本'}
          </span>
        </div>
      ) : (
        <div className="grid grid-cols-3 gap-2">
          {SITE_PROVIDER_IDS.map((pid) => {
            const spec = SITE_PROVIDERS[pid]
            const active = props.effectiveProvider === pid
            return (
              <button
                key={pid}
                type="button"
                onClick={() => props.onSelectProvider(pid)}
                className={cn(
                  'press flex flex-col items-start rounded-xl border px-2.5 py-2.5 text-left transition-colors',
                  active
                    ? 'border-accent-500 bg-accent-50/70'
                    : 'border-line bg-main hover:border-line-strong'
                )}
              >
                <div className="flex w-full items-center justify-between gap-1">
                  <ProviderIcon provider={pid} size={18} />
                  <span
                    className={cn(
                      'rounded px-1.5 py-0.5 text-[9.5px] font-medium leading-none',
                      spec.supportsTeamMode
                        ? 'bg-accent-500/12 text-accent-600'
                        : 'bg-sunken text-ink-muted'
                    )}
                  >
                    {spec.supportsTeamMode ? '协作/隔离' : '纯隔离'}
                  </span>
                </div>
                <div className="mt-1.5 text-[12.5px] font-semibold text-ink">{spec.name}</div>
                <div className="truncate font-mono text-[10.5px] text-ink-muted">
                  {spec.displayHost}
                </div>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

function VisibilityModeSection(props: {
  providerSpec: SiteProviderSpec
  supportsTeamMode: boolean
  visibility: AccountVisibility
  onVisibilityChange: (v: AccountVisibility) => void
}) {
  return (
    <div>
      <label className="mb-1.5 block text-[12.5px] font-medium text-ink">协作可见性模式</label>
      {props.supportsTeamMode ? (
        <div className="grid grid-cols-2 gap-2.5">
          <button
            type="button"
            onClick={() => props.onVisibilityChange('team')}
            className={cn(
              'press flex flex-col items-start rounded-xl border p-3 text-left transition-colors',
              props.visibility === 'team'
                ? 'border-accent-500 bg-accent-50/70'
                : 'border-line bg-main hover:border-line-strong'
            )}
          >
            <div className="flex items-center gap-1.5 text-[13px] font-semibold text-ink">
              <Users className="size-4 text-accent-500" />
              <span>👥 协作团队（默认）</span>
            </div>
            <p className="mt-1 text-[11.5px] leading-4 text-ink-secondary">
              可被内置协调者、协作群聊与本地 MCP 发现并按需派发任务。
            </p>
          </button>

          <button
            type="button"
            onClick={() => props.onVisibilityChange('standalone')}
            className={cn(
              'press flex flex-col items-start rounded-xl border p-3 text-left transition-colors',
              props.visibility === 'standalone'
                ? 'border-[var(--color-standalone-ink)] bg-[var(--color-standalone-bg)]'
                : 'border-line bg-main hover:border-line-strong'
            )}
          >
            <div className="flex items-center gap-1.5 text-[13px] font-semibold text-ink">
              <Lock className="size-4 text-[var(--color-standalone-ink)]" />
              <span>🔒 独立空间</span>
            </div>
            <p className="mt-1 text-[11.5px] leading-4 text-ink-secondary">
              对协调者 / 群聊 / MCP / 日记彻底不可见，不挂载协作脚本。
            </p>
          </button>
        </div>
      ) : (
        <div className="flex items-start gap-2.5 rounded-xl border border-[var(--color-standalone-border)] bg-[var(--color-standalone-bg)] p-3">
          <Lock className="mt-0.5 size-4 shrink-0 text-[var(--color-standalone-ink)]" />
          <div className="min-w-0 flex-1">
            <div className="text-[12.5px] font-semibold text-ink">
              独立隔离空间（不挂载协作脚本）
            </div>
            <p className="mt-0.5 text-[11.5px] leading-4 text-ink-secondary">
              {props.providerSpec.name} 账号复用与 Muse 完全一致的独立分区、专属代理桥接、TUN
              绕过与设备指纹（送中拦截仅对 Muse
              生效）；不挂载协作预加载与适配器脚本，对协调者、协作群聊、记忆与本地 MCP 完全不可见。
            </p>
          </div>
        </div>
      )}
    </div>
  )
}

export interface AccountIdentitySectionProps {
  isEditing: boolean
  effectiveProvider: AccountProvider
  providerSpec: SiteProviderSpec
  supportsTeamMode: boolean
  name: string
  roleNote: string
  visibility: AccountVisibility
  onSelectProvider: (pid: AccountProvider) => void
  onNameChange: (value: string) => void
  onRoleNoteChange: (value: string) => void
  onVisibilityChange: (value: AccountVisibility) => void
}

export function AccountIdentitySection(props: AccountIdentitySectionProps) {
  return (
    <>
      <PlatformSelectorField
        isEditing={props.isEditing}
        effectiveProvider={props.effectiveProvider}
        providerSpec={props.providerSpec}
        supportsTeamMode={props.supportsTeamMode}
        onSelectProvider={props.onSelectProvider}
      />

      <div>
        <label className="mb-1.5 block text-[12.5px] font-medium text-ink">
          账号名称 <span className="text-status-error-ink">*</span>
        </label>
        <input
          value={props.name}
          onChange={(e) => props.onNameChange(e.target.value)}
          placeholder={props.providerSpec.accountNamePlaceholder}
          autoFocus
          className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 text-[13px] text-ink placeholder:text-ink-faint focus:border-accent-500"
        />
      </div>

      <div>
        <div className="mb-1.5 flex items-center justify-between">
          <label className="text-[12.5px] font-medium text-ink">身份备注 (Role Note)</label>
          <span className="text-[11px] text-ink-muted">
            {props.supportsTeamMode
              ? '协调者选人与 MCP 路由的第一依据'
              : '仅用于侧边栏与搜索辨识，不暴露给协作'}
          </span>
        </div>
        <textarea
          rows={2}
          value={props.roleNote}
          onChange={(e) => props.onRoleNoteChange(e.target.value)}
          placeholder={
            props.supportsTeamMode
              ? '例如：负责代码审查与架构拆解、擅长 TypeScript / Rust 系统设计'
              : `例如：${props.providerSpec.name} 主号 / 独立测试环境`
          }
          className="w-full resize-none rounded-xl border border-line-strong bg-main px-3 py-2 text-[13px] text-ink placeholder:text-ink-faint focus:border-accent-500"
        />
        {props.supportsTeamMode && (
          <div className="mt-1.5 flex flex-wrap gap-1">
            {ROLE_NOTE_EXAMPLES.map((example) => (
              <button
                key={example}
                type="button"
                onClick={() => props.onRoleNoteChange(example)}
                className="rounded-md border border-line bg-sunken px-2 py-0.5 text-[11px] text-ink-secondary hover:border-line-strong hover:text-ink"
              >
                <Sparkles className="mr-1 inline size-2.5 text-accent-500" />
                {example.slice(0, 14)}…
              </button>
            ))}
          </div>
        )}
      </div>

      <VisibilityModeSection
        providerSpec={props.providerSpec}
        supportsTeamMode={props.supportsTeamMode}
        visibility={props.visibility}
        onVisibilityChange={props.onVisibilityChange}
      />
    </>
  )
}
