/**
 * Shared country-to-geo fingerprint presets used by both the main process
 * (proxy egress alignment, deterministic account fingerprints) and renderer UI.
 */

export interface GeoProfileSuggestion {
  timezone: string
  locale: string
  acceptLanguage: string
}

export interface GeoRegionPreset extends GeoProfileSuggestion {
  code: string
  label: string
  group: 'apac' | 'global'
}

export const GEO_REGION_PRESETS: readonly GeoRegionPreset[] = [
  // Asia-Pacific (prioritized)
  {
    code: 'HK',
    label: '中国香港 (HK · Asia/Hong_Kong · zh-HK)',
    group: 'apac',
    timezone: 'Asia/Hong_Kong',
    locale: 'zh-HK',
    acceptLanguage: 'zh-HK,zh;q=0.9,en-US;q=0.7,en;q=0.6'
  },
  {
    code: 'JP',
    label: '日本 (JP · Asia/Tokyo · ja-JP)',
    group: 'apac',
    timezone: 'Asia/Tokyo',
    locale: 'ja-JP',
    acceptLanguage: 'ja-JP,ja;q=0.9,en-US;q=0.7,en;q=0.6'
  },
  {
    code: 'SG',
    label: '新加坡 (SG · Asia/Singapore · en-SG)',
    group: 'apac',
    timezone: 'Asia/Singapore',
    locale: 'en-SG',
    acceptLanguage: 'en-SG,en-US;q=0.8,en;q=0.7'
  },
  {
    code: 'TW',
    label: '中国台湾 (TW · Asia/Taipei · zh-TW)',
    group: 'apac',
    timezone: 'Asia/Taipei',
    locale: 'zh-TW',
    acceptLanguage: 'zh-TW,zh;q=0.9,en-US;q=0.7,en;q=0.6'
  },
  {
    code: 'KR',
    label: '韩国 (KR · Asia/Seoul · ko-KR)',
    group: 'apac',
    timezone: 'Asia/Seoul',
    locale: 'ko-KR',
    acceptLanguage: 'ko-KR,ko;q=0.9,en-US;q=0.7,en;q=0.6'
  },
  {
    code: 'AU',
    label: '澳大利亚 (AU · Australia/Sydney · en-AU)',
    group: 'apac',
    timezone: 'Australia/Sydney',
    locale: 'en-AU',
    acceptLanguage: 'en-AU,en-US;q=0.8,en;q=0.7'
  },
  {
    code: 'NZ',
    label: '新西兰 (NZ · Pacific/Auckland · en-NZ)',
    group: 'apac',
    timezone: 'Pacific/Auckland',
    locale: 'en-NZ',
    acceptLanguage: 'en-NZ,en-US;q=0.8,en;q=0.7'
  },
  {
    code: 'IN',
    label: '印度 (IN · Asia/Kolkata · en-IN)',
    group: 'apac',
    timezone: 'Asia/Kolkata',
    locale: 'en-IN',
    acceptLanguage: 'en-IN,en-US;q=0.8,en;q=0.7'
  },
  {
    code: 'MY',
    label: '马来西亚 (MY · Asia/Kuala_Lumpur · en-MY)',
    group: 'apac',
    timezone: 'Asia/Kuala_Lumpur',
    locale: 'en-MY',
    acceptLanguage: 'en-MY,en-US;q=0.8,en;q=0.7'
  },
  {
    code: 'TH',
    label: '泰国 (TH · Asia/Bangkok · th-TH)',
    group: 'apac',
    timezone: 'Asia/Bangkok',
    locale: 'th-TH',
    acceptLanguage: 'th-TH,th;q=0.9,en-US;q=0.7,en;q=0.6'
  },
  {
    code: 'VN',
    label: '越南 (VN · Asia/Ho_Chi_Minh · vi-VN)',
    group: 'apac',
    timezone: 'Asia/Ho_Chi_Minh',
    locale: 'vi-VN',
    acceptLanguage: 'vi-VN,vi;q=0.9,en-US;q=0.7,en;q=0.6'
  },
  {
    code: 'PH',
    label: '菲律宾 (PH · Asia/Manila · en-PH)',
    group: 'apac',
    timezone: 'Asia/Manila',
    locale: 'en-PH',
    acceptLanguage: 'en-PH,en-US;q=0.8,en;q=0.7'
  },
  {
    code: 'ID',
    label: '印度尼西亚 (ID · Asia/Jakarta · id-ID)',
    group: 'apac',
    timezone: 'Asia/Jakarta',
    locale: 'id-ID',
    acceptLanguage: 'id-ID,id;q=0.9,en-US;q=0.7,en;q=0.6'
  },
  // Global / Europe & Americas
  {
    code: 'US',
    label: '美国西部 (US · America/Los_Angeles · en-US)',
    group: 'global',
    timezone: 'America/Los_Angeles',
    locale: 'en-US',
    acceptLanguage: 'en-US,en;q=0.9'
  },
  {
    code: 'CA',
    label: '加拿大 (CA · America/Toronto · en-CA)',
    group: 'global',
    timezone: 'America/Toronto',
    locale: 'en-CA',
    acceptLanguage: 'en-CA,en-US;q=0.8,en;q=0.7'
  },
  {
    code: 'GB',
    label: '英国 (GB · Europe/London · en-GB)',
    group: 'global',
    timezone: 'Europe/London',
    locale: 'en-GB',
    acceptLanguage: 'en-GB,en-US;q=0.8,en;q=0.7'
  },
  {
    code: 'DE',
    label: '德国 (DE · Europe/Berlin · de-DE)',
    group: 'global',
    timezone: 'Europe/Berlin',
    locale: 'de-DE',
    acceptLanguage: 'de-DE,de;q=0.9,en-US;q=0.7,en;q=0.6'
  },
  {
    code: 'NL',
    label: '荷兰 (NL · Europe/Amsterdam · nl-NL)',
    group: 'global',
    timezone: 'Europe/Amsterdam',
    locale: 'nl-NL',
    acceptLanguage: 'nl-NL,nl;q=0.9,en-US;q=0.7,en;q=0.6'
  },
  {
    code: 'FR',
    label: '法国 (FR · Europe/Paris · fr-FR)',
    group: 'global',
    timezone: 'Europe/Paris',
    locale: 'fr-FR',
    acceptLanguage: 'fr-FR,fr;q=0.9,en-US;q=0.7,en;q=0.6'
  },
  {
    code: 'CH',
    label: '瑞士 (CH · Europe/Zurich · de-CH)',
    group: 'global',
    timezone: 'Europe/Zurich',
    locale: 'de-CH',
    acceptLanguage: 'de-CH,de;q=0.9,en-US;q=0.7,en;q=0.6'
  },
  {
    code: 'SE',
    label: '瑞典 (SE · Europe/Stockholm · sv-SE)',
    group: 'global',
    timezone: 'Europe/Stockholm',
    locale: 'sv-SE',
    acceptLanguage: 'sv-SE,sv;q=0.9,en-US;q=0.7,en;q=0.6'
  },
  {
    code: 'IE',
    label: '爱尔兰 (IE · Europe/Dublin · en-IE)',
    group: 'global',
    timezone: 'Europe/Dublin',
    locale: 'en-IE',
    acceptLanguage: 'en-IE,en-GB;q=0.8,en;q=0.7'
  },
  {
    code: 'BR',
    label: '巴西 (BR · America/Sao_Paulo · pt-BR)',
    group: 'global',
    timezone: 'America/Sao_Paulo',
    locale: 'pt-BR',
    acceptLanguage: 'pt-BR,pt;q=0.9,en-US;q=0.7,en;q=0.6'
  }
] as const

