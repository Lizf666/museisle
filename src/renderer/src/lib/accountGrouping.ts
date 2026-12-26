/**
 * Pure account grouping, filtering, avatar monogram, and short relative time helpers.
 *
 * Responsibility: partition/group accounts by visibility & platform, search accounts, format avatars/timestamps
 * Features: collapsible platform sidebar, command palette search
 * Depends on: siteProviders (platform registry), types (domain contracts)
 */

import {
  SITE_PROVIDER_IDS,
  getSiteProviderSpec,
  providerSupportsTeamMode,
  resolveAccountProvider
} from '@shared/siteProviders'
import type { AccountProvider, MuseAccount } from '@shared/types'

export interface PartitionedAccounts {
  team: MuseAccount[]
  standalone: MuseAccount[]
}

export interface ProviderAccountGroup {
  provider: AccountProvider
  accounts: MuseAccount[]
}

function sortAccountsStable(a: MuseAccount, b: MuseAccount): number {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
  return a.createdAt - b.createdAt
}

/**
 * Partition accounts into `team` (collaborative Muse accounts only) and `standalone` (airgapped
 * Muse accounts plus all Hark / Hey Momo isolated accounts).
 * Within each group, pinned accounts appear first, followed by creation time ascending.
 */
export function partitionAccounts(accounts: MuseAccount[]): PartitionedAccounts {
  const team: MuseAccount[] = []
  const standalone: MuseAccount[] = []

  for (const account of accounts) {
    if (!providerSupportsTeamMode(account) || account.visibility === 'standalone') {
      standalone.push(account)
    } else {
      team.push(account)
    }
  }

  team.sort(sortAccountsStable)
  standalone.sort(sortAccountsStable)
  return { team, standalone }
}

/**
 * Group accounts by platform in canonical `SITE_PROVIDER_IDS` order,
 * sorting pinned accounts first and then by creation time ascending inside each group.
 */
export function groupAccountsByProvider(accounts: MuseAccount[]): ProviderAccountGroup[] {
  const buckets = new Map<AccountProvider, MuseAccount[]>(
    SITE_PROVIDER_IDS.map((provider) => [provider, []])
  )

  for (const account of accounts) {
    buckets.get(resolveAccountProvider(account))?.push(account)
  }

  return SITE_PROVIDER_IDS.map((provider) => ({
    provider,
    accounts: (buckets.get(provider) ?? []).slice().sort(sortAccountsStable)
  }))
}

/**
 * Filter accounts by name, platform label/host, manual `roleNote`, exit country, or IP.
 */
export function filterAccountsByQuery(accounts: MuseAccount[], query: string): MuseAccount[] {
  const q = query.trim().toLowerCase()
  if (!q) return accounts
  return accounts.filter((acc) => {
    const spec = getSiteProviderSpec(acc)
    return (
      acc.name.toLowerCase().includes(q) ||
      acc.roleNote.toLowerCase().includes(q) ||
      spec.id.includes(q) ||
      spec.name.toLowerCase().includes(q) ||
      spec.shortName.toLowerCase().includes(q) ||
      spec.displayHost.toLowerCase().includes(q) ||
      (acc.lastVerifiedCountry ?? '').toLowerCase().includes(q) ||
      (acc.lastVerifiedExitIp ?? '').toLowerCase().includes(q)
    )
  })
}

const AVATAR_PALETTES = [
  { bg: 'bg-zinc-500/16', text: 'text-zinc-700 dark:text-zinc-300', ring: 'ring-zinc-500/25' },
  { bg: 'bg-sky-500/18', text: 'text-sky-600 dark:text-sky-300', ring: 'ring-sky-500/25' },
  {
    bg: 'bg-emerald-500/18',
    text: 'text-emerald-600 dark:text-emerald-300',
    ring: 'ring-emerald-500/25'
  },
  { bg: 'bg-amber-500/18', text: 'text-amber-600 dark:text-amber-300', ring: 'ring-amber-500/25' },
  { bg: 'bg-rose-500/18', text: 'text-rose-600 dark:text-rose-300', ring: 'ring-rose-500/25' },
  { bg: 'bg-slate-500/18', text: 'text-slate-600 dark:text-slate-300', ring: 'ring-slate-500/25' },
  { bg: 'bg-teal-500/18', text: 'text-teal-600 dark:text-teal-300', ring: 'ring-teal-500/25' }
] as const

export function getAvatarMeta(
  name: string,
  seed: string
): {
  monogram: string
  bg: string
  text: string
  ring: string
} {
  let hash = 0
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0
  }
  const palette = AVATAR_PALETTES[hash % AVATAR_PALETTES.length]!
  const trimmed = name.trim()
  const cleaned = trimmed.replace(/^muse[\s·•\-_:]*/i, '').trim() || trimmed
  const monogram = cleaned ? Array.from(cleaned)[0]!.toUpperCase() : 'M'
  return { monogram, ...palette }
}

const MS_PER_MINUTE = 60_000
const MINUTES_PER_HOUR = 60
const HOURS_PER_DAY = 24
const DAYS_PER_WEEK = 7

export function formatShortTime(ts?: number): string {
  if (!ts) return ''
  const diff = Date.now() - ts
  if (diff < MS_PER_MINUTE) return '刚刚'
  const min = Math.floor(diff / MS_PER_MINUTE)
  if (min < MINUTES_PER_HOUR) return `${min} 分钟前`
  const h = Math.floor(min / MINUTES_PER_HOUR)
  if (h < HOURS_PER_DAY) return `${h} 小时前`
  const d = Math.floor(h / HOURS_PER_DAY)
  if (d < DAYS_PER_WEEK) return `${d} 天前`
  const date = new Date(ts)
  return `${date.getMonth() + 1}/${date.getDate()}`
}
