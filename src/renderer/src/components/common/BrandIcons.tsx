import { useEffect, useId, useRef, useState } from 'react'
import { resolveAccountProvider } from '@shared/siteProviders'
import type { AccountAvatar, AccountProvider } from '@shared/types'
import { cn } from '@/lib/cn'
import { useAppStore } from '@/store/useAppStore'

export function buildAccountAvatarUrl(avatar: AccountAvatar | null | undefined): string | null {
  if (!avatar?.fileName) return null
  const version = avatar.sha256 ? avatar.sha256.slice(0, 12) : String(avatar.updatedAt || 0)
  return `museisle-avatar://cache/${encodeURIComponent(avatar.fileName)}?v=${encodeURIComponent(version)}`
}

export interface ProviderIconProps {
  provider?: AccountProvider | null
  size?: number
  className?: string
}

/**
 * Crisp platform badge icon for sidebar group headers, create modal cards, and viewport pills.
 */
export function ProviderIcon({ provider, size = 14, className }: ProviderIconProps) {
  const resolved = resolveAccountProvider(provider)
  const uid = useId().replace(/:/g, '')

  if (resolved === 'hark') {
    const bgId = `pi-hark-bg-${uid}`
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 24 24"
        width={size}
        height={size}
        fill="none"
        aria-hidden="true"
        className={cn('shrink-0 select-none', className)}
      >
        <defs>
          <linearGradient id={bgId} x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#1E293B" />
            <stop offset="100%" stopColor="#0F172A" />
          </linearGradient>
        </defs>
        <rect x="1.5" y="1.5" width="21" height="21" rx="6" fill={`url(#${bgId})`} />
        <rect x="6.5" y="6.2" width="2.5" height="11.6" rx="1.25" fill="#F8FAFC" />
        <rect x="15" y="6.2" width="2.5" height="11.6" rx="1.25" fill="#F8FAFC" />
        <rect x="9" y="10.75" width="6" height="2.5" rx="1.25" fill="#2DD4BF" />
      </svg>
    )
  }

  if (resolved === 'heymomo') {
    const bgId = `pi-momo-bg-${uid}`
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 24 24"
        width={size}
        height={size}
        fill="none"
        aria-hidden="true"
        className={cn('shrink-0 select-none', className)}
      >
        <defs>
          <linearGradient id={bgId} x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#FDBA74" />
            <stop offset="55%" stopColor="#FB7185" />
            <stop offset="100%" stopColor="#F43F5E" />
          </linearGradient>
        </defs>
        <rect x="1.5" y="1.5" width="21" height="21" rx="6" fill={`url(#${bgId})`} />
        <path
          d="M6.4 15.8V9.2c0-.7.84-1.05 1.34-.56L12 12.8l4.26-4.16c.5-.49 1.34-.14 1.34.56v6.6"
          stroke="#FFFFFF"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    )
  }

  const bgId = `pi-muse-bg-${uid}`
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      aria-hidden="true"
      className={cn('shrink-0 select-none', className)}
    >
      <defs>
        <linearGradient id={bgId} x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#38BDF8" />
          <stop offset="100%" stopColor="#007AFF" />
        </linearGradient>
      </defs>
      <rect x="1.5" y="1.5" width="21" height="21" rx="6" fill={`url(#${bgId})`} />
      <rect x="6.2" y="6.8" width="11.6" height="10.4" rx="5.2" fill="#FFFFFF" fillOpacity="0.94" />
      <circle cx="9.8" cy="11.7" r="1.1" fill="#0F172A" />
      <circle cx="14.2" cy="11.7" r="1.1" fill="#0F172A" />
      <path
        d="M10.4 14.1c.6.8 2.6.8 3.2 0"
        stroke="#0F172A"
        strokeWidth="1.25"
        strokeLinecap="round"
      />
    </svg>
  )
}

