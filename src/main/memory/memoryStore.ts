/**
 * Local transparent Markdown memory & daily diary store for MuseIsle.
 *
 * Responsibility: manage `MEMORY.md`, per-Muse archives, daily diaries, Track A/B recording, account purge, and delegate context/BM25 search
 * Features: long-term memory, daily diary timeline, standalone history purge, Orchestrator context & search
 * Depends on: node:fs, node:path, types, dispatcherPort, visibilityGuard, memoryTextHelpers, memorySearch
 */

import { existsSync, readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import type {
  DiaryEntrySummary,
  MemorySearchHit,
  MemorySettings,
  MuseAccount,
  MuseBridgeActivityEvent,
  TaskRecord
} from '@shared/types'
import type { MuseLiveStateView } from '../orchestrator/dispatcherPort'
import { assertTeamAccount, canRecordMemory } from '../security/visibilityGuard'
import {
  buildOrchestratorContextDoc,
  buildWorkspaceBriefDoc,
  searchMemoryCorpus,
  type BuildContextOptions,
  type MemoryPaths,
  type MemorySearchOptions
} from './memorySearch'
import {
  DATE_RE,
  SAFE_ID_RE,
  accountTag,
  countTimelineEntries,
  extractSummarySection,
  formatDateKey,
  formatTimeHHMM,
  readTextIfExists,
  sanitizeInline,
  sourceLabel,
  validateDateKey,
  validateSafeAccountId,
  writeTextAtomic
} from './memoryTextHelpers'

export type { BuildContextOptions, MemorySearchOptions }

export interface MemoryStoreOptions {
  dataDir?: string
  memoryDir?: string
}

export interface PurgeAccountMemoryResult {
  removedEntries: number
  deletedArchive: boolean
  scrubbedFiles: string[]
}

const MAX_MUSE_ARCHIVE_ENTRIES = 20

const DEFAULT_MEMORY_MD = `# MuseIsle Long-Term Memory

<!-- Curated preferences, ongoing projects, and team Muse collaboration notes. -->
`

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

  private getMemoryPaths(): MemoryPaths {
    return {
      coreMemoryPath: this.coreMemoryPath,
      musesDir: this.musesDir,
      diariesDir: this.diariesDir,
      readCoreMemory: () => this.readCoreMemory(),
      readDiary: (date) => this.readDiary(date),
      getMuseArchivePath: (accountId) => this.getMuseArchivePath(accountId)
    }
  }

  readCoreMemory(): string {
    return readTextIfExists(this.coreMemoryPath) ?? DEFAULT_MEMORY_MD
  }

  writeCoreMemory(markdown: string): void {
    writeTextAtomic(this.coreMemoryPath, markdown.endsWith('\n') ? markdown : `${markdown}\n`)
  }

  appendCoreMemory(entry: string, options?: { account?: MuseAccount }): boolean {
    if (options?.account && !canRecordMemory(options.account)) return false
    const clean = entry.trim()
    if (!clean) return false
    const current = this.readCoreMemory().trimEnd()
    const tag = options?.account ? ` ${accountTag(options.account.id)}` : ''
    const bullet = clean.startsWith('-') ? `${clean}${tag}` : `- ${clean}${tag}`
    this.writeCoreMemory(`${current}\n${bullet}\n`)
    return true
  }

  readMuseArchive(accountId: string, accounts?: readonly MuseAccount[]): string {
    if (accounts) assertTeamAccount(accounts, accountId)
    return readTextIfExists(this.getMuseArchivePath(accountId)) ?? ''
  }

  private upsertMuseArchiveEntry(account: MuseAccount, entryLine: string): void {
    if (!canRecordMemory(account)) return
    const filePath = this.getMuseArchivePath(account.id)
    const existing = readTextIfExists(filePath) ?? ''

    const existingEntries: string[] = []
    for (const line of existing.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed.startsWith('- ')) existingEntries.push(trimmed)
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
    return readTextIfExists(this.getDiaryPath(date)) ?? ''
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

    const next = /^##\s+Timeline\b/m.test(existing)
      ? `${existing.trimEnd()}\n${line.trim()}\n`
      : `${existing.trimEnd()}\n\n## Timeline\n\n${line.trim()}\n`
    writeTextAtomic(filePath, next)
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

    const summarySectionRe =
      /^##\s+(?:Daily Summary|当日总结)\s*\r?\n[\s\S]*?(?=^##\s+|$(?![\r\n]))/m
    if (summarySectionRe.test(existing)) {
      this.writeDiary(dateKey, existing.replace(summarySectionRe, `${summaryBlock}\n`))
      return
    }

    // Insert Daily Summary right after the H1 heading if present
    const h1Match = existing.match(/^#\s+[^\r\n]+\r?\n/)
    if (h1Match) {
      const afterH1 = existing.slice(h1Match[0].length).replace(/^\r?\n/, '')
      this.writeDiary(dateKey, `${h1Match[0]}\n${summaryBlock}\n${afterH1}`)
    } else {
      this.writeDiary(dateKey, `# Daily Diary: ${dateKey}\n\n${summaryBlock}\n${existing}`)
    }
  }

  /**
   * Track A: Record dispatched tasks (from Orchestrator, Rooms, or MCP) for `team` accounts.
   * Strictly refuses any `standalone` account.
   */
  recordDispatchedTask(task: TaskRecord, account: MuseAccount): boolean {
    if (!canRecordMemory(account)) return false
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
    if (settings.manualObserverMode === 'off' || !canRecordMemory(account)) return false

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

  purgeAccountMemory(accountId: string): PurgeAccountMemoryResult {
    let removedEntries = 0
    let deletedArchive = false
    const scrubbedFiles: string[] = []

    const safeId = accountId.trim()
    if (!safeId) return { removedEntries: 0, deletedArchive: false, scrubbedFiles: [] }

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

    scrubFile(this.coreMemoryPath)
    if (existsSync(this.diariesDir)) {
      for (const fileName of readdirSync(this.diariesDir)) {
        if (fileName.endsWith('.md')) scrubFile(join(this.diariesDir, fileName))
      }
    }

    return { removedEntries, deletedArchive, scrubbedFiles }
  }

  buildOrchestratorContext(
    accounts: readonly MuseAccount[],
    liveStates: Record<string, MuseLiveStateView>,
    options?: BuildContextOptions
  ): string {
    return buildOrchestratorContextDoc(this.getMemoryPaths(), accounts, liveStates, options)
  }

  getWorkspaceBrief(days = 3, accounts?: readonly MuseAccount[], now = new Date()): string {
    return buildWorkspaceBriefDoc(this.getMemoryPaths(), days, accounts, now)
  }

  searchMemory(query: string, opts?: MemorySearchOptions): MemorySearchHit[] {
    return searchMemoryCorpus(this.getMemoryPaths(), query, opts)
  }
}
