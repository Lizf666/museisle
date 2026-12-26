/**
 * Re-export hub for brand emblems, platform badges, and multi-platform account avatars.
 *
 * Responsibility: expose PlatformBrandMarks and AccountAvatar exports behind a stable common import path
 * Features: multi-platform branding and avatars
 * Depends on: PlatformBrandMarks, AccountAvatar
 */

export {
  buildAccountAvatarUrl,
  getMuseColorway,
  getMuseColorwayIndex,
  MUSE_AVATAR_COLORWAYS,
  MuseAvatar,
  type MuseAvatarColorway,
  type MuseAvatarProps
} from './AccountAvatar'
export {
  MuseIsleLogo,
  ProviderHeroMark,
  ProviderIcon,
  type MuseIsleLogoProps,
  type ProviderIconProps
} from './PlatformBrandMarks'