export interface MuseAvatarColorway {
  id: string
  name: string
  from: string
  to: string
  accent: string
  crest: string
  shadow: string
  plushBg: string
  plushBody: string
  plushRim: string
  plushFace: string
}

/**
 * 6 harmonious zero-purple Apple porcelain & plushie colorways for Muse account avatars.
 * Deterministically chosen per account ID / seed so every Muse feels distinct yet unified.
 */
export const MUSE_AVATAR_COLORWAYS: readonly MuseAvatarColorway[] = [
  {
    id: 'oat-cashmere',
    name: 'Oat Cashmere',
    from: '#E7D6C6',
    to: '#C8AF99',
    accent: '#F7EFE7',
    crest: '#EDE2D6',
    shadow: 'rgba(130, 108, 88, 0.22)',
    plushBg: '#F4EFEA',
    plushBody: '#DEC9B6',
    plushRim: '#C5AC96',
    plushFace: '#FCF6F0'
  },
  {
    id: 'sky-porcelain',
    name: 'Sky Porcelain',
    from: '#7CC7F8',
    to: '#3B82F6',
    accent: '#EBF5FF',
    crest: '#CFE6FE',
    shadow: 'rgba(37, 99, 235, 0.2)',
    plushBg: '#EEF4FA',
    plushBody: '#CBDCEF',
    plushRim: '#A8C2E0',
    plushFace: '#F7FAFE'
  },
  {
    id: 'sage-mint',
    name: 'Sage Mint',
    from: '#6EE7B7',
    to: '#10B981',
    accent: '#ECFDF5',
    crest: '#C7F5E3',
    shadow: 'rgba(16, 185, 129, 0.2)',
    plushBg: '#ECF7F2',
    plushBody: '#BFE2D2',
    plushRim: '#99C8B2',
    plushFace: '#F4FBF8'
  },
  {
    id: 'warm-apricot',
    name: 'Warm Apricot',
    from: '#FCD34D',
    to: '#F59E0B',
    accent: '#FFFBEB',
    crest: '#FDE68A',
    shadow: 'rgba(217, 119, 6, 0.2)',
    plushBg: '#FBF3E8',
    plushBody: '#EBD0B0',
    plushRim: '#D1B18C',
    plushFace: '#FFF9F2'
  },
  {
    id: 'soft-coral',
    name: 'Soft Coral',
    from: '#FDA4AF',
    to: '#F43F5E',
    accent: '#FFF1F2',
    crest: '#FECDD3',
    shadow: 'rgba(225, 29, 72, 0.2)',
    plushBg: '#FAF0F0',
    plushBody: '#E8C5C5',
    plushRim: '#CE9F9F',
    plushFace: '#FEF7F7'
  },
  {
    id: 'cool-slate',
    name: 'Cool Slate',
    from: '#94A3B8',
    to: '#475569',
    accent: '#F1F5F9',
    crest: '#CBD5E1',
    shadow: 'rgba(51, 65, 85, 0.22)',
    plushBg: '#F1F3F6',
    plushBody: '#CFD6DF',
    plushRim: '#AEB8C5',
    plushFace: '#F8FAFC'
  }
] as const

const HARK_AVATAR_PALETTES = [
  { bgFrom: '#1E293B', bgTo: '#0F172A', accent: '#2DD4BF' },
  { bgFrom: '#164E63', bgTo: '#0F172A', accent: '#38BDF8' },
  { bgFrom: '#1F2937', bgTo: '#111827', accent: '#34D399' },
  { bgFrom: '#27272A', bgTo: '#09090B', accent: '#60A5FA' }
] as const

const HEYMOMO_AVATAR_PALETTES = [
  { bgFrom: '#FDBA74', bgTo: '#F43F5E', blush: '#FFE4E6' },
  { bgFrom: '#FCD34D', bgTo: '#FB7185', blush: '#FFF1F2' },
  { bgFrom: '#FDA4AF', bgTo: '#EA580C', blush: '#FFEDD5' },
  { bgFrom: '#FB923C', bgTo: '#E11D48', blush: '#FFE4E6' }
] as const

