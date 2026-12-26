/**
 * Device fingerprint geo-alignment, OS profile regeneration, and microphone permission controls for AccountModal.
 *
 * Responsibility: render geo alignment mode, region presets, device OS selection/regeneration, and per-account microphone toggle
 * Features: device fingerprint isolation, geo alignment, per-account microphone permission
 * Depends on: deviceProfiles, geoProfiles, useAccountModalForm
 */

import { Fingerprint, Globe, Lock, Mic, RefreshCw } from 'lucide-react'
import {
  DEFAULT_CHROME_MAJOR,
  MACOS_DEVICE_PRESETS,
  WINDOWS_DEVICE_PRESETS
} from '@shared/deviceProfiles'
import { GEO_REGION_PRESETS } from '@shared/geoProfiles'
import type {
  DeviceOsFamily,
  DeviceOsPreference,
  FingerprintGeoMode,
  MicrophoneAccess,
  MuseAccount
} from '@shared/types'
import { cn } from '@/lib/cn'
import type { EditingDeviceSummary, PreviewGeoInfo } from './useAccountModalForm'

const QUICK_APAC_REGIONS: ReadonlyArray<{ code: string; name: string }> = [
  { code: 'HK', name: '香港 HK' },
  { code: 'JP', name: '日本 JP' },
  { code: 'SG', name: '新加坡 SG' },
  { code: 'TW', name: '台湾 TW' }
]

const APAC_PRESETS = GEO_REGION_PRESETS.filter((preset) => preset.group === 'apac')
const GLOBAL_PRESETS = GEO_REGION_PRESETS.filter((preset) => preset.group === 'global')

function getReloadHintText(
  pendingRegenOs: DeviceOsFamily | null,
  clearBrowserData: boolean
): string {
  const osLabel = pendingRegenOs === 'macos' ? 'macOS' : 'Windows'
  if (pendingRegenOs && clearBrowserData) {
    return `保存后将切换为新的 ${osLabel} 设备指纹并清空该账号本地 Cookie / 缓存（下次打开为全新干净登录页，避免旧系统 Cookie 与新指纹冲突）。`
  }
  if (pendingRegenOs) {
    return `保存后将重新生成 ${osLabel} 设备指纹并重载该账号的隔离视图（保留现有 Cookie 分区；如跨系统切换，建议勾选上方清空 Cookie / 缓存）。`
  }
  if (clearBrowserData) {
    return '保存后将清空该账号的本地 Cookie、localStorage 与缓存并关闭当前隔离视图（保留账号设置与代理绑定）。'
  }
  return '保存后将自动重载该账号的隔离视图，使新的时区与语言立即生效。'
}

function getPlatformSummaryLabel(os: DeviceOsFamily, architecture: string | undefined): string {
  if (os !== 'macos') return 'Windows (x64)'
  return architecture === 'x86' ? 'macOS (Intel)' : 'macOS (ARM)'
}

function CreateDeviceOsPicker(props: {
  hostDefaultOs: DeviceOsFamily
  deviceOs: DeviceOsPreference
  onDeviceOsChange: (value: DeviceOsPreference) => void
}) {
  const options = [
    {
      value: 'auto' as const,
      label: `跟随本机 (${props.hostDefaultOs === 'macos' ? 'macOS' : 'Win'})`
    },
    { value: 'macos' as const, label: 'macOS' },
    { value: 'windows' as const, label: 'Windows' }
  ] as const

  return (
    <div className="mt-3 border-t border-line/70 pt-2.5">
      <div className="mb-1.5 flex items-center justify-between gap-2 text-[11.5px] font-medium text-ink">
        <span>设备系统画像</span>
        <span className="text-[10.5px] font-normal text-ink-muted">
          自动避开已有账号，macOS {MACOS_DEVICE_PRESETS.length} 套 / Windows{' '}
          {WINDOWS_DEVICE_PRESETS.length} 套
        </span>
      </div>
      <div className="grid grid-cols-3 gap-1.5">
        {options.map((opt) => (
          <button
            key={opt.value}
            type="button"
            onClick={() => props.onDeviceOsChange(opt.value)}
            className={cn(
              'press rounded-lg border px-2 py-1.5 text-[11.5px] font-medium transition-colors',
              props.deviceOs === opt.value
                ? 'border-accent-500 bg-accent-50/70 text-ink'
                : 'border-line bg-surface text-ink-secondary hover:border-line-strong hover:text-ink'
            )}
          >
            {opt.label}
          </button>
        ))}
      </div>
    </div>
  )
}

