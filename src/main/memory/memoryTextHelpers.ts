/**
 * Text formatting, tokenization, atomic file I/O, and date/ID validation for local Markdown memory.
 *
 * Responsibility: provide pure Markdown/token helpers and atomic text file I/O shared across memory modules
 * Features: long-term memory, daily diaries, BM25 keyword tokenization, standalone account line scrubbing
 * Depends on: node:crypto, node:fs, node:path, types, visibilityGuard
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { TaskRecord } from '@shared/types'
import { AccountNotFoundError } from '../security/visibilityGuard'

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
export const ACCOUNT_TAG_RE = /<!--\s*account:([^>\s]+)\s*-->/g
export const SAFE_ID_RE = /^[a-zA-Z0-9_-]+$/

export function formatDateKey(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export function formatTimeHHMM(date: Date): string {
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

export function accountTag(accountId: string): string {
  return `<!-- account:${accountId} -->`
}

export function stripHiddenAccountLines(md: string, hiddenIds: ReadonlySet<string>): string {
  if (hiddenIds.size === 0) return md
  return md
    .split(/\r?\n/)
    .filter((line) => {
      for (const hiddenId of hiddenIds) {
        if (line.includes(accountTag(hiddenId))) return false
      }
      return true
    })
    .join('\n')
}

export function sanitizeInline(text: string, maxLen = 280): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxLen) return collapsed
  return `${collapsed.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`
}

export function estimateTokens(text: string): number {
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

export function truncateToTokens(text: string, maxTokens: number): string {
  if (maxTokens <= 0) return ''
  if (estimateTokens(text) <= maxTokens) return text
  const ratio = maxTokens / Math.max(1, estimateTokens(text))
  const approxChars = Math.max(24, Math.floor(text.length * ratio * 0.92))
  return `${text.slice(0, approxChars).trimEnd()}\n... [truncated]`
}

export function writeTextAtomic(filePath: string, content: string): void {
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

export function readTextIfExists(filePath: string): string | null {
  try {
    return readFileSync(filePath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

export function validateSafeAccountId(accountId: string): string {
  const trimmed = accountId.trim()
  if (!trimmed || !SAFE_ID_RE.test(trimmed)) {
    throw new AccountNotFoundError()
  }
  return trimmed
}

export function validateDateKey(date: string): string {
  const trimmed = date.trim()
  if (!DATE_RE.test(trimmed)) {
    throw new Error(`Invalid diary date format (expected YYYY-MM-DD): ${date}`)
  }
  return trimmed
}

/**
 * Tokenize both Latin/alphanumeric words and CJK unigrams/bigrams for local BM25 scoring.
 */
export function tokenize(text: string): string[] {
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

export function extractSummarySection(diaryMarkdown: string): string {
  const match = diaryMarkdown.match(
    /^##\s+(?:Daily Summary|当日总结)\s*\r?\n([\s\S]*?)(?=^##\s+|$(?![\r\n]))/m
  )
  return match ? match[1]!.trim() : ''
}

export function countTimelineEntries(diaryMarkdown: string): number {
  let count = 0
  for (const line of diaryMarkdown.split(/\r?\n/)) {
    if (/^-\s+\*\*\d{2}:\d{2}\*\*/.test(line.trim())) count++
  }
  return count
}

export function sourceLabel(source: TaskRecord['source']): string {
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
