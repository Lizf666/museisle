/**
 * Multi-platform account avatar renderer with cached Muse live media and fallback SVG illustrations.
 *
 * Responsibility: resolve cached Muse avatar media or deterministic per-platform SVG avatars, plus status dots and standalone lock pips
 * Features: multi-platform account avatars, live Muse avatar cache display
 * Depends on: siteProviders, cn, useAppStore
 */

import { useEffect, useId, useRef, useState, type RefObject } from 'react'
import { resolveAccountProvider } from '@shared/siteProviders'
import type { AccountAvatar, AccountProvider } from '@shared/types'
import { cn } from '@/lib/cn'
import { useAppStore } from '@/store/useAppStore'
import {
  getMuseColorway,
  getMuseColorwayIndex,
  HARK_AVATAR_PALETTES,
  HEYMOMO_AVATAR_PALETTES,
  MUSE_AVATAR_COLORWAYS,
  type MuseAvatarColorway
} from './avatarPalettes'

export { getMuseColorway, getMuseColorwayIndex, MUSE_AVATAR_COLORWAYS, type MuseAvatarColorway }

export function buildAccountAvatarUrl(avatar: AccountAvatar | null | undefined): string | null {
  if (!avatar?.fileName) return null
  const version = avatar.sha256 ? avatar.sha256.slice(0, 12) : String(avatar.updatedAt || 0)
  return `museisle-avatar://cache/${encodeURIComponent(avatar.fileName)}?v=${encodeURIComponent(version)}`
}

function FallbackProviderArtwork(props: {
  provider: AccountProvider
  size: number
  colorwayIndex: number
  isStandalone: boolean
  uid: string
}) {
  const { provider, size, colorwayIndex, isStandalone, uid } = props
  const providerGradId = `ma-pgrad-${uid}`

  if (provider === 'hark') {
    const harkPalette = HARK_AVATAR_PALETTES[colorwayIndex % HARK_AVATAR_PALETTES.length]!
    return (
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
    )
  }

  if (provider === 'heymomo') {
    const momoPalette = HEYMOMO_AVATAR_PALETTES[colorwayIndex % HEYMOMO_AVATAR_PALETTES.length]!
    return (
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
    )
  }

  const colorway = MUSE_AVATAR_COLORWAYS[colorwayIndex]!
  const bgClipId = `ma-clip-${uid}`
  const plushBg = isStandalone ? '#F1F2F5' : colorway.plushBg
  const plushBody = isStandalone ? '#D4D6DC' : colorway.plushBody
  const plushRim = isStandalone ? '#B4B7C0' : colorway.plushRim
  const plushFace = isStandalone ? '#F9FAFB' : colorway.plushFace

  return (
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
        <path d="M18 104 C18 68 28 53 50 53 C72 53 82 68 82 104 Z" fill={plushBody} />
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
        <rect x="32.5" y="27" width="35" height="25.5" rx="12.75" fill={plushFace} />
        <circle cx="38" cy="43.5" r="2.6" fill="#F2A7A0" fillOpacity="0.42" />
        <circle cx="62" cy="43.5" r="2.6" fill="#F2A7A0" fillOpacity="0.42" />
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
  )
}

function AvatarMediaLayer(props: {
  avatarUrl: string
  kind: AccountAvatar['kind']
  name: string
  isMediaLoaded: boolean
  videoRef: RefObject<HTMLVideoElement | null>
  onLoaded: (url: string) => void
  onFailed: (url: string) => void
}) {
  return (
    <span
      className={cn(
        'absolute inset-0 overflow-hidden rounded-full bg-surface ring-1 ring-black/8 transition-opacity duration-200 dark:ring-white/15',
        props.isMediaLoaded ? 'opacity-100' : 'pointer-events-none opacity-0'
      )}
      style={{ boxShadow: '0 1px 3px rgba(0, 0, 0, 0.1)' }}
    >
      {props.kind === 'video' ? (
        <video
          key={props.avatarUrl}
          ref={props.videoRef}
          src={props.avatarUrl}
          autoPlay
          loop
          muted
          playsInline
          preload="auto"
          disablePictureInPicture
          aria-hidden="true"
          onLoadedData={() => props.onLoaded(props.avatarUrl)}
          onCanPlay={() => props.onLoaded(props.avatarUrl)}
          onError={() => props.onFailed(props.avatarUrl)}
          className="block size-full object-cover"
        />
      ) : (
        <img
          key={props.avatarUrl}
          src={props.avatarUrl}
          alt={props.name}
          draggable={false}
          onLoad={() => props.onLoaded(props.avatarUrl)}
          onError={() => props.onFailed(props.avatarUrl)}
          className="block size-full object-cover"
        />
      )}
    </span>
  )
}

