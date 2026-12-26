/**
 * Multi-platform site provider registry for MuseIsle.
 *
 * All platforms share the exact same isolated Electron partition, per-account proxy bridge,
 * Mihomo core / TUN bypass / CN-leak guard, Chrome 156 device fingerprint, and default-deny
 * permission & OAuth popup confinement stack.
 *
 * - `muse`: supports both collaborative `'team'` mode and `'standalone'` airgapped mode.
 * - `hark` / `heymomo`: strictly `'standalone'` isolated browsers (never attached with collaboration
 *   preload/adapter scripts, and never exposed to Orchestrator, Rooms, Memory, or MCP).
 */

import type { AccountProvider, AccountVisibility, MuseAccount } from './types'

export interface SiteProviderSpec {
  readonly id: AccountProvider
  readonly name: string
  readonly shortName: string
  readonly entryUrl: string
  readonly displayHost: string
  readonly supportsTeamMode: boolean
  /** Whether the platform supports automatic read-only avatar media syncing. */
  readonly supportsAvatarSync: boolean
  /** Whether Instagram CN-leak ("送中") interception applies to accounts of this platform. */
  readonly enforcesCnLeakBlock: boolean
  readonly tagline: string
  readonly defaultAccountPrefix: string
  readonly accountNamePlaceholder: string
  /** First-party domains owned by the platform itself (excludes OAuth/third-party domains). */
  readonly ownDomainSuffixes: readonly string[]
  /** Domain suffixes allowed to open popups / navigate inside the account's isolated partition. */
  readonly confinedDomainSuffixes: readonly string[]
}

export const SITE_PROVIDER_IDS: readonly AccountProvider[] = ['muse', 'hark', 'heymomo'] as const

export const SITE_PROVIDERS: Readonly<Record<AccountProvider, SiteProviderSpec>> = {
  muse: {
    id: 'muse',
    name: 'Muse',
    shortName: 'Muse',
    entryUrl: 'https://muse.ai',
    displayHost: 'muse.ai',
    supportsTeamMode: true,
    supportsAvatarSync: true,
    enforcesCnLeakBlock: true,
    tagline: 'Meta AI 助手 · 支持协作团队与独立隔离',
    defaultAccountPrefix: 'Muse',
    accountNamePlaceholder: '例如：Muse · 架构审查',
    ownDomainSuffixes: ['muse.ai'],
    confinedDomainSuffixes: [
      'muse.ai',
      'meta.com',
      'meta.ai',
      'metaaivm.com',
      'hatch.ai',
      'metaaiusercontent.com',
      'ecto1usercontent.com',
      'facebook.com',
      'fbcdn.net',
      'fbsbx.com',
      'instagram.com',
      'threads.net'
    ]
  },
  hark: {
    id: 'hark',
    name: 'Hark',
    shortName: 'Hark',
    entryUrl: 'https://app.hark.com/',
    displayHost: 'app.hark.com',
    supportsTeamMode: false,
    supportsAvatarSync: false,
    enforcesCnLeakBlock: false,
    tagline: 'Hark Pro 云端助手 · 独立隔离多开（不挂载协作脚本）',
    defaultAccountPrefix: 'Hark',
    accountNamePlaceholder: '例如：Hark · 调研主号',
    ownDomainSuffixes: ['hark.com', 'hark.ai'],
    confinedDomainSuffixes: [
      'hark.com',
      'hark.ai',
      'e2b.dev',
      'e2b.app',
      'daytona.io',
      'browserbase.com',
      'livekit.cloud',
      'novnc.com'
    ]
  },
  heymomo: {
    id: 'heymomo',
    name: 'Hey Momo',
    shortName: 'Momo',
    entryUrl: 'https://hey-momo.com/app',
    displayHost: 'hey-momo.com',
    supportsTeamMode: false,
    supportsAvatarSync: false,
    enforcesCnLeakBlock: false,
    tagline: 'Hey Momo 个人助手 · 独立隔离多开（不挂载协作脚本）',
    defaultAccountPrefix: 'Momo',
    accountNamePlaceholder: '例如：Hey Momo · 日常号',
    ownDomainSuffixes: ['hey-momo.com'],
    confinedDomainSuffixes: ['hey-momo.com']
  }
}

export function isValidAccountProvider(value: unknown): value is AccountProvider {
  return value === 'muse' || value === 'hark' || value === 'heymomo'
}

/**
 * Resolve an account's provider safely; legacy persisted accounts without `provider` default to `'muse'`.
 */
export function resolveAccountProvider(
  accountOrProvider?: Pick<MuseAccount, 'provider'> | AccountProvider | null
): AccountProvider {
  if (!accountOrProvider) return 'muse'
  if (typeof accountOrProvider === 'string') {
    return isValidAccountProvider(accountOrProvider) ? accountOrProvider : 'muse'
  }
  return isValidAccountProvider(accountOrProvider.provider) ? accountOrProvider.provider : 'muse'
}

export function getSiteProviderSpec(
  accountOrProvider?: Pick<MuseAccount, 'provider'> | AccountProvider | null
): SiteProviderSpec {
  return SITE_PROVIDERS[resolveAccountProvider(accountOrProvider)]
}

export function getAccountEntryUrl(
  accountOrProvider?: Pick<MuseAccount, 'provider'> | AccountProvider | null
): string {
  return getSiteProviderSpec(accountOrProvider).entryUrl
}

export function providerSupportsTeamMode(
  accountOrProvider?: Pick<MuseAccount, 'provider'> | AccountProvider | null
): boolean {
  return getSiteProviderSpec(accountOrProvider).supportsTeamMode
}

export function providerSupportsAvatarSync(
  accountOrProvider?: Pick<MuseAccount, 'provider'> | AccountProvider | null
): boolean {
  return getSiteProviderSpec(accountOrProvider).supportsAvatarSync
}

export function providerEnforcesCnLeakBlock(
  accountOrProvider?: Pick<MuseAccount, 'provider'> | AccountProvider | null
): boolean {
  return getSiteProviderSpec(accountOrProvider).enforcesCnLeakBlock
}

/**
 * Determine whether `rawUrl` is an HTTPS URL hosted on the platform's own domain (not OAuth or third-party).
 */
export function isPlatformOwnUrl(
  rawUrl: string,
  accountOrProvider?: Pick<MuseAccount, 'provider'> | AccountProvider | null
): boolean {
  const trimmed = rawUrl.trim()
  if (!trimmed) return false
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:') return false
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '')
  if (!host) return false
  const { ownDomainSuffixes } = getSiteProviderSpec(accountOrProvider)
  return ownDomainSuffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))
}

export function normalizeAccountVisibilityForProvider(
  provider: AccountProvider,
  requested?: AccountVisibility
): AccountVisibility {
  if (!providerSupportsTeamMode(provider)) {
    return 'standalone'
  }
  return requested === 'standalone' ? 'standalone' : 'team'
}
