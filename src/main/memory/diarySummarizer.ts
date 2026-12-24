/**
 * Daily diary summarizer backed by the configured Orchestrator OpenAI-compatible client.
 *
 * Compresses a day's raw timeline entries in `diaries/YYYY-MM-DD.md` into 5-10 concise
 * high-density bullets and extracts optional long-term `MEMORY.md` candidate highlights.
 */

import type { MemorySettings } from '@shared/types'
import type { OpenAiCompatClient } from '../orchestrator/openaiClient'
import type { MemoryStore } from './memoryStore'

export interface DiarySummaryResult {
  date: string
  summary: string
  memoryCandidates: string[]
}

export interface SummarizeDiaryOptions {
  appendMemoryHighlights?: boolean
  signal?: AbortSignal
}

export type ClientProvider = () => Promise<OpenAiCompatClient> | OpenAiCompatClient

const SUMMARIZER_SYSTEM_PROMPT = [
  'You are the daily memory distiller for MuseIsle.',
  'Given a day of team Muse task & activity logs, produce a concise structured summary.',
  'Output STRICTLY in this Markdown structure:',
  '### Summary',
  '- (5 to 10 concise, factual bullets covering key accomplishments, decisions, blockers, and which Muse handled what)',
  '',
  '### Memory Candidates',
  '- (0 to 3 durable long-term facts, user preferences, or Muse strengths worth keeping in MEMORY.md; write "- None" if nothing durable)'
].join('\n')

function parseSummarizerResponse(raw: string): { summary: string; memoryCandidates: string[] } {
  const trimmed = raw.trim()
  if (!trimmed) {
    return { summary: '- No summary generated.', memoryCandidates: [] }
  }

  const candidatesHeaderRe = /^#{2,3}\s*Memory Candidates\b.*$/im
  const match = candidatesHeaderRe.exec(trimmed)
  if (!match) {
    const cleaned = trimmed.replace(/^#{2,3}\s*Summary\b.*\r?\n/i, '').trim()
    return { summary: cleaned || trimmed, memoryCandidates: [] }
  }

  const summaryPart = trimmed
    .slice(0, match.index)
    .replace(/^#{2,3}\s*Summary\b.*\r?\n/i, '')
    .trim()
  const candidatesPart = trimmed.slice(match.index + match[0].length).trim()

  const candidates = candidatesPart
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('- ') || line.startsWith('* '))
    .map((line) => line.slice(2).trim())
    .filter((line) => line.length > 0 && !/^none\.?$/i.test(line) && !/^无\.?$/.test(line))

  return {
    summary: summaryPart || trimmed,
    memoryCandidates: candidates
  }
}

function formatDateKey(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export class DiarySummarizer {
  constructor(
    private readonly memoryStore: MemoryStore,
    private readonly getClient: ClientProvider
  ) {}

  async summarizeDate(date: string, options?: SummarizeDiaryOptions): Promise<DiarySummaryResult> {
    const rawDiary = this.memoryStore.readDiary(date).trim()
    if (!rawDiary) {
      return {
        date,
        summary: '- No activity recorded on this date.',
        memoryCandidates: []
      }
    }

    const client = await this.getClient()
    const response = await client.chatCompletion({
      messages: [
        { role: 'system', content: SUMMARIZER_SYSTEM_PROMPT },
        {
          role: 'user',
          content: `Please summarize the following MuseIsle daily diary for ${date}:\n\n${rawDiary}`
        }
      ],
      temperature: 0.2,
      maxTokens: 700,
      signal: options?.signal
    })

    const { summary, memoryCandidates } = parseSummarizerResponse(response.content)
    this.memoryStore.writeDiarySummary(date, summary)

    if (options?.appendMemoryHighlights && memoryCandidates.length > 0) {
      for (const candidate of memoryCandidates) {
        this.memoryStore.appendCoreMemory(`[${date}] ${candidate}`)
      }
    }

    return { date, summary, memoryCandidates }
  }

  /**
   * Auto-summarize yesterday's diary on startup if enabled and not yet summarized.
   */
  async maybeAutoSummarizeYesterday(
    settings: MemorySettings,
    now = new Date()
  ): Promise<DiarySummaryResult | null> {
    if (!settings.autoDailySummary) return null
    const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000)
    const dateKey = formatDateKey(yesterday)
    const diaries = this.memoryStore.listDiaries()
    const target = diaries.find((d) => d.date === dateKey)
    if (!target || target.entryCount === 0 || target.hasSummary) {
      return null
    }
    return await this.summarizeDate(dateKey)
  }
}
