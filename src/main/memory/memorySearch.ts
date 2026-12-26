/**
 * Orchestrator context assembly, workspace brief builder, and local BM25 memory search.
 *
 * Responsibility: assemble token-budgeted Orchestrator/MCP contexts and rank memory/archive/diary search hits with strict standalone filtering
 * Features: Orchestrator workspace context, MCP workspace brief, local BM25 search
 * Depends on: node:fs, node:path, types, visibilityGuard, dispatcherPort, memoryTextHelpers
 */

import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { MemorySearchHit, MuseAccount } from '@shared/types'
import type { MuseLiveStateView } from '../orchestrator/dispatcherPort'
import { filterStandaloneAccounts, filterTeamAccounts } from '../security/visibilityGuard'
import {
  ACCOUNT_TAG_RE,
  DATE_RE,
  estimateTokens,
  extractSummarySection,
  formatDateKey,
  readTextIfExists,
  sanitizeInline,
  stripHiddenAccountLines,
  tokenize,
  truncateToTokens
} from './memoryTextHelpers'

export interface MemorySearchOptions {
  limit?: number
  dateFrom?: string
  dateTo?: string
  accounts?: readonly MuseAccount[]
}

export interface BuildContextOptions {
  tokenBudget?: number
  now?: Date
}

export interface MemoryPaths {
  coreMemoryPath: string
  musesDir: string
  diariesDir: string
  readCoreMemory: () => string
  readDiary: (date: string) => string
  getMuseArchivePath: (accountId: string) => string
}

interface SearchDoc {
  source: 'memory' | 'muse' | 'diary'
  fileName: string
  date?: string
  accountId?: string
  text: string
  tokens: string[]
  tf: Map<string, number>
}

const DAY_MS = 24 * 60 * 60 * 1000
const BM25_K1 = 1.5
const BM25_B = 0.75
const EXACT_PHRASE_BONUS = 1.5

export function buildOrchestratorContextDoc(
  paths: MemoryPaths,
  accounts: readonly MuseAccount[],
  liveStates: Record<string, MuseLiveStateView>,
  options?: BuildContextOptions
): string {
  const budget = Math.max(500, options?.tokenBudget ?? 2500)
  const now = options?.now ?? new Date()
  const todayKey = formatDateKey(now)
  const yesterdayKey = formatDateKey(new Date(now.getTime() - DAY_MS))

  // Hard airgap: only visible `team` accounts ever enter the Orchestrator context
  const teamAccounts = filterTeamAccounts(accounts)
  const hiddenAccountIds = new Set(filterStandaloneAccounts(accounts).map((a) => a.id))

  const rosterLines: string[] = [
    `## Visible Team Muses (${teamAccounts.length})`,
    teamAccounts.length === 0
      ? '(No team Muses configured yet.)'
      : teamAccounts
          .map((acc) => {
            const live = liveStates[acc.id]
            const state = live?.liveState ?? 'offline'
            const queued = live?.queuedCount ? `, queued=${live.queuedCount}` : ''
            const role = acc.roleNote.trim() || 'No manual role note specified'
            const archive = readTextIfExists(paths.getMuseArchivePath(acc.id)) ?? ''
            const recentLine = archive
              .split(/\r?\n/)
              .filter((l) => l.trim().startsWith('- ['))
              .slice(-1)[0]
            const recentSnippet = recentLine
              ? ` | Last activity: ${sanitizeInline(recentLine.replace(ACCOUNT_TAG_RE, ''), 120)}`
              : ''
            return `- **${acc.name}** (id=\`${acc.id}\`, state=${state}${queued}, health=${acc.health}) — Role: ${role}${recentSnippet}`
          })
          .join('\n')
  ]
  const rosterSection = truncateToTokens(rosterLines.join('\n'), Math.floor(budget * 0.35))
  let remaining = Math.max(0, budget - estimateTokens(rosterSection))

  const rawCore = stripHiddenAccountLines(paths.readCoreMemory(), hiddenAccountIds).trim()
  const coreBudget = Math.min(remaining, Math.floor(budget * 0.3))
  const coreSection =
    rawCore && coreBudget > 40
      ? `## Long-Term Memory (MEMORY.md)\n${truncateToTokens(rawCore, coreBudget)}`
      : ''
  remaining = Math.max(0, remaining - estimateTokens(coreSection))

  const rawYesterday = stripHiddenAccountLines(paths.readDiary(yesterdayKey), hiddenAccountIds)
  const yesterdaySummary = extractSummarySection(rawYesterday)
  const yesterdayBudget = Math.min(remaining, Math.floor(budget * 0.15))
  const yesterdaySection =
    yesterdaySummary && yesterdayBudget > 30
      ? `## Yesterday Summary (${yesterdayKey})\n${truncateToTokens(yesterdaySummary, yesterdayBudget)}`
      : ''
  remaining = Math.max(0, remaining - estimateTokens(yesterdaySection))

  const rawToday = stripHiddenAccountLines(paths.readDiary(todayKey), hiddenAccountIds).trim()
  const todaySection =
    rawToday && remaining > 40
      ? `## Today's Diary (${todayKey})\n${truncateToTokens(rawToday, remaining)}`
      : ''

  return [rosterSection, coreSection, yesterdaySection, todaySection]
    .filter((part) => part.length > 0)
    .join('\n\n')
}

