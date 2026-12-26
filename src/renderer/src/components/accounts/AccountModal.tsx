/**
 * Account creation and editing modal dialog.
 *
 * Responsibility: compose platform/identity, proxy binding, fingerprint alignment, and microphone sections
 * Features: multi-platform account management, proxy binding, fingerprint alignment, microphone permission
 * Depends on: useAccountModalForm, AccountIdentitySection, AccountProxySection, AccountFingerprintSection
 */

import { X } from 'lucide-react'
import { AccountFingerprintSection, AccountMicrophoneCard } from './AccountFingerprintSection'
import { AccountIdentitySection } from './AccountIdentitySection'
import { AccountProxySection } from './AccountProxySection'
import { useAccountModalForm } from './useAccountModalForm'

function getProxySubtitle(maxAccountsPerProxy: number): string {
  if (maxAccountsPerProxy === 0) return '多号共用 IP 不限上限（实时显示同 IP 号数）'
  if (maxAccountsPerProxy === 1) return '1:1 独占静态代理'
  return `静态代理隔离（单代理最多 ${maxAccountsPerProxy} 账号）`
}

export function AccountModal() {
  const form = useAccountModalForm()
  if (!form.open) return null

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4 backdrop-blur-[3px] dark:bg-black/55"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) form.closeAccountModal()
      }}
    >
      <div className="animate-dialog-rise flex max-h-[88vh] w-full max-w-[540px] flex-col overflow-hidden rounded-2xl border border-line-strong bg-surface shadow-dialog">
        <div className="flex items-center justify-between border-b border-line px-5 py-3.5">
          <div>
            <h2 className="text-[15px] font-semibold text-ink">
              {form.editingAccount
                ? `编辑 ${form.providerSpec.name} 账号与防连坐配置`
                : `添加 ${form.providerSpec.name} 独立账号`}
            </h2>
            <p className="mt-0.5 text-[12px] text-ink-muted">
              独立会话分区 · {getProxySubtitle(form.maxAccountsPerProxy)} · 创建时冻结指纹画像
            </p>
          </div>
          <button
            type="button"
            onClick={form.closeAccountModal}
            className="press-icon grid size-7 place-items-center rounded-lg text-ink-muted hover:bg-hover hover:text-ink"
          >
            <X className="size-4" />
          </button>
        </div>

        <form onSubmit={(e) => void form.handleSubmit(e)} className="flex min-h-0 flex-1 flex-col">
          <div className="space-y-4 overflow-y-auto px-5 py-4">
            <AccountIdentitySection
              isEditing={Boolean(form.editingAccount)}
              effectiveProvider={form.effectiveProvider}
              providerSpec={form.providerSpec}
              supportsTeamMode={form.supportsTeamMode}
              name={form.name}
              roleNote={form.roleNote}
              visibility={form.visibility}
              onSelectProvider={form.handleSelectProvider}
              onNameChange={form.setName}
              onRoleNoteChange={form.setRoleNote}
              onVisibilityChange={form.setVisibility}
            />

            <AccountProxySection
              isEditing={Boolean(form.editingAccount)}
              editingAccountId={form.editingAccount?.id}
              maxAccountsPerProxy={form.maxAccountsPerProxy}
              proxyPools={form.proxyPools}
              availableSlots={form.availableSlots}
              groupedSlotsByPool={form.groupedSlotsByPool}
              poolStatsById={form.poolStatsById}
              ipUsageBySlotId={form.ipUsageBySlotId}
              proxySelection={form.proxySelection}
              isPoolBindingSelection={form.isPoolBindingSelection}
              selectedPoolIdForBinding={form.selectedPoolIdForBinding}
              selectedSlot={form.selectedSlot}
              effectivePoolObj={form.effectivePoolObj}
              autoFailoverOverride={form.autoFailoverOverride}
              effectiveAutoFailoverChecked={form.effectiveAutoFailoverChecked}
              enforceCnLeak={form.enforceCnLeak}
              selectedSlotPeerNames={form.selectedSlotPeerNames}
              strictProxyOnly={form.strictProxyOnly}
              pinned={form.pinned}
              onSelectProxy={form.setChosenProxySelection}
              onOpenProxySettings={() => {
                form.closeAccountModal()
                form.openSettings('proxies')
              }}
              onAutoFailoverChange={form.setAutoFailoverOverride}
              onStrictProxyOnlyChange={form.setStrictProxyOnly}
              onPinnedChange={form.setPinned}
            />

            <AccountFingerprintSection
              editingAccount={form.editingAccount}
              editingDeviceSummary={form.editingDeviceSummary}
              hostDefaultOs={form.hostDefaultOs}
              geoMode={form.geoMode}
              regionCode={form.regionCode}
              deviceOs={form.deviceOs}
              pendingRegenOs={form.pendingRegenOs}
              clearBrowserData={form.clearBrowserData}
              previewGeo={form.previewGeo}
              willReloadView={form.willReloadView}
              onGeoModeChange={form.setGeoMode}
              onRegionCodeChange={form.setRegionCode}
              onDeviceOsChange={form.setDeviceOs}
              onSelectRegenOs={form.handleSelectRegenOs}
              onClearBrowserDataChange={form.setClearBrowserData}
            />

            {form.editingAccount && (
              <AccountMicrophoneCard
                providerName={form.providerSpec.name}
                microphoneAccess={form.microphoneAccess}
                onChange={form.setMicrophoneAccess}
              />
            )}

            {form.error && (
              <div className="rounded-lg border border-status-error/30 bg-status-error/10 px-3 py-2 text-[12px] text-status-error-ink">
                {form.error}
              </div>
            )}
          </div>

          <div className="flex items-center justify-end gap-2 border-t border-line px-5 py-3">
            <button
              type="button"
              onClick={form.closeAccountModal}
              className="press rounded-xl border border-line-strong px-3.5 py-1.5 text-[12.5px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={form.submitting}
              className="press rounded-xl bg-accent-600 px-4 py-1.5 text-[12.5px] font-medium text-accent-fg hover:bg-accent-700 disabled:opacity-60"
            >
              {form.submitting ? '保存中…' : form.editingAccount ? '保存更改' : '创建隔离账号'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