function StandaloneLockPip({ lockSize }: { lockSize: number }) {
  return (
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

function useAutoplayAvatarVideo(
  videoRef: RefObject<HTMLVideoElement | null>,
  avatarUrl: string | null,
  canRenderMedia: boolean,
  kind: AccountAvatar['kind'] | undefined
) {
  useEffect(() => {
    const video = videoRef.current
    if (!video || !canRenderMedia || kind !== 'video') return
    video.muted = true
    video.defaultMuted = true
    const playPromise = video.play()
    if (playPromise && typeof playPromise.catch === 'function') {
      playPromise.catch(() => undefined)
    }
  }, [videoRef, avatarUrl, canRenderMedia, kind])
}

function resolveAvatarSizing(size: number): { dotSize: number; lockSize: number } {
  const dotSize = size <= 24 ? 8 : size <= 30 ? 9 : 10
  const lockSize = size <= 24 ? 11 : 13
  return { dotSize, lockSize }
}

function resolveMuseAvatarMetadata(opts: {
  provider?: AccountProvider
  storeProvider?: AccountProvider
  avatar?: AccountAvatar | null
  storeAvatar?: AccountAvatar | null
}) {
  const resolvedProvider = resolveAccountProvider(opts.provider ?? opts.storeProvider)
  const resolvedAvatar =
    resolvedProvider === 'muse'
      ? opts.avatar === undefined
        ? (opts.storeAvatar ?? null)
        : opts.avatar
      : null
  return { resolvedProvider, resolvedAvatar, avatarUrl: buildAccountAvatarUrl(resolvedAvatar) }
}

function resolveFallbackBackground(
  provider: AccountProvider,
  isStandalone: boolean,
  plushBg: string
): string | undefined {
  if (provider !== 'muse') return undefined
  return isStandalone ? '#F1F2F5' : plushBg
}

function StatusIndicatorDot({
  statusDotClass,
  dotSize,
  statusTitle
}: {
  statusDotClass?: string
  dotSize: number
  statusTitle?: string
}) {
  if (!statusDotClass) return null
  return (
    <span
      className={cn(
        'absolute -right-0.5 -bottom-0.5 z-10 rounded-full ring-2 ring-surface',
        statusDotClass
      )}
      style={{ width: dotSize, height: dotSize }}
      title={statusTitle}
    />
  )
}

function useAvatarMediaState(avatarUrl: string | null, resolvedAvatar: AccountAvatar | null) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null)
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)

  const canRenderMedia = Boolean(avatarUrl && resolvedAvatar && failedUrl !== avatarUrl)
  const isMediaLoaded = Boolean(canRenderMedia && loadedUrl === avatarUrl)

  useAutoplayAvatarVideo(videoRef, avatarUrl, canRenderMedia, resolvedAvatar?.kind)

  const handleFailed = (url: string) => {
    setFailedUrl(url)
    setLoadedUrl((prev) => (prev === url ? null : prev))
  }

  return { videoRef, canRenderMedia, isMediaLoaded, setLoadedUrl, handleFailed }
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
  const { resolvedProvider, resolvedAvatar, avatarUrl } = resolveMuseAvatarMetadata({
    provider,
    storeProvider: storeAccount?.provider,
    avatar,
    storeAvatar: storeAccount?.avatar
  })

  const media = useAvatarMediaState(avatarUrl, resolvedAvatar)
  const colorwayIndex = getMuseColorwayIndex(accountId || name)
  const colorway = MUSE_AVATAR_COLORWAYS[colorwayIndex]!
  const { dotSize, lockSize } = resolveAvatarSizing(size)
  const fallbackBg = resolveFallbackBackground(resolvedProvider, isStandalone, colorway.plushBg)

  return (
    <span
      className={cn(
        'relative inline-flex shrink-0 select-none items-center justify-center',
        className
      )}
      style={{ width: size, height: size }}
      title={statusTitle || name}
    >
      {!media.isMediaLoaded && (
        <span
          className="block size-full overflow-hidden rounded-full ring-1 ring-black/8 dark:ring-white/14"
          style={{ backgroundColor: fallbackBg, boxShadow: '0 1px 2px rgba(0, 0, 0, 0.08)' }}
        >
          <FallbackProviderArtwork
            provider={resolvedProvider}
            size={size}
            colorwayIndex={colorwayIndex}
            isStandalone={isStandalone}
            uid={uid}
          />
        </span>
      )}

      {media.canRenderMedia && avatarUrl && resolvedAvatar && (
        <AvatarMediaLayer
          avatarUrl={avatarUrl}
          kind={resolvedAvatar.kind}
          name={name}
          isMediaLoaded={media.isMediaLoaded}
          videoRef={media.videoRef}
          onLoaded={media.setLoadedUrl}
          onFailed={media.handleFailed}
        />
      )}

      {isStandalone && showStandalonePip && <StandaloneLockPip lockSize={lockSize} />}
      <StatusIndicatorDot
        statusDotClass={statusDotClass}
        dotSize={dotSize}
        statusTitle={statusTitle}
      />
    </span>
  )
}