function RegenDeviceFingerprintControls(props: {
  editingDeviceSummary: EditingDeviceSummary
  pendingRegenOs: DeviceOsFamily | null
  clearBrowserData: boolean
  onSelectRegenOs: (nextOs: DeviceOsFamily | null) => void
  onClearBrowserDataChange: (checked: boolean) => void
}) {
  const { editingDeviceSummary, pendingRegenOs } = props
  return (
    <div className="mt-3 space-y-2 border-t border-line/70 pt-2.5">
      {editingDeviceSummary.isLegacyWindowsOnMac && (
        <div className="rounded-lg border border-line bg-surface/80 px-2.5 py-1.5 text-[11px] leading-4 text-ink-secondary">
          旧号默认保留原 Windows UA（不断现有登录态），运行时已自动补齐匹配的 Windows ANGLE
          显卡、屏幕与 Canvas/Audio 微扰消除冲突。如确需切换为原生 macOS
          设备画像，可在下方手动选择后保存。
        </div>
      )}
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[11px] font-medium text-ink-secondary">更换设备画像：</span>
        {(
          [
            { value: null, label: '保持当前不变' },
            {
              value: 'macos' as const,
              label: editingDeviceSummary.os === 'macos' ? '重抽 macOS 画像' : '切为 macOS 画像'
            },
            {
              value: 'windows' as const,
              label:
                editingDeviceSummary.os === 'windows' ? '重抽 Windows 画像' : '切为 Windows 画像'
            }
          ] as const
        ).map((item) => (
          <button
            key={item.value ?? 'keep'}
            type="button"
            onClick={() => props.onSelectRegenOs(item.value)}
            className={cn(
              'press rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors',
              pendingRegenOs === item.value
                ? 'border-accent-500 bg-accent-600 text-accent-fg'
                : 'border-line bg-surface text-ink-secondary hover:border-line-strong hover:text-ink'
            )}
          >
            {item.label}
          </button>
        ))}
      </div>

      <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-line bg-surface/80 px-2.5 py-2 text-[11.5px] leading-4 text-ink-secondary">
        <input
          type="checkbox"
          checked={props.clearBrowserData}
          onChange={(e) => props.onClearBrowserDataChange(e.target.checked)}
          className="mt-0.5 accent-accent-600"
        />
        <span>
          <span className="font-medium text-ink">同时清空该账号本地 Cookie / 缓存</span>
          <span className="block text-[10.5px] text-ink-muted">
            清除旧系统残留的 Cookie、localStorage 与「一键登录」记录，保留账号名称、备注与代理绑定；
            Windows ↔ macOS 跨系统切换时默认勾选。
          </span>
        </span>
      </label>
    </div>
  )
}

export interface AccountFingerprintSectionProps {
  editingAccount: MuseAccount | null
  editingDeviceSummary: EditingDeviceSummary | null
  hostDefaultOs: DeviceOsFamily
  geoMode: FingerprintGeoMode
  regionCode: string
  deviceOs: DeviceOsPreference
  pendingRegenOs: DeviceOsFamily | null
  clearBrowserData: boolean
  previewGeo: PreviewGeoInfo
  willReloadView: boolean
  onGeoModeChange: (mode: FingerprintGeoMode) => void
  onRegionCodeChange: (code: string) => void
  onDeviceOsChange: (os: DeviceOsPreference) => void
  onSelectRegenOs: (os: DeviceOsFamily | null) => void
  onClearBrowserDataChange: (checked: boolean) => void
}

