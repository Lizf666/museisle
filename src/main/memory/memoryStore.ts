/**
 * Local transparent Markdown memory & daily diary store for MuseIsle.
 *
 * Directory layout under `<userData>/memory/`:
 * - `MEMORY.md`                 Long-term memory (user preferences, ongoing projects, team notes)
 * - `muses/<accountId>.md`      Per-team-Muse profile + rolling last 20 task/activity summaries
 * - `diaries/YYYY-MM-DD.md`     Daily timeline entries + daily summary section
 *
 * Security invariants:
 * - Strictly enforces `canRecordMemory(account)` via `VisibilityGuard`.
 * - `standalone` accounts NEVER have files created, appended, or read here.
 * - Track B manual activity observer defaults to `'off'` and is a strict no-op when `'off'`.
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import type {
  DiaryEntrySummary,
  MemorySearchHit,
  MemorySettings,
  MuseAccount,
  MuseBridgeActivityEvent,
  TaskRecord
} from '@shared/types'
import {
  AccountNotFoundError,
  assertTeamAccount,
  canRecordMemory,
  filterTeamAccounts
} from '../security/visibilityGuard'
import type { MuseLiveStateView } from '../orchestrator/dispatcherPort'

export interface MemoryStoreOptions {
  dataDir?: string
  memoryDir?: string
}

export interface MemorySearchOptions {
  limit?: number
  dateFrom?: string
  dateTo?: string
  accounts?: readonly MuseAccount[]
}

export interface PurgeAccountMemoryResult {
  removedEntries: number
  deletedArchive: boolean
  scrubbedFiles: string[]
}

export interface BuildContextOptions {
  tokenBudget?: number
  now?: Date
}

const MAX_MUSE_ARCHIVE_ENTRIES = 20
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const ACCOUNT_TAG_RE = /<!--\s*account:([^>\s]+)\s*-->/g
const SAFE_ID_RE = /^[a-zA-Z0-9_-]+$/

const DEFAULT_MEMORY_MD = `# MuseIsle Long-Term Memory

<!-- Curated preferences, ongoing projects, and team Muse collaboration notes. -->
`

function formatDateKey(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function formatTimeHHMM(date: Date): string {
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

function accountTag(accountId: string): string {
  return `<!-- account:${accountId} -->`
}

function sanitizeInline(text: string, maxLen = 280): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxLen) return collapsed
  return `${collapsed.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`
}

function estimateTokens(text: string): number {
  if (!text) return 0
  let cjkCount = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjkCount++
    }
  }
  const nonCjkLen = text.length - cjkCount
  return Math.ceil(cjkCount * 1.4 + nonCjkLen / 3.8)
}

function truncateToTokens(text: string, maxTokens: number): string {
  if (maxTokens <= 0) return ''
  if (estimateTokens(text) <= maxTokens) return text
  const ratio = maxTokens / Math.max(1, estimateTokens(text))
  const approxChars = Math.max(24, Math.floor(text.length * ratio * 0.92))
  return `${text.slice(0, approxChars).trimEnd()}\n... [truncated]`
}

function writeTextAtomic(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, content, 'utf8')
    renameSync(tmp, filePath)
  } catch (err) {
    try {
      unlinkSync(tmp)
    } catch {
      /* ignore */
    }
    throw err
  }
}