export function getMuseColorwayIndex(seed: string): number {
  let hash = 0
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0
  }
  return hash % MUSE_AVATAR_COLORWAYS.length
}

export function getMuseColorway(seed: string): MuseAvatarColorway {
  return MUSE_AVATAR_COLORWAYS[getMuseColorwayIndex(seed)]!
}

interface MuseIsleLogoProps {
  size?: number
  className?: string
  title?: string
}

/**
 * Custom MuseIsle brand emblem mirroring `build/icon.svg` (Concept A — Porcelain Muse Isle):
 * Apple pearl-white squircle, translucent cerulean-to-cobalt floating glass island,
 * and 3D-shaded oat-cashmere Muse hooded plushie companion.
 */
export function MuseIsleLogo({ size = 28, className, title = 'MuseIsle' }: MuseIsleLogoProps) {
  const uid = useId().replace(/:/g, '')
  const bgId = `mi-bg-${uid}`
  const rimId = `mi-rim-${uid}`
  const poolId = `mi-pool-${uid}`
  const isleTopId = `mi-isle-top-${uid}`
  const isleGlassId = `mi-isle-glass-${uid}`
  const bodyId = `mi-body-${uid}`
  const bounceId = `mi-bounce-${uid}`
  const faceId = `mi-face-${uid}`
  const faceRimId = `mi-face-rim-${uid}`
  const dropId = `mi-drop-${uid}`

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 512 512"
      width={size}
      height={size}
      fill="none"
      role="img"
      aria-label={title}
      className={cn('shrink-0 select-none', className)}
      style={{
        filter: `drop-shadow(0 ${Math.max(1, Math.round(size * 0.04))}px ${Math.max(2, Math.round(size * 0.1))}px rgba(15, 23, 42, 0.16))`
      }}
    >
      <defs>
        <linearGradient id={bgId} x1="256" y1="24" x2="256" y2="488" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="56%" stopColor="#F7F8FA" />
          <stop offset="100%" stopColor="#E7ECF2" />
        </linearGradient>
        <linearGradient
          id={rimId}
          x1="256"
          y1="24"
          x2="256"
          y2="488"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="100%" stopColor="#CDD5E0" />
        </linearGradient>
        <radialGradient
          id={poolId}
          cx="0"
          cy="0"
          r="1"
          gradientUnits="userSpaceOnUse"
          gradientTransform="translate(256 362) rotate(90) scale(96 176)"
        >
          <stop offset="0%" stopColor="#007AFF" stopOpacity="0.25" />
          <stop offset="58%" stopColor="#32ADE6" stopOpacity="0.13" />
          <stop offset="100%" stopColor="#32ADE6" stopOpacity="0" />
        </radialGradient>
        <linearGradient
          id={isleTopId}
          x1="108"
          y1="292"
          x2="404"
          y2="392"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#64D2FF" />
          <stop offset="50%" stopColor="#007AFF" />
          <stop offset="100%" stopColor="#0055CC" />
        </linearGradient>
        <linearGradient
          id={isleGlassId}
          x1="256"
          y1="284"
          x2="256"
          y2="386"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.62" />
          <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0.06" />
        </linearGradient>
        <radialGradient
          id={bodyId}
          cx="0"
          cy="0"
          r="1"
          gradientUnits="userSpaceOnUse"
          gradientTransform="translate(218 150) rotate(56) scale(235 190)"
        >
          <stop offset="0%" stopColor="#F7EFE7" />
          <stop offset="38%" stopColor="#E7D6C6" />
          <stop offset="76%" stopColor="#D1BBA7" />
          <stop offset="100%" stopColor="#B99F8A" />
        </radialGradient>
        <linearGradient
          id={bounceId}
          x1="256"
          y1="286"
          x2="256"
          y2="344"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#64D2FF" stopOpacity="0" />
          <stop offset="100%" stopColor="#7AD7FF" stopOpacity="0.24" />
        </linearGradient>
        <radialGradient
          id={faceId}
          cx="0"
          cy="0"
          r="1"
          gradientUnits="userSpaceOnUse"
          gradientTransform="translate(248 190) rotate(90) scale(56 72)"
        >
          <stop offset="0%" stopColor="#FFFBF6" />
          <stop offset="68%" stopColor="#FCEFE4" />
          <stop offset="100%" stopColor="#EED8C6" />
        </radialGradient>
        <linearGradient
          id={faceRimId}
          x1="256"
          y1="158"
          x2="256"
          y2="236"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#A68B74" stopOpacity="0.58" />
          <stop offset="48%" stopColor="#C8AF99" stopOpacity="0.22" />
          <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0.65" />
        </linearGradient>
        <filter id={dropId} x="118" y="84" width="276" height="296" filterUnits="userSpaceOnUse">
          <feDropShadow dx="0" dy="14" stdDeviation="12" floodColor="#0C356E" floodOpacity="0.24" />
        </filter>
      </defs>

      <rect x="24" y="24" width="464" height="464" rx="108" fill={`url(#${bgId})`} />
      <rect
        x="26"
        y="26"
        width="460"
        height="460"
        rx="106"
        stroke={`url(#${rimId})`}
        strokeWidth="4"
      />

      <ellipse cx="256" cy="370" rx="172" ry="78" fill={`url(#${poolId})`} />

      <path
        d="M106 342 C106 308 173 284 256 284 C339 284 406 308 406 342 L406 360 C406 396 339 424 256 424 C173 424 106 396 106 360 Z"
        fill={`url(#${isleTopId})`}
      />
      <ellipse cx="256" cy="336" rx="148" ry="50" fill={`url(#${isleGlassId})`} />
      <ellipse
        cx="256"
        cy="336"
        rx="147"
        ry="49"
        stroke="#FFFFFF"
        strokeOpacity="0.58"
        strokeWidth="3"
      />
      <ellipse
        cx="256"
        cy="336"
        rx="102"
        ry="31"
        stroke="#FFFFFF"
        strokeOpacity="0.52"
        strokeWidth="3"
        fill="#FFFFFF"
        fillOpacity="0.14"
      />
      <ellipse cx="256" cy="338" rx="84" ry="22" fill="#0B2E66" fillOpacity="0.22" />

      <g filter={`url(#${dropId})`}>
        <path
          d="M256 100 C200 100 174 138 168 188 C162 234 150 278 156 306 C162 332 204 346 256 346 C308 346 350 332 356 306 C362 278 350 234 344 188 C338 138 312 100 256 100 Z"
          fill={`url(#${bodyId})`}
        />
        <path
          d="M256 100 C200 100 174 138 168 188 C162 234 150 278 156 306 C162 332 204 346 256 346 C308 346 350 332 356 306 C362 278 350 234 344 188 C338 138 312 100 256 100 Z"
          fill={`url(#${bounceId})`}
        />
        <path
          d="M256 102 C202 102 176 139 170 188 C164 234 152 277 158 305 C164 330 205 344 256 344 C307 344 348 330 354 305 C360 277 348 234 342 188 C336 139 310 102 256 102 Z"
          stroke="#FFFFFF"
          strokeOpacity="0.62"
          strokeWidth="3"
        />
      </g>

      <ellipse
        cx="222"
        cy="130"
        rx="28"
        ry="11"
        transform="rotate(-20 222 130)"
        fill="#FFFFFF"
        fillOpacity="0.45"
      />

      <rect
        x="193"
        y="159"
        width="126"
        height="78"
        rx="39"
        fill={`url(#${faceId})`}
        stroke={`url(#${faceRimId})`}
        strokeWidth="4"
      />

      <ellipse cx="215" cy="209" rx="11" ry="6.5" fill="#F29E96" fillOpacity="0.34" />
      <ellipse cx="297" cy="209" rx="11" ry="6.5" fill="#F29E96" fillOpacity="0.34" />

      <ellipse cx="230" cy="197" rx="8.5" ry="10.2" fill="#231B18" />
      <circle cx="227" cy="193.5" r="2.8" fill="#FFFFFF" fillOpacity="0.88" />
      <ellipse cx="282" cy="197" rx="8.5" ry="10.2" fill="#231B18" />
      <circle cx="279" cy="193.5" r="2.8" fill="#FFFFFF" fillOpacity="0.88" />

      <path
        d="M248 205 C250.5 212 261.5 212 264 205"
        stroke="#2B211D"
        strokeWidth="4.5"
        strokeLinecap="round"
        fill="none"
      />
    </svg>
  )
}