function LockedRegionPicker(props: {
  regionCode: string
  onRegionCodeChange: (code: string) => void
}) {
  return (
    <div className="mt-2.5 space-y-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="inline-flex items-center gap-1 text-[11px] text-ink-muted">
          <Globe className="size-3" />
          亚太常用:
        </span>
        {QUICK_APAC_REGIONS.map((item) => (
          <button
            key={item.code}
            type="button"
            onClick={() => props.onRegionCodeChange(item.code)}
            className={cn(
              'rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors',
              props.regionCode === item.code
                ? 'border-accent-500 bg-accent-600 text-accent-fg'
                : 'border-line bg-surface text-ink-secondary hover:border-line-strong hover:text-ink'
            )}
          >
            {item.name}
          </button>
        ))}
      </div>

      <select
        value={props.regionCode}
        onChange={(e) => props.onRegionCodeChange(e.target.value)}
        className="w-full rounded-lg border border-line-strong bg-surface px-3 py-1.5 text-[12px] text-ink"
      >
        <optgroup label="亚太地区 (APAC)">
          {APAC_PRESETS.map((preset) => (
            <option key={preset.code} value={preset.code}>
              {preset.label}
            </option>
          ))}
        </optgroup>
        <optgroup label="欧美及其他">
          {GLOBAL_PRESETS.map((preset) => (
            <option key={preset.code} value={preset.code}>
              {preset.label}
            </option>
          ))}
        </optgroup>
      </select>
    </div>
  )
}

export function AccountFingerprintSection(props: AccountFingerprintSectionProps) {
  const { editingAccount, editingDeviceSummary, previewGeo } = props
  return (
    <div className="rounded-xl border border-line bg-sunken/60 p-3.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-ink">
          <Fingerprint className="size-3.5 text-accent-500" />
          <span>指纹地区策略与画像预览</span>
        </div>
        <span className="rounded-full border border-line bg-surface px-2 py-0.5 text-[10.5px] font-medium text-ink-secondary">
          {previewGeo.badge}
        </span>
      </div>

      <div className="mt-2.5 grid grid-cols-2 gap-2">
        <button
          type="button"
          onClick={() => props.onGeoModeChange('auto_proxy')}
          className={cn(
            'press flex items-start gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors',
            props.geoMode === 'auto_proxy'
              ? 'border-accent-500 bg-accent-50/70'
              : 'border-line bg-surface hover:border-line-strong'
          )}
        >
          <RefreshCw className="mt-0.5 size-3.5 shrink-0 text-accent-500" />
          <div>
            <div className="text-[12px] font-semibold text-ink">自动跟随代理（推荐）</div>
            <div className="mt-0.5 text-[10.5px] leading-3.5 text-ink-muted">
              随代理出口国家自动对齐时区与语言
            </div>
          </div>
        </button>

        <button
          type="button"
          onClick={() => props.onGeoModeChange('locked')}
          className={cn(
            'press flex items-start gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors',
            props.geoMode === 'locked'
              ? 'border-accent-500 bg-accent-50/70'
              : 'border-line bg-surface hover:border-line-strong'
          )}
        >
          <Lock className="mt-0.5 size-3.5 shrink-0 text-accent-500" />
          <div>
            <div className="text-[12px] font-semibold text-ink">锁定指定地区</div>
            <div className="mt-0.5 text-[10.5px] leading-3.5 text-ink-muted">
              固定时区与语言，不随代理切换改动
            </div>
          </div>
        </button>
      </div>

      {props.geoMode === 'locked' && (
        <LockedRegionPicker
          regionCode={props.regionCode}
          onRegionCodeChange={props.onRegionCodeChange}
        />
      )}

      {!editingAccount && (
        <CreateDeviceOsPicker
          hostDefaultOs={props.hostDefaultOs}
          deviceOs={props.deviceOs}
          onDeviceOsChange={props.onDeviceOsChange}
        />
      )}

      <div className="mt-2.5 grid grid-cols-2 gap-x-3 gap-y-1 font-mono text-[11px] text-ink-secondary">
        <div className="truncate">时区: {previewGeo.timezone}</div>
        <div className="truncate">语言: {previewGeo.locale}</div>
        {editingAccount && editingDeviceSummary ? (
          <>
            <div className="truncate" title={editingDeviceSummary.label}>
              设备: {editingDeviceSummary.label}
            </div>
            <div className="truncate" title={editingDeviceSummary.gpuShort}>
              显卡: {editingDeviceSummary.gpuShort}
            </div>
            <div className="truncate">屏幕: {editingDeviceSummary.screenText}</div>
            <div className="truncate">硬件: {editingDeviceSummary.hardwareText}</div>
            <div className="truncate">
              Seed: {editingAccount.fingerprint.profileSeed.slice(0, 12)}
            </div>
            <div className="truncate">
              平台:{' '}
              {getPlatformSummaryLabel(
                editingDeviceSummary.os,
                editingAccount.fingerprint.userAgentMetadata.architecture
              )}
            </div>
            <div
              className="col-span-2 truncate text-ink-muted"
              title={editingAccount.fingerprint.userAgent}
            >
              UA: {editingAccount.fingerprint.userAgent}
            </div>
          </>
        ) : (
          <div className="col-span-2 font-sans text-[11px] leading-4 text-ink-muted">
            创建时自动冻结 Profile Seed、Chrome {DEFAULT_CHROME_MAJOR} UA、WebGL 显卡、屏幕参数与
            Canvas/Audio 微扰，时区与语言按上方地区策略生效。
          </div>
        )}
      </div>

      {editingAccount && editingDeviceSummary && (
        <RegenDeviceFingerprintControls
          editingDeviceSummary={editingDeviceSummary}
          pendingRegenOs={props.pendingRegenOs}
          clearBrowserData={props.clearBrowserData}
          onSelectRegenOs={props.onSelectRegenOs}
          onClearBrowserDataChange={props.onClearBrowserDataChange}
        />
      )}

      {props.willReloadView && (
        <div className="mt-2 text-[11px] text-accent-600">
          {getReloadHintText(props.pendingRegenOs, props.clearBrowserData)}
        </div>
      )}
    </div>
  )
}