function readTextIfExists(filePath: string): string | null {
  try {
    return readFileSync(filePath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

function validateSafeAccountId(accountId: string): string {
  const trimmed = accountId.trim()
  if (!trimmed || !SAFE_ID_RE.test(trimmed)) {
    throw new AccountNotFoundError()
  }
  return trimmed
}

function validateDateKey(date: string): string {
  const trimmed = date.trim()
  if (!DATE_RE.test(trimmed)) {
    throw new Error(`Invalid diary date format (expected YYYY-MM-DD): ${date}`)
  }
  return trimmed
}

/**
 * Tokenize both Latin/alphanumeric words and CJK unigrams/bigrams for local BM25 scoring.
 */
function tokenize(text: string): string[] {
  const lower = text.toLowerCase()
  const tokens: string[] = []
  const latinMatches = lower.match(/[a-z0-9_]+/g)
  if (latinMatches) {
    for (const w of latinMatches) {
      if (w.length >= 2) tokens.push(w)
    }
  }
  const cjkRuns = lower.match(/[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff\uac00-\ud7af]+/g)
  if (cjkRuns) {
    for (const run of cjkRuns) {
      for (let i = 0; i < run.length; i++) {
        tokens.push(run[i]!)
        if (i + 1 < run.length) {
          tokens.push(run.slice(i, i + 2))
        }
      }
    }
  }
  return tokens
}

function extractSummarySection(diaryMarkdown: string): string {
  const match = diaryMarkdown.match(
    /^##\s+(?:Daily Summary|当日总结)\s*\r?\n([\s\S]*?)(?=^##\s+|$(?![\r\n]))/m
  )
  if (!match) return ''
  return match[1]!.trim()
}

function countTimelineEntries(diaryMarkdown: string): number {
  const lines = diaryMarkdown.split(/\r?\n/)
  let count = 0
  for (const line of lines) {
    if (/^-\s+\*\*\d{2}:\d{2}\*\*/.test(line.trim())) {
      count++
    }
  }
  return count
}

function sourceLabel(source: TaskRecord['source']): string {
  switch (source) {
    case 'orchestrator':
      return 'Orchestrator'
    case 'room':
      return 'Room'
    case 'mcp_delegate':
      return 'MCP/Orchestrator'
    case 'mcp_direct':
      return 'MCP/Direct'
    case 'manual':
      return 'Manual'
  }
}

export class MemoryStore {
  private readonly memoryDir: string
  private readonly coreMemoryPath: string
  private readonly musesDir: string
  private readonly diariesDir: string

  constructor(dataDirOrOptions: string | MemoryStoreOptions) {
    if (typeof dataDirOrOptions === 'string') {
      this.memoryDir = join(dataDirOrOptions, 'memory')
    } else if (dataDirOrOptions.memoryDir) {
      this.memoryDir = dataDirOrOptions.memoryDir
    } else if (dataDirOrOptions.dataDir) {
      this.memoryDir = join(dataDirOrOptions.dataDir, 'memory')
    } else {
      throw new Error('MemoryStore requires either dataDir or memoryDir')
    }
    this.coreMemoryPath = join(this.memoryDir, 'MEMORY.md')
    this.musesDir = join(this.memoryDir, 'muses')
    this.diariesDir = join(this.memoryDir, 'diaries')
  }

  getMemoryDir(): string {
    return this.memoryDir
  }

  getCoreMemoryPath(): string {
    return this.coreMemoryPath
  }

  getMuseArchivePath(accountId: string): string {
    return join(this.musesDir, `${validateSafeAccountId(accountId)}.md`)
  }

  getDiaryPath(date: string): string {
    return join(this.diariesDir, `${validateDateKey(date)}.md`)
  }

  // ---------------------------------------------------------------------------
  // Long-Term Core Memory (`MEMORY.md`)
  // ---------------------------------------------------------------------------

  readCoreMemory(): string {
    const content = readTextIfExists(this.coreMemoryPath)
    return content ?? DEFAULT_MEMORY_MD
  }

  writeCoreMemory(markdown: string): void {
    writeTextAtomic(this.coreMemoryPath, markdown.endsWith('\n') ? markdown : `${markdown}\n`)
  }

  appendCoreMemory(entry: string, options?: { account?: MuseAccount }): boolean {
    if (options?.account && !canRecordMemory(options.account)) {
      return false
    }
    const clean = entry.trim()
    if (!clean) return false
    const current = this.readCoreMemory().trimEnd()
    const tag = options?.account ? ` ${accountTag(options.account.id)}` : ''
    const bullet = clean.startsWith('-') ? `${clean}${tag}` : `- ${clean}${tag}`
    this.writeCoreMemory(`${current}\n${bullet}\n`)
    return true
  }

  // ---------------------------------------------------------------------------
  // Per-Muse Archive (`muses/<accountId>.md`)
  // ---------------------------------------------------------------------------

  readMuseArchive(accountId: string, accounts?: readonly MuseAccount[]): string {
    if (accounts) {
      assertTeamAccount(accounts, accountId)
    }
    const path = this.getMuseArchivePath(accountId)
    return readTextIfExists(path) ?? ''
  }

  private upsertMuseArchiveEntry(account: MuseAccount, entryLine: string): void {
    if (!canRecordMemory(account)) return
    const filePath = this.getMuseArchivePath(account.id)
    const existing = readTextIfExists(filePath) ?? ''

    const existingEntries: string[] = []
    for (const line of existing.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed.startsWith('- ')) {
        existingEntries.push(trimmed)
      }
    }

    existingEntries.push(entryLine.trim())
    const rolling = existingEntries.slice(-MAX_MUSE_ARCHIVE_ENTRIES)

    const roleLine = account.roleNote.trim() || '(no role note)'
    const nextMarkdown = [
      `# Muse Archive: ${account.name}`,
      '',
      `- Account ID: \`${account.id}\``,
      `- Role Note: ${roleLine}`,
      '',
      '## Recent Activity (Last 20)',
      '',
      ...rolling,
      ''
    ].join('\n')

    writeTextAtomic(filePath, nextMarkdown)
  }

  // ---------------------------------------------------------------------------
  // Daily Diaries (`diaries/YYYY-MM-DD.md`)
  // ---------------------------------------------------------------------------

  listDiaries(): DiaryEntrySummary[] {
    if (!existsSync(this.diariesDir)) return []
    const files = readdirSync(this.diariesDir)
      .filter((name) => name.endsWith('.md') && DATE_RE.test(name.slice(0, -3)))
      .sort()
      .reverse()

    return files.map((fileName) => {
      const date = fileName.slice(0, -3)
      const filePath = join(this.diariesDir, fileName)
      const content = readTextIfExists(filePath) ?? ''
      return {
        date,
        filePath,
        entryCount: countTimelineEntries(content),
        hasSummary: extractSummarySection(content).length > 0
      }
    })
  }

  readDiary(date: string): string {
    const filePath = this.getDiaryPath(date)
    return readTextIfExists(filePath) ?? ''
  }

  writeDiary(date: string, markdown: string): void {
    const filePath = this.getDiaryPath(date)
    writeTextAtomic(filePath, markdown.endsWith('\n') ? markdown : `${markdown}\n`)
  }

  private appendDiaryTimelineLine(dateKey: string, line: string): void {
    const filePath = this.getDiaryPath(dateKey)
    const existing = readTextIfExists(filePath)
    if (!existing) {
      const fresh = [`# Daily Diary: ${dateKey}`, '', '## Timeline', '', line.trim(), ''].join('\n')
      writeTextAtomic(filePath, fresh)
      return
    }

    if (/^##\s+Timeline\b/m.test(existing)) {
      const next = `${existing.trimEnd()}\n${line.trim()}\n`
      writeTextAtomic(filePath, next)
    } else {
      const next = `${existing.trimEnd()}\n\n## Timeline\n\n${line.trim()}\n`
      writeTextAtomic(filePath, next)
    }
  }

  writeDiarySummary(date: string, summaryMarkdown: string): void {
    const dateKey = validateDateKey(date)
    const cleanSummary = summaryMarkdown.trim()
    const existing = this.readDiary(dateKey)
    const summaryBlock = `## Daily Summary\n\n${cleanSummary}\n`

    if (!existing) {
      this.writeDiary(dateKey, `# Daily Diary: ${dateKey}\n\n${summaryBlock}\n## Timeline\n`)
      return
    }

    const summarySectionRe = /^##\s+(?:Daily Summary|当日总结)\s*\r?\n[\s\S]*?(?=^##\s+|$(?![\r\n]))/m
    if (summarySectionRe.test(existing)) {
      const replaced = existing.replace(summarySectionRe, `${summaryBlock}\n`)
      this.writeDiary(dateKey, replaced)
      return
    }

    // Insert Daily Summary right after the H1 heading if present
    const h1Match = existing.match(/^#\s+[^\r\n]+\r?\n/)
    if (h1Match) {
      const afterH1 = existing.slice(h1Match[0].length).replace(/^\r?\n/, '')
      const updated = `${h1Match[0]}\n${summaryBlock}\n${afterH1}`
      this.writeDiary(dateKey, updated)
    } else {
      this.writeDiary(dateKey, `# Daily Diary: ${dateKey}\n\n${summaryBlock}\n${existing}`)
    }
  }

  // ---------------------------------------------------------------------------
  // Track A & Track B Collectors
  // ---------------------------------------------------------------------------

  /**
   * Track A: Record dispatched tasks (from Orchestrator, Rooms, or MCP) for `team` accounts.
   * Strictly refuses any `standalone` account.
   */
  recordDispatchedTask(task: TaskRecord, account: MuseAccount): boolean {
    if (!canRecordMemory(account)) {
      return false
    }
    const ts = new Date(task.completedAt ?? task.updatedAt ?? Date.now())
    const dateKey = formatDateKey(ts)
    const hhmm = formatTimeHHMM(ts)
    const src = sourceLabel(task.source)
    const promptBrief = sanitizeInline(task.title || task.prompt, 140)
    const outcome =
      task.status === 'completed'
        ? sanitizeInline(task.resultText || 'Completed without text output.', 220)
        : task.status === 'failed'
          ? `Failed: ${sanitizeInline(task.error || 'Unknown error', 160)}`
          : `Status: ${task.status}`

    const tag = accountTag(account.id)
    const diaryLine = `- **${hhmm}** [${src}] **${account.name}** — ${promptBrief} → ${outcome} ${tag}`
    const archiveLine = `- [${dateKey} ${hhmm}] [${src}] ${promptBrief} → ${outcome} ${tag}`

    this.appendDiaryTimelineLine(dateKey, diaryLine)
    this.upsertMuseArchiveEntry(account, archiveLine)
    return true
  }

  /**
   * Track B: Record optional passive manual chat activity for `team` accounts.
   * Strictly a no-op when `settings.manualObserverMode === 'off'` OR account is `standalone`.
   */
  recordManualActivity(
    event: MuseBridgeActivityEvent,
    account: MuseAccount,
    settings: MemorySettings
  ): boolean {
    if (settings.manualObserverMode === 'off') {
      return false
    }
    if (!canRecordMemory(account)) {
      return false
    }

    const ts = new Date(event.timestamp || Date.now())
    const dateKey = formatDateKey(ts)
    const hhmm = formatTimeHHMM(ts)
    const title = sanitizeInline(event.sessionTitle || 'Untitled session', 120)
    const tag = accountTag(account.id)

    let body: string
    if (settings.manualObserverMode === 'title_only') {
      body = `Session "${title}"`
    } else {
      const summary = event.summaryText ? sanitizeInline(event.summaryText, 200) : ''
      body = summary ? `Session "${title}" — ${summary}` : `Session "${title}"`
    }

    const diaryLine = `- **${hhmm}** [Manual] **${account.name}** — ${body} ${tag}`
    const archiveLine = `- [${dateKey} ${hhmm}] [Manual] ${body} ${tag}`

    this.appendDiaryTimelineLine(dateKey, diaryLine)
    this.upsertMuseArchiveEntry(account, archiveLine)
    return true
  }

  // ---------------------------------------------------------------------------
  // Purge (`team` -> `standalone` history erasure)
  // ---------------------------------------------------------------------------

  purgeAccountMemory(accountId: string): PurgeAccountMemoryResult {
    let removedEntries = 0
    let deletedArchive = false
    const scrubbedFiles: string[] = []

    const safeId = accountId.trim()
    if (!safeId) {
      return { removedEntries: 0, deletedArchive: false, scrubbedFiles: [] }
    }

    // 1. Delete muses/<accountId>.md
    if (SAFE_ID_RE.test(safeId)) {
      const archivePath = join(this.musesDir, `${safeId}.md`)
      if (existsSync(archivePath)) {
        const archiveContent = readTextIfExists(archivePath) ?? ''
        const archiveLines = archiveContent
          .split(/\r?\n/)
          .filter((l) => l.trim().startsWith('- ')).length
        removedEntries += Math.max(1, archiveLines)
        unlinkSync(archivePath)
        deletedArchive = true
        scrubbedFiles.push(archivePath)
      }
    }

    const tagNeedle = accountTag(safeId)
    const scrubFile = (filePath: string): void => {
      const content = readTextIfExists(filePath)
      if (content === null || !content.includes(tagNeedle)) return
      const lines = content.split(/\r?\n/)
      let fileRemoved = 0
      const kept = lines.filter((line) => {
        if (line.includes(tagNeedle)) {
          fileRemoved++
          return false
        }
        return true
      })
      if (fileRemoved > 0) {
        removedEntries += fileRemoved
        scrubbedFiles.push(filePath)
        writeTextAtomic(filePath, `${kept.join('\n').trimEnd()}\n`)
      }
    }

    // 2. Scrub MEMORY.md
    scrubFile(this.coreMemoryPath)

    // 3. Scrub all diaries/*.md
    if (existsSync(this.diariesDir)) {
      for (const fileName of readdirSync(this.diariesDir)) {
        if (!fileName.endsWith('.md')) continue
        scrubFile(join(this.diariesDir, fileName))
      }
    }

    return { removedEntries, deletedArchive, scrubbedFiles }
  }

  // ---------------------------------------------------------------------------
  // Context Assembly for Orchestrator (~2500 token budget)
  // ---------------------------------------------------------------------------

  buildOrchestratorContext(
    accounts: readonly MuseAccount[],
    liveStates: Record<string, MuseLiveStateView>,
    options?: BuildContextOptions
  ): string {
    const budget = Math.max(500, options?.tokenBudget ?? 2500)
    const now = options?.now ?? new Date()
    const todayKey = formatDateKey(now)
    const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000)
    const yesterdayKey = formatDateKey(yesterday)

    // Hard airgap: only visible `team` accounts ever enter the Orchestrator context
    const teamAccounts = filterTeamAccounts(accounts)
    const hiddenAccountIds = new Set(
      accounts.filter((a) => a.visibility !== 'team').map((a) => a.id)
    )

    const stripHiddenLines = (md: string): string => {
      if (hiddenAccountIds.size === 0) return md
      return md
        .split(/\r?\n/)
        .filter((line) => {
          for (const hiddenId of hiddenAccountIds) {
            if (line.includes(accountTag(hiddenId))) return false
          }
          return true
        })
        .join('\n')
    }

    // 1. Team Roster (priority 1, up to 35% of budget)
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
              const archive = readTextIfExists(this.getMuseArchivePath(acc.id)) ?? ''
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

    // 2. Core MEMORY.md (up to 30% of budget)
    const rawCore = stripHiddenLines(this.readCoreMemory()).trim()
    const coreBudget = Math.min(remaining, Math.floor(budget * 0.3))
    const coreSection =
      rawCore && coreBudget > 40
        ? `## Long-Term Memory (MEMORY.md)\n${truncateToTokens(rawCore, coreBudget)}`
        : ''
    remaining = Math.max(0, remaining - estimateTokens(coreSection))

    // 3. Yesterday's Summary (up to 15% of budget)
    const rawYesterday = stripHiddenLines(this.readDiary(yesterdayKey))
    const yesterdaySummary = extractSummarySection(rawYesterday)
    const yesterdayBudget = Math.min(remaining, Math.floor(budget * 0.15))
    const yesterdaySection =
      yesterdaySummary && yesterdayBudget > 30
        ? `## Yesterday Summary (${yesterdayKey})\n${truncateToTokens(yesterdaySummary, yesterdayBudget)}`
        : ''
    remaining = Math.max(0, remaining - estimateTokens(yesterdaySection))

    // 4. Today's Diary (remaining budget)
    const rawToday = stripHiddenLines(this.readDiary(todayKey)).trim()
    const todaySection =
      rawToday && remaining > 40
        ? `## Today's Diary (${todayKey})\n${truncateToTokens(rawToday, remaining)}`
        : ''

    return [rosterSection, coreSection, yesterdaySection, todaySection]
      .filter((part) => part.length > 0)
      .join('\n\n')
  }

  /**
   * Concise workspace brief for MCP `get_workspace_brief`.
   */
  getWorkspaceBrief(days = 3, accounts?: readonly MuseAccount[], now = new Date()): string {
    const safeDays = Math.max(1, Math.min(14, Math.round(days)))
    const hiddenIds = new Set(
      (accounts ?? []).filter((a) => a.visibility !== 'team').map((a) => a.id)
    )
    const clean = (text: string): string => {
      if (hiddenIds.size === 0) return text
      return text
        .split(/\r?\n/)
        .filter((line) => {
          for (const id of hiddenIds) {
            if (line.includes(accountTag(id))) return false
          }
          return true
        })
        .join('\n')
    }

    const parts: string[] = []
    const core = clean(this.readCoreMemory()).trim()
    if (core) {
      parts.push(`### Long-Term Memory\n${truncateToTokens(core, 900)}`)
    }

    const diarySections: string[] = []
    for (let i = 0; i < safeDays; i++) {
      const d = new Date(now.getTime() - i * 24 * 60 * 60 * 1000)
      const key = formatDateKey(d)
      const content = clean(this.readDiary(key)).trim()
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

  // ---------------------------------------------------------------------------
  // Lightweight Local BM25 / Keyword Search
  // ---------------------------------------------------------------------------

  searchMemory(query: string, opts?: MemorySearchOptions): MemorySearchHit[] {
    const queryTokens = Array.from(new Set(tokenize(query)))
    if (queryTokens.length === 0) return []

    const limit = Math.max(1, Math.min(50, opts?.limit ?? 10))
    const teamIds = opts?.accounts
      ? new Set(filterTeamAccounts(opts.accounts).map((a) => a.id))
      : null
    const hiddenIds = opts?.accounts
      ? new Set(opts.accounts.filter((a) => a.visibility !== 'team').map((a) => a.id))
      : new Set<string>()

    interface SearchDoc {
      source: 'memory' | 'muse' | 'diary'
      fileName: string
      date?: string
      accountId?: string
      text: string
      tokens: string[]
      tf: Map<string, number>
    }

    const docs: SearchDoc[] = []

    const pushDoc = (
      source: 'memory' | 'muse' | 'diary',
      fileName: string,
      rawText: string,
      meta?: { date?: string; accountId?: string }
    ): void => {
      // Scrub lines tagged with hidden/standalone accounts
      const filteredText =
        hiddenIds.size > 0
          ? rawText
              .split(/\r?\n/)
              .filter((line) => {
                for (const id of hiddenIds) {
                  if (line.includes(accountTag(id))) return false
                }
                return true
              })
              .join('\n')
          : rawText

      const tokens = tokenize(filteredText)
      if (tokens.length === 0) return
      const tf = new Map<string, number>()
      for (const tok of tokens) {
        tf.set(tok, (tf.get(tok) ?? 0) + 1)
      }
      docs.push({
        source,
        fileName,
        date: meta?.date,
        accountId: meta?.accountId,
        text: filteredText,
        tokens,
        tf
      })
    }

    // 1. MEMORY.md
    const core = readTextIfExists(this.coreMemoryPath)
    if (core) {
      pushDoc('memory', 'MEMORY.md', core)
    }

    // 2. muses/*.md (strictly team-only when `accounts` is provided)
    if (existsSync(this.musesDir)) {
      for (const fileName of readdirSync(this.musesDir)) {
        if (!fileName.endsWith('.md')) continue
        const accountId = fileName.slice(0, -3)
        if (teamIds !== null && !teamIds.has(accountId)) continue
        const content = readTextIfExists(join(this.musesDir, fileName))
        if (content) {
          pushDoc('muse', `muses/${fileName}`, content, { accountId })
        }
      }
    }

    // 3. diaries/YYYY-MM-DD.md
    if (existsSync(this.diariesDir)) {
      for (const fileName of readdirSync(this.diariesDir)) {
        if (!fileName.endsWith('.md')) continue
        const date = fileName.slice(0, -3)
        if (!DATE_RE.test(date)) continue
        if (opts?.dateFrom && date < opts.dateFrom) continue
        if (opts?.dateTo && date > opts.dateTo) continue
        const content = readTextIfExists(join(this.diariesDir, fileName))
        if (content) {
          pushDoc('diary', `diaries/${fileName}`, content, { date })
        }
      }
    }

    if (docs.length === 0) return []

    // BM25 parameters
    const k1 = 1.5
    const b = 0.75
    const avgDl = docs.reduce((acc, d) => acc + d.tokens.length, 0) / docs.length
    const df = new Map<string, number>()
    for (const qTok of queryTokens) {
      let count = 0
      for (const doc of docs) {
        if (doc.tf.has(qTok)) count++
      }
      df.set(qTok, count)
    }

    const hits: MemorySearchHit[] = []
    const lowerQuery = query.trim().toLowerCase()

    for (const doc of docs) {
      let score = 0
      for (const qTok of queryTokens) {
        const freq = doc.tf.get(qTok) ?? 0
        if (freq === 0) continue
        const docFreq = df.get(qTok) ?? 0
        const idf = Math.log(1 + (docs.length - docFreq + 0.5) / (docFreq + 0.5))
        const denom = freq + k1 * (1 - b + b * (doc.tokens.length / Math.max(1, avgDl)))
        score += idf * ((freq * (k1 + 1)) / denom)
      }

      // Bonus for exact phrase match
      if (lowerQuery.length >= 2 && doc.text.toLowerCase().includes(lowerQuery)) {
        score += 1.5
      }

      if (score <= 0) continue

      const matchingLine =
        doc.text
          .split(/\r?\n/)
          .find((line) => {
            const lowerLine = line.toLowerCase()
            if (lowerLine.includes(lowerQuery)) return true
            return queryTokens.some((tok) => lowerLine.includes(tok))
          }) ?? doc.text.slice(0, 200)

      hits.push({
        source: doc.source,
        fileName: doc.fileName,
        date: doc.date,
        accountId: doc.accountId,
        snippet: sanitizeInline(matchingLine.replace(ACCOUNT_TAG_RE, ''), 240),
        score: Number(score.toFixed(4))
      })
    }

    hits.sort((aHit, bHit) => bHit.score - aHit.score)
    return hits.slice(0, limit)
  }
}