const COUNTRY_GEO_MAP: Record<string, GeoProfileSuggestion> = {
  US: { timezone: 'America/Los_Angeles', locale: 'en-US', acceptLanguage: 'en-US,en;q=0.9' },
  CA: {
    timezone: 'America/Toronto',
    locale: 'en-CA',
    acceptLanguage: 'en-CA,en-US;q=0.8,en;q=0.7'
  },
  GB: { timezone: 'Europe/London', locale: 'en-GB', acceptLanguage: 'en-GB,en-US;q=0.8,en;q=0.7' },
  UK: { timezone: 'Europe/London', locale: 'en-GB', acceptLanguage: 'en-GB,en-US;q=0.8,en;q=0.7' },
  IE: { timezone: 'Europe/Dublin', locale: 'en-IE', acceptLanguage: 'en-IE,en-GB;q=0.8,en;q=0.7' },
  JP: {
    timezone: 'Asia/Tokyo',
    locale: 'ja-JP',
    acceptLanguage: 'ja-JP,ja;q=0.9,en-US;q=0.7,en;q=0.6'
  },
  SG: { timezone: 'Asia/Singapore', locale: 'en-SG', acceptLanguage: 'en-SG,en-US;q=0.8,en;q=0.7' },
  HK: {
    timezone: 'Asia/Hong_Kong',
    locale: 'zh-HK',
    acceptLanguage: 'zh-HK,zh;q=0.9,en-US;q=0.7,en;q=0.6'
  },
  TW: {
    timezone: 'Asia/Taipei',
    locale: 'zh-TW',
    acceptLanguage: 'zh-TW,zh;q=0.9,en-US;q=0.7,en;q=0.6'
  },
  KR: {
    timezone: 'Asia/Seoul',
    locale: 'ko-KR',
    acceptLanguage: 'ko-KR,ko;q=0.9,en-US;q=0.7,en;q=0.6'
  },
  MY: {
    timezone: 'Asia/Kuala_Lumpur',
    locale: 'en-MY',
    acceptLanguage: 'en-MY,en-US;q=0.8,en;q=0.7'
  },
  TH: {
    timezone: 'Asia/Bangkok',
    locale: 'th-TH',
    acceptLanguage: 'th-TH,th;q=0.9,en-US;q=0.7,en;q=0.6'
  },
  VN: {
    timezone: 'Asia/Ho_Chi_Minh',
    locale: 'vi-VN',
    acceptLanguage: 'vi-VN,vi;q=0.9,en-US;q=0.7,en;q=0.6'
  },
  PH: { timezone: 'Asia/Manila', locale: 'en-PH', acceptLanguage: 'en-PH,en-US;q=0.8,en;q=0.7' },
  ID: {
    timezone: 'Asia/Jakarta',
    locale: 'id-ID',
    acceptLanguage: 'id-ID,id;q=0.9,en-US;q=0.7,en;q=0.6'
  },
  DE: {
    timezone: 'Europe/Berlin',
    locale: 'de-DE',
    acceptLanguage: 'de-DE,de;q=0.9,en-US;q=0.7,en;q=0.6'
  },
  NL: {
    timezone: 'Europe/Amsterdam',
    locale: 'nl-NL',
    acceptLanguage: 'nl-NL,nl;q=0.9,en-US;q=0.7,en;q=0.6'
  },
  FR: {
    timezone: 'Europe/Paris',
    locale: 'fr-FR',
    acceptLanguage: 'fr-FR,fr;q=0.9,en-US;q=0.7,en;q=0.6'
  },
  CH: {
    timezone: 'Europe/Zurich',
    locale: 'de-CH',
    acceptLanguage: 'de-CH,de;q=0.9,en-US;q=0.7,en;q=0.6'
  },
  SE: {
    timezone: 'Europe/Stockholm',
    locale: 'sv-SE',
    acceptLanguage: 'sv-SE,sv;q=0.9,en-US;q=0.7,en;q=0.6'
  },
  NO: {
    timezone: 'Europe/Oslo',
    locale: 'nb-NO',
    acceptLanguage: 'nb-NO,nb;q=0.9,en-US;q=0.7,en;q=0.6'
  },
  FI: {
    timezone: 'Europe/Helsinki',
    locale: 'fi-FI',
    acceptLanguage: 'fi-FI,fi;q=0.9,en-US;q=0.7,en;q=0.6'
  },
  IT: {
    timezone: 'Europe/Rome',
    locale: 'it-IT',
    acceptLanguage: 'it-IT,it;q=0.9,en-US;q=0.7,en;q=0.6'
  },
  ES: {
    timezone: 'Europe/Madrid',
    locale: 'es-ES',
    acceptLanguage: 'es-ES,es;q=0.9,en-US;q=0.7,en;q=0.6'
  },
  PL: {
    timezone: 'Europe/Warsaw',
    locale: 'pl-PL',
    acceptLanguage: 'pl-PL,pl;q=0.9,en-US;q=0.7,en;q=0.6'
  },
  AU: {
    timezone: 'Australia/Sydney',
    locale: 'en-AU',
    acceptLanguage: 'en-AU,en-US;q=0.8,en;q=0.7'
  },
  NZ: {
    timezone: 'Pacific/Auckland',
    locale: 'en-NZ',
    acceptLanguage: 'en-NZ,en-US;q=0.8,en;q=0.7'
  },
  IN: { timezone: 'Asia/Kolkata', locale: 'en-IN', acceptLanguage: 'en-IN,en-US;q=0.8,en;q=0.7' },
  BR: {
    timezone: 'America/Sao_Paulo',
    locale: 'pt-BR',
    acceptLanguage: 'pt-BR,pt;q=0.9,en-US;q=0.7,en;q=0.6'
  },
  CN: {
    timezone: 'Asia/Shanghai',
    locale: 'zh-CN',
    acceptLanguage: 'zh-CN,zh;q=0.9,en-US;q=0.7,en;q=0.6'
  }
}

