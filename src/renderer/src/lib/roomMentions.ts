/**
 * Pure `@mention` parsing and autocomplete query extraction for collaboration rooms.
 *
 * Responsibility: parse `@name` spans against team accounts while ignoring standalone accounts
 * Features: multi-account collaboration rooms (`@mention`)
 * Depends on: siteProviders (team-mode capability), types (domain contracts)
 */

import { providerSupportsTeamMode } from '@shared/siteProviders'
import type { MuseAccount } from '@shared/types'

const MENTION_START_BOUNDARY_RE = /[\s(（[【,，。.:：;；!！?？]/
const MENTION_END_BOUNDARY_RE = /[\s,，。.:：;；!！?？)）\]】]/

/**
 * Parse `@name` mentions in a group room message.
 * Strictly ignores any `standalone` or non-team-capable accounts even if passed in the input list.
 */
export function parseMentions(text: string, accounts: MuseAccount[]): MuseAccount[] {
  if (!text || accounts.length === 0) return []

  // Sort ALL accounts longest-first so a longer name (including a standalone name) consumes
  // the `@` span first and never falls through to a shorter prefix team account like `@Muse`.
  const sorted = [...accounts].sort((a, b) => b.name.length - a.name.length)
  const matchedIds = new Set<string>()
  const matched: MuseAccount[] = []

  const lowerText = text.toLowerCase()
  let cursor = 0
  while (cursor < lowerText.length) {
    const atIdx = lowerText.indexOf('@', cursor)
    if (atIdx === -1) break

    const charBefore = atIdx > 0 ? lowerText[atIdx - 1] : undefined
    const validStart = charBefore === undefined || MENTION_START_BOUNDARY_RE.test(charBefore)
    if (!validStart) {
      cursor = atIdx + 1
      continue
    }

    let consumedLength = 1
    for (const acc of sorted) {
      const token = `@${acc.name.toLowerCase()}`
      if (!lowerText.startsWith(token, atIdx)) continue
      const charAfter = lowerText[atIdx + token.length]
      if (charAfter !== undefined && !MENTION_END_BOUNDARY_RE.test(charAfter)) continue

      consumedLength = token.length
      if (providerSupportsTeamMode(acc) && acc.visibility === 'team' && !matchedIds.has(acc.id)) {
        matchedIds.add(acc.id)
        matched.push(acc)
      }
      break
    }

    cursor = atIdx + consumedLength
  }

  return matched
}

/**
 * Extract the active `@query` fragment immediately before the caret for room autocomplete.
 */
export function extractActiveMentionQuery(
  text: string,
  caretIndex: number
): { start: number; query: string } | null {
  const before = text.slice(0, caretIndex)
  const atIndex = before.lastIndexOf('@')
  if (atIndex === -1) return null
  if (atIndex > 0 && !/\s/.test(before[atIndex - 1]!)) return null
  const query = before.slice(atIndex + 1)
  if (/[\r\n]/.test(query)) return null
  return { start: atIndex, query }
}