export function AccountMicrophoneCard(props: {
  providerName: string
  microphoneAccess: MicrophoneAccess | null
  onChange: (value: MicrophoneAccess | null) => void
}) {
  const { microphoneAccess } = props
  const statusBadge =
    microphoneAccess === 'allowed'
      ? {
          cls: 'border-status-online/30 bg-status-online/10 text-status-online-ink',
          label: '已允许'
        }
      : microphoneAccess === 'blocked'
        ? {
            cls: 'border-status-error/30 bg-status-error/10 text-status-error-ink',
            label: '已拒绝'
          }
        : { cls: 'border-line bg-surface text-ink-secondary', label: '首次申请时询问' }

  return (
    <div className="rounded-xl border border-line bg-main p-3.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-ink">
          <Mic className="size-4 text-accent-500" />
          <span>麦克风语音输入权限</span>
        </div>
        <span
          className={cn('rounded-md border px-2 py-0.5 text-[11px] font-medium', statusBadge.cls)}
        >
          {statusBadge.label}
        </span>
      </div>

      <div className="mt-2.5 flex items-center justify-between gap-3 rounded-lg border border-line bg-surface/80 px-3 py-2">
        <label className="flex cursor-pointer items-center gap-2 text-[12px] font-medium text-ink">
          <input
            type="checkbox"
            checked={microphoneAccess === 'allowed'}
            onChange={(e) => props.onChange(e.target.checked ? 'allowed' : 'blocked')}
            className="accent-accent-600"
          />
          <span>允许该账号主页面使用麦克风</span>
        </label>
        {microphoneAccess !== null && (
          <button
            type="button"
            onClick={() => props.onChange(null)}
            className="text-[11px] font-medium text-ink-secondary hover:text-ink hover:underline"
          >
            重置为下次询问
          </button>
        )}
      </div>

      <p className="mt-1.5 text-[11px] leading-4 text-ink-muted">
        仅对 {props.providerName}{' '}
        自身主页面的纯音频申请生效（关闭开关即刻收回权限，已打开的页面会重新打开）；摄像头、屏幕共享、定位、通知与读取剪贴板始终保持拒绝。
      </p>
    </div>
  )
}
