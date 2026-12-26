/**
 * Lightweight safe Markdown renderer for orchestrator, room, and memory content.
 */

import { Fragment, type ReactNode } from 'react'
import { cn } from '@/lib/cn'

interface MarkdownBlockProps {
  content: string
  className?: string
}

function renderInline(text: string): ReactNode[] {
  const tokens = text.split(/(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*)/g)
  return tokens.map((token, idx) => {
    if (token.startsWith('`') && token.endsWith('`') && token.length >= 2) {
      return (
        <code key={idx} className="rounded bg-sunken px-1.5 py-0.5 font-mono text-[12px] text-ink">
          {token.slice(1, -1)}
        </code>
      )
    }
    if (token.startsWith('**') && token.endsWith('**') && token.length >= 4) {
      return (
        <strong key={idx} className="font-semibold text-ink">
          {token.slice(2, -2)}
        </strong>
      )
    }
    if (token.startsWith('*') && token.endsWith('*') && token.length >= 2) {
      return (
        <em key={idx} className="italic">
          {token.slice(1, -1)}
        </em>
      )
    }
    return <Fragment key={idx}>{token}</Fragment>
  })
}

export function MarkdownBlock({ content, className }: MarkdownBlockProps) {
  const segments = content.split(/(```[\s\S]*?```)/g)

  return (
    <div className={cn('space-y-2 text-[13.5px] leading-relaxed text-ink', className)}>
      {segments.map((segment, segIdx) => {
        if (segment.startsWith('```') && segment.endsWith('```')) {
          const inner = segment.slice(3, -3)
          const firstNewline = inner.indexOf('\n')
          const lang = firstNewline !== -1 ? inner.slice(0, firstNewline).trim() : ''
          const code = firstNewline !== -1 ? inner.slice(firstNewline + 1) : inner
          return (
            <div key={segIdx} className="overflow-x-auto rounded-lg border border-line bg-sunken">
              {lang && (
                <div className="border-b border-line px-3 py-1 font-mono text-[10.5px] text-ink-muted">
                  {lang}
                </div>
              )}
              <pre className="p-3 font-mono text-[12px] leading-5 text-ink">
                <code>{code}</code>
              </pre>
            </div>
          )
        }

        const lines = segment.split('\n')
        const blocks: ReactNode[] = []
        let listItems: string[] = []

        const flushList = (keyPrefix: string) => {
          if (listItems.length === 0) return
          blocks.push(
            <ul key={`${keyPrefix}-ul`} className="list-disc space-y-1 pl-5 text-ink-secondary">
              {listItems.map((item, i) => (
                <li key={i}>{renderInline(item)}</li>
              ))}
            </ul>
          )
          listItems = []
        }

        lines.forEach((line, lineIdx) => {
          const key = `${segIdx}-${lineIdx}`
          const trimmed = line.trim()

          if (!trimmed) {
            flushList(key)
            return
          }

          if (trimmed.startsWith('### ')) {
            flushList(key)
            blocks.push(
              <h4 key={key} className="pt-1 text-[13.5px] font-semibold text-ink">
                {renderInline(trimmed.slice(4))}
              </h4>
            )
            return
          }

          if (trimmed.startsWith('## ')) {
            flushList(key)
            blocks.push(
              <h3 key={key} className="pt-1 text-[14.5px] font-semibold text-ink">
                {renderInline(trimmed.slice(3))}
              </h3>
            )
            return
          }

          if (trimmed.startsWith('# ')) {
            flushList(key)
            blocks.push(
              <h2 key={key} className="pt-1 text-[15.5px] font-semibold text-ink">
                {renderInline(trimmed.slice(2))}
              </h2>
            )
            return
          }

          if (/^[-*]\s+/.test(trimmed)) {
            listItems.push(trimmed.replace(/^[-*]\s+/, ''))
            return
          }

          if (trimmed.startsWith('> ')) {
            flushList(key)
            blocks.push(
              <blockquote
                key={key}
                className="border-l-2 border-accent-500/60 pl-3 text-ink-secondary"
              >
                {renderInline(trimmed.slice(2))}
              </blockquote>
            )
            return
          }

          flushList(key)
          blocks.push(
            <p key={key} className="whitespace-pre-wrap break-words text-ink">
              {renderInline(line)}
            </p>
          )
        })

        flushList(`${segIdx}-end`)
        return <Fragment key={segIdx}>{blocks}</Fragment>
      })}
    </div>
  )
}
