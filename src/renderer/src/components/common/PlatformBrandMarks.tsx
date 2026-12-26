/**
 * SVG brand emblem and per-platform provider icon marks.
 *
 * Responsibility: render MuseIsle brand logo, small platform badges, and hero platform marks
 * Features: multi-platform branding (Muse, Hark, Hey Momo)
 * Depends on: siteProviders, cn
 */

import { useId } from 'react'
import { resolveAccountProvider } from '@shared/siteProviders'
import type { AccountProvider } from '@shared/types'
import { cn } from '@/lib/cn'

export interface ProviderIconProps {
  provider?: AccountProvider | null
  size?: number
  className?: string
}

function HarkProviderBadge({
  uid,
  size,
  className
}: {
  uid: string
  size: number
  className?: string
}) {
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

function HeyMomoProviderBadge({
  uid,
  size,
  className
}: {
  uid: string
  size: number
  className?: string
}) {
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

function MuseProviderBadge({
  uid,
  size,
  className
}: {
  uid: string
  size: number
  className?: string
}) {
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

/**
 * Crisp platform badge icon for sidebar group headers, create modal cards, and viewport pills.
 */
export function ProviderIcon({ provider, size = 14, className }: ProviderIconProps) {
  const resolved = resolveAccountProvider(provider)
  const uid = useId().replace(/:/g, '')
  if (resolved === 'hark') return <HarkProviderBadge uid={uid} size={size} className={className} />
  if (resolved === 'heymomo') {
    return <HeyMomoProviderBadge uid={uid} size={size} className={className} />
  }
  return <MuseProviderBadge uid={uid} size={size} className={className} />
}

interface LogoGradientIds {
  bgId: string
  rimId: string
  poolId: string
  isleTopId: string
  isleGlassId: string
  bodyId: string
  bounceId: string
  faceId: string
  faceRimId: string
  dropId: string
}

function MuseIsleLogoDefs({ ids }: { ids: LogoGradientIds }) {
  return (
    <defs>
      <linearGradient
        id={ids.bgId}
        x1="256"
        y1="24"
        x2="256"
        y2="488"
        gradientUnits="userSpaceOnUse"
      >
        <stop offset="0%" stopColor="#FFFFFF" />
        <stop offset="56%" stopColor="#F7F8FA" />
        <stop offset="100%" stopColor="#E7ECF2" />
      </linearGradient>
      <linearGradient
        id={ids.rimId}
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
        id={ids.poolId}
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
        id={ids.isleTopId}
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
        id={ids.isleGlassId}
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
        id={ids.bodyId}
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
        id={ids.bounceId}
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
        id={ids.faceId}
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
        id={ids.faceRimId}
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
      <filter id={ids.dropId} x="118" y="84" width="276" height="296" filterUnits="userSpaceOnUse">
        <feDropShadow dx="0" dy="14" stdDeviation="12" floodColor="#0C356E" floodOpacity="0.24" />
      </filter>
    </defs>
  )
}

export interface MuseIsleLogoProps {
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
  const ids: LogoGradientIds = {
    bgId: `mi-bg-${uid}`,
    rimId: `mi-rim-${uid}`,
    poolId: `mi-pool-${uid}`,
    isleTopId: `mi-isle-top-${uid}`,
    isleGlassId: `mi-isle-glass-${uid}`,
    bodyId: `mi-body-${uid}`,
    bounceId: `mi-bounce-${uid}`,
    faceId: `mi-face-${uid}`,
    faceRimId: `mi-face-rim-${uid}`,
    dropId: `mi-drop-${uid}`
  }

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
      <MuseIsleLogoDefs ids={ids} />

      <rect x="24" y="24" width="464" height="464" rx="108" fill={`url(#${ids.bgId})`} />
      <rect
        x="26"
        y="26"
        width="460"
        height="460"
        rx="106"
        stroke={`url(#${ids.rimId})`}
        strokeWidth="4"
      />

      <ellipse cx="256" cy="370" rx="172" ry="78" fill={`url(#${ids.poolId})`} />

      <path
        d="M106 342 C106 308 173 284 256 284 C339 284 406 308 406 342 L406 360 C406 396 339 424 256 424 C173 424 106 396 106 360 Z"
        fill={`url(#${ids.isleTopId})`}
      />
      <ellipse cx="256" cy="336" rx="148" ry="50" fill={`url(#${ids.isleGlassId})`} />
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

      <g filter={`url(#${ids.dropId})`}>
        <path
          d="M256 100 C200 100 174 138 168 188 C162 234 150 278 156 306 C162 332 204 346 256 346 C308 346 350 332 356 306 C362 278 350 234 344 188 C338 138 312 100 256 100 Z"
          fill={`url(#${ids.bodyId})`}
        />
        <path
          d="M256 100 C200 100 174 138 168 188 C162 234 150 278 156 306 C162 332 204 346 256 346 C308 346 350 332 356 306 C362 278 350 234 344 188 C338 138 312 100 256 100 Z"
          fill={`url(#${ids.bounceId})`}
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
        fill={`url(#${ids.faceId})`}
        stroke={`url(#${ids.faceRimId})`}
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

/**
 * Large brand mark shown while a platform viewport container initializes.
 */
export function ProviderHeroMark({
  provider,
  size = 40,
  className
}: {
  provider: AccountProvider
  size?: number
  className?: string
}) {
  if (provider === 'muse') {
    return <MuseIsleLogo size={size} className={cn('mx-auto opacity-85', className)} />
  }
  return (
    <ProviderIcon provider={provider} size={size} className={cn('mx-auto opacity-90', className)} />
  )
}