export function buildWorkspaceBriefDoc(
  paths: MemoryPaths,
  days = 3,
  accounts?: readonly MuseAccount[],
  now = new Date()
): string {
  const safeDays = Math.max(1, Math.min(14, Math.round(days)))
  const hiddenIds = new Set(filterStandaloneAccounts(accounts ?? []).map((a) => a.id))

  const parts: string[] = []
  const core = stripHiddenAccountLines(paths.readCoreMemory(), hiddenIds).trim()
  if (core) {
    parts.push(`### Long-Term Memory\n${truncateToTokens(core, 900)}`)
  }

  const diarySections: string[] = []
  for (let i = 0; i < safeDays; i++) {
    const key = formatDateKey(new Date(now.getTime() - i * DAY_MS))
    const content = stripHiddenAccountLines(paths.readDiary(key), hiddenIds).trim()
    if (!content) continue
    const summary = extractSummarySection(content)
    if (summary) {
      diarySections.push(`#### ${key} (Summary)\n${truncateToTokens(summary, 350)}`)
    } else {
      diarySections.push(`#### ${key}\n${truncateToTokens(content, 450)}`)
    }
  }

  if (diarySections.length > 0) {
    parts.push(`### Recent Diaries (Last ${safeDays}d)\n${diarySections.join('\n\n')}`)
  } else {
    parts.push('### Recent Diaries\n(No diary entries recorded yet.)')
  }

  return parts.join('\n\n')
}

function buildSearchDoc(params: {
  source: 'memory' | 'muse' | 'diary'
  fileName: string
  rawText: string
  hiddenIds: ReadonlySet<string>
  date?: string
  accountId?: string
}): SearchDoc | null {
  const filteredText = stripHiddenAccountLines(params.rawText, params.hiddenIds)
  const tokens = tokenize(filteredText)
  if (tokens.length === 0) return null
  const tf = new Map<string, number>()
  for (const tok of tokens) {
    tf.set(tok, (tf.get(tok) ?? 0) + 1)
  }
  return {
    source: params.source,
    fileName: params.fileName,
    date: params.date,
    accountId: params.accountId,
    text: filteredText,
    tokens,
    tf
  }
}

function collectMuseSearchDocs(
  musesDir: string,
  teamIds: ReadonlySet<string> | null,
  hiddenIds: ReadonlySet<string>
): SearchDoc[] {
  if (!existsSync(musesDir)) return []
  const docs: SearchDoc[] = []
  for (const fileName of readdirSync(musesDir)) {
    if (!fileName.endsWith('.md')) continue
    const accountId = fileName.slice(0, -3)
    if (teamIds !== null && !teamIds.has(accountId)) continue
    const content = readTextIfExists(join(musesDir, fileName))
    if (!content) continue
    const doc = buildSearchDoc({
      source: 'muse',
      fileName: `muses/${fileName}`,
      rawText: content,
      hiddenIds,
      accountId
    })
    if (doc) docs.push(doc)
  }
  return docs
}