/** Default fallback geo profile when no proxy exit country has been detected yet (Asia-Pacific / Singapore). */
export const DEFAULT_GEO_COUNTRY = 'SG'

export const FALLBACK_GEO_PROFILE: GeoProfileSuggestion = {
  ...COUNTRY_GEO_MAP[DEFAULT_GEO_COUNTRY]!
}

export function normalizeCountryCode(country?: string): string | undefined {
  const code = country?.trim().toUpperCase()
  if (!code) return undefined
  if (code === 'UK') return 'GB'
  return code
}

export function lookupGeoProfileForCountry(
  country?: string
): (GeoProfileSuggestion & { regionCode: string }) | undefined {
  const code = normalizeCountryCode(country)
  if (!code) return undefined
  const hit = COUNTRY_GEO_MAP[code]
  if (!hit) return undefined
  return { regionCode: code, ...hit }
}

export function suggestGeoProfileForCountry(country?: string): GeoProfileSuggestion {
  const code = country?.trim().toUpperCase()
  if (code && COUNTRY_GEO_MAP[code]) {
    return { ...COUNTRY_GEO_MAP[code]! }
  }
  return { ...FALLBACK_GEO_PROFILE }
}

export function inferRegionCodeFromTimezone(timezone?: string): string | undefined {
  if (!timezone) return undefined
  const match = GEO_REGION_PRESETS.find((preset) => preset.timezone === timezone)
  if (match) return match.code
  for (const [code, profile] of Object.entries(COUNTRY_GEO_MAP)) {
    if (profile.timezone === timezone) {
      return code === 'UK' ? 'GB' : code
    }
  }
  return undefined
}