export interface MuseAvatarProps {
  accountId: string
  name: string
  /** Optional explicit platform provider; if omitted, resolves automatically from `useAppStore`. */
  provider?: AccountProvider
  /** Optional explicit avatar metadata; if omitted, resolves automatically from `useAppStore`. */
  avatar?: AccountAvatar | null
  size?: number
  className?: string
  statusDotClass?: string
  statusTitle?: string
  isStandalone?: boolean
  showStandalonePip?: boolean
}

/**
 * Multi-platform account avatar:
 * - `muse`: renders cached live Muse avatar (looping animated video or image) with plushie fallback.
 * - `hark`: renders a sleek charcoal/teal Hark geometric monogram avatar.
 * - `heymomo`: renders a warm peach-coral Hey Momo companion avatar.
 */
export function MuseAvatar({
  accountId,
  name,
  provider,
  avatar,
  size = 32,
  className,
  statusDotClass,
  statusTitle,
  isStandalone = false,
  showStandalonePip = false
}: MuseAvatarProps) {
  const uid = useId().replace(/:/g, '')
  const storeAccount = useAppStore((s) => s.accounts.find((a) => a.id === accountId))
  const resolvedProvider = resolveAccountProvider(provider ?? storeAccount?.provider)
  const resolvedAvatar =
    resolvedProvider === 'muse'
      ? avatar === undefined
        ? (storeAccount?.avatar ?? null)
        : avatar
      : null
  const avatarUrl = buildAccountAvatarUrl(resolvedAvatar)

  const [failedUrl, setFailedUrl] = useState<string | null>(null)
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)

  const canRenderMedia = Boolean(
    resolvedProvider === 'muse' && avatarUrl && resolvedAvatar && failedUrl !== avatarUrl
  )
  const isMediaLoaded = Boolean(canRenderMedia && loadedUrl === avatarUrl)

  useEffect(() => {
    const video = videoRef.current
    if (!video || !canRenderMedia || resolvedAvatar?.kind !== 'video') return
    video.muted = true
    video.defaultMuted = true
    const playPromise = video.play()
    if (playPromise && typeof playPromise.catch === 'function') {
      playPromise.catch(() => undefined)
    }
  }, [avatarUrl, canRenderMedia, resolvedAvatar?.kind])

  const seed = accountId || name
  const colorwayIndex = getMuseColorwayIndex(seed)
  const colorway = MUSE_AVATAR_COLORWAYS[colorwayIndex]!
  const harkPalette = HARK_AVATAR_PALETTES[colorwayIndex % HARK_AVATAR_PALETTES.length]!
  const momoPalette = HEYMOMO_AVATAR_PALETTES[colorwayIndex % HEYMOMO_AVATAR_PALETTES.length]!
  const bgClipId = `ma-clip-${uid}`
  const providerGradId = `ma-pgrad-${uid}`

  const dotSize = size <= 24 ? 8 : size <= 30 ? 9 : 10
  const lockSize = size <= 24 ? 11 : 13

  const plushBg = isStandalone ? '#F1F2F5' : colorway.plushBg
  const plushBody = isStandalone ? '#D4D6DC' : colorway.plushBody
  const plushRim = isStandalone ? '#B4B7C0' : colorway.plushRim
  const plushFace = isStandalone ? '#F9FAFB' : colorway.plushFace

  return (
    <span
      className={cn(
        'relative inline-flex shrink-0 select-none items-center justify-center',
        className
      )}
      style={{ width: size, height: size }}
      title={statusTitle || name}
    >
      {!isMediaLoaded && (
        <span
          className="block size-full overflow-hidden rounded-full ring-1 ring-black/8 dark:ring-white/14"
          style={{
            backgroundColor: resolvedProvider === 'muse' ? plushBg : undefined,
            boxShadow: '0 1px 2px rgba(0, 0, 0, 0.08)'
          }}
        >
          {resolvedProvider === 'hark' ? (
            <svg
              xmlns="http://www.w3.org/2000/svg"
              viewBox="0 0 100 100"
              width={size}
              height={size}
              fill="none"
              className="block size-full"
            >
              <defs>
                <linearGradient
                  id={providerGradId}
                  x1="12"
                  y1="8"
                  x2="88"
                  y2="92"
                  gradientUnits="userSpaceOnUse"
                >
                  <stop offset="0%" stopColor={harkPalette.bgFrom} />
                  <stop offset="100%" stopColor={harkPalette.bgTo} />
                </linearGradient>
              </defs>
              <circle cx="50" cy="50" r="50" fill={`url(#${providerGradId})`} />
              <rect x="27" y="25" width="11" height="50" rx="5.5" fill="#F8FAFC" />
              <rect x="62" y="25" width="11" height="50" rx="5.5" fill="#F8FAFC" />
              <rect x="38" y="44.5" width="24" height="11" rx="5.5" fill={harkPalette.accent} />
            </svg>
          ) : resolvedProvider === 'heymomo' ? (
            <svg
              xmlns="http://www.w3.org/2000/svg"
              viewBox="0 0 100 100"
              width={size}
              height={size}
              fill="none"
              className="block size-full"
            >
              <defs>
                <linearGradient
                  id={providerGradId}
                  x1="12"
                  y1="10"
                  x2="88"
                  y2="90"
                  gradientUnits="userSpaceOnUse"
                >
                  <stop offset="0%" stopColor={momoPalette.bgFrom} />
                  <stop offset="100%" stopColor={momoPalette.bgTo} />
                </linearGradient>
              </defs>
              <circle cx="50" cy="50" r="50" fill={`url(#${providerGradId})`} />
              <circle cx="50" cy="52" r="28" fill="#FFFDFC" fillOpacity="0.95" />
              <circle cx="38" cy="55" r="4.2" fill={momoPalette.blush} />
              <circle cx="62" cy="55" r="4.2" fill={momoPalette.blush} />
              <circle cx="41.5" cy="48.5" r="3.2" fill="#291E1C" />
              <circle cx="58.5" cy="48.5" r="3.2" fill="#291E1C" />
              <path
                d="M44.5 57.5 Q50 62.5 55.5 57.5"
                stroke="#291E1C"
                strokeWidth="3"
                strokeLinecap="round"
                fill="none"
              />
            </svg>
          ) : (
            <svg
              xmlns="http://www.w3.org/2000/svg"
              viewBox="0 0 100 100"
              width={size}
              height={size}
              fill="none"
              className="block size-full"
            >
              <defs>
                <clipPath id={bgClipId}>
                  <circle cx="50" cy="50" r="50" />
                </clipPath>
              </defs>
              <g clipPath={`url(#${bgClipId})`}>
                <rect width="100" height="100" fill={plushBg} />
                {/* Plushie shoulders */}
                <path d="M18 104 C18 68 28 53 50 53 C72 53 82 68 82 104 Z" fill={plushBody} />
                {/* Hooded head */}
                <rect
                  x="24"
                  y="16"
                  width="52"
                  height="49"
                  rx="24"
                  fill={plushBody}
                  stroke={plushRim}
                  strokeWidth="1.2"
                />
                {/* Recessed face oval */}
                <rect x="32.5" y="27" width="35" height="25.5" rx="12.75" fill={plushFace} />
                {/* Rosy cheeks */}
                <circle cx="38" cy="43.5" r="2.6" fill="#F2A7A0" fillOpacity="0.42" />
                <circle cx="62" cy="43.5" r="2.6" fill="#F2A7A0" fillOpacity="0.42" />
                {/* Glossy eyes & gentle smile */}
                <circle cx="43.2" cy="39.2" r="2.4" fill="#2C2520" />
                <circle cx="56.8" cy="39.2" r="2.4" fill="#2C2520" />
                <path
                  d="M46.5 44.2 Q50 47.6 53.5 44.2"
                  stroke="#2C2520"
                  strokeWidth="1.9"
                  strokeLinecap="round"
                  fill="none"
                />
              </g>
            </svg>
          )}
        </span>
      )}

      {canRenderMedia && avatarUrl && resolvedAvatar && (
        <span
          className={cn(
            'absolute inset-0 overflow-hidden rounded-full bg-surface ring-1 ring-black/8 transition-opacity duration-200 dark:ring-white/15',
            isMediaLoaded ? 'opacity-100' : 'pointer-events-none opacity-0'
          )}
          style={{
            boxShadow: '0 1px 3px rgba(0, 0, 0, 0.1)'
          }}
        >
          {resolvedAvatar.kind === 'video' ? (
            <video
              key={avatarUrl}
              ref={videoRef}
              src={avatarUrl}
              autoPlay
              loop
              muted
              playsInline
              preload="auto"
              disablePictureInPicture
              aria-hidden="true"
              onLoadedData={() => setLoadedUrl(avatarUrl)}
              onCanPlay={() => setLoadedUrl(avatarUrl)}
              onError={() => {
                setFailedUrl(avatarUrl)
                setLoadedUrl((prev) => (prev === avatarUrl ? null : prev))
              }}
              className="block size-full object-cover"
            />
          ) : (
            <img
              key={avatarUrl}
              src={avatarUrl}
              alt={name}
              draggable={false}
              onLoad={() => setLoadedUrl(avatarUrl)}
              onError={() => {
                setFailedUrl(avatarUrl)
                setLoadedUrl((prev) => (prev === avatarUrl ? null : prev))
              }}
              className="block size-full object-cover"
            />
          )}
        </span>
      )}

      {/* Optional subtle top-left lock pip for standalone private space */}
      {isStandalone && showStandalonePip && (
        <span
          className="absolute -top-1 -left-1 z-10 grid place-items-center rounded-full border border-[var(--color-standalone-border)] bg-surface text-[var(--color-standalone-ink)] shadow-soft"
          style={{ width: lockSize, height: lockSize }}
          title="独立空间 · 对协作完全不可见"
        >
          <svg
            viewBox="0 0 12 12"
            width={Math.max(7, lockSize - 5)}
            height={Math.max(7, lockSize - 5)}
            fill="none"
          >
            <path
              d="M3.5 5.2V3.8a2.5 2.5 0 0 1 5 0v1.4M2.8 5.2h6.4c.44 0 .8.36.8.8v3.2c0 .44-.36.8-.8.8H2.8a.8.8 0 0 1-.8-.8V6c0-.44.36-.8.8-.8Z"
              stroke="currentColor"
              strokeWidth="1.25"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </span>
      )}

      {/* Optional live status indicator dot */}
      {statusDotClass && (
        <span
          className={cn(
            'absolute -right-0.5 -bottom-0.5 z-10 rounded-full ring-2 ring-surface',
            statusDotClass
          )}
          style={{ width: dotSize, height: dotSize }}
          title={statusTitle}
        />
      )}
    </span>
  )
}