function collectDiarySearchDocs(
  diariesDir: string,
  hiddenIds: ReadonlySet<string>,
  opts?: MemorySearchOptions
): SearchDoc[] {
  if (!existsSync(diariesDir)) return []
  const docs: SearchDoc[] = []
  for (const fileName of readdirSync(diariesDir)) {
    if (!fileName.endsWith('.md')) continue
    const date = fileName.slice(0, -3)
    if (!DATE_RE.test(date)) continue
    if (opts?.dateFrom && date < opts.dateFrom) continue
    if (opts?.dateTo && date > opts.dateTo) continue
    const content = readTextIfExists(join(diariesDir, fileName))
    if (!content) continue
    const doc = buildSearchDoc({
      source: 'diary',
      fileName: `diaries/${fileName}`,
      rawText: content,
      hiddenIds,
      date
    })
    if (doc) docs.push(doc)
  }
  return docs
}

function scoreSearchDoc(params: {
  doc: SearchDoc
  queryTokens: readonly string[]
  lowerQuery: string
  df: ReadonlyMap<string, number>
  totalDocs: number
  avgDl: number
}): MemorySearchHit | null {
  const { doc, queryTokens, lowerQuery, df, totalDocs, avgDl } = params
  let score = 0
  for (const qTok of queryTokens) {
    const freq = doc.tf.get(qTok) ?? 0
    if (freq === 0) continue
    const docFreq = df.get(qTok) ?? 0
    const idf = Math.log(1 + (totalDocs - docFreq + 0.5) / (docFreq + 0.5))
    const denom = freq + BM25_K1 * (1 - BM25_B + BM25_B * (doc.tokens.length / Math.max(1, avgDl)))
    score += idf * ((freq * (BM25_K1 + 1)) / denom)
  }

  if (lowerQuery.length >= 2 && doc.text.toLowerCase().includes(lowerQuery)) {
    score += EXACT_PHRASE_BONUS
  }
  if (score <= 0) return null

  const matchingLine =
    doc.text.split(/\r?\n/).find((line) => {
      const lowerLine = line.toLowerCase()
      return lowerLine.includes(lowerQuery) || queryTokens.some((tok) => lowerLine.includes(tok))
    }) ?? doc.text.slice(0, 200)

  return {
    source: doc.source,
    fileName: doc.fileName,
    date: doc.date,
    accountId: doc.accountId,
    snippet: sanitizeInline(matchingLine.replace(ACCOUNT_TAG_RE, ''), 240),
    score: Number(score.toFixed(4))
  }
}

export function searchMemoryCorpus(
  paths: Pick<MemoryPaths, 'coreMemoryPath' | 'musesDir' | 'diariesDir'>,
  query: string,
  opts?: MemorySearchOptions
): MemorySearchHit[] {
  const queryTokens = Array.from(new Set(tokenize(query)))
  if (queryTokens.length === 0) return []

  const limit = Math.max(1, Math.min(50, opts?.limit ?? 10))
  const teamIds = opts?.accounts
    ? new Set(filterTeamAccounts(opts.accounts).map((a) => a.id))
    : null
  const hiddenIds = opts?.accounts
    ? new Set(filterStandaloneAccounts(opts.accounts).map((a) => a.id))
    : new Set<string>()

  const docs: SearchDoc[] = []
  const core = readTextIfExists(paths.coreMemoryPath)
  if (core) {
    const coreDoc = buildSearchDoc({
      source: 'memory',
      fileName: 'MEMORY.md',
      rawText: core,
      hiddenIds
    })
    if (coreDoc) docs.push(coreDoc)
  }
  docs.push(...collectMuseSearchDocs(paths.musesDir, teamIds, hiddenIds))
  docs.push(...collectDiarySearchDocs(paths.diariesDir, hiddenIds, opts))
  if (docs.length === 0) return []

  const avgDl = docs.reduce((acc, d) => acc + d.tokens.length, 0) / docs.length
  const df = new Map<string, number>()
  for (const qTok of queryTokens) {
    df.set(qTok, docs.filter((doc) => doc.tf.has(qTok)).length)
  }

  const lowerQuery = query.trim().toLowerCase()
  const hits: MemorySearchHit[] = []
  for (const doc of docs) {
    const hit = scoreSearchDoc({ doc, queryTokens, lowerQuery, df, totalDocs: docs.length, avgDl })
    if (hit) hits.push(hit)
  }

  hits.sort((aHit, bHit) => bHit.score - aHit.score)
  return hits.slice(0, limit)
}
