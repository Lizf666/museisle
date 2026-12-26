/**
 * Deterministic color palettes and colorway lookup helpers for multi-platform account avatars.
 *
 * Responsibility: provide Muse plushie, Hark monogram, and Hey Momo colorways keyed by account seed
 * Features: multi-platform account avatars
 * Depends on: none
 */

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

export const HARK_AVATAR_PALETTES = [
  { bgFrom: '#1E293B', bgTo: '#0F172A', accent: '#2DD4BF' },
  { bgFrom: '#164E63', bgTo: '#0F172A', accent: '#38BDF8' },
  { bgFrom: '#1F2937', bgTo: '#111827', accent: '#34D399' },
  { bgFrom: '#27272A', bgTo: '#09090B', accent: '#60A5FA' }
] as const

export const HEYMOMO_AVATAR_PALETTES = [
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
