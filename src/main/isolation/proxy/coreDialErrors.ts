/**
 * Per-listener Mihomo core TCP dial error tracker.
 *
 * Responsibility: parse core log lines to attribute real dial failures back to local loopback listeners
 * Features: node error diagnostics, proxy health checks
 * Depends on: node:timers/promises
 */

import { setTimeout as sleep } from 'node:timers/promises'

/**
 * Why the core could not reach a node, per loopback listener URL. A client of the listener only sees its
 * connection close, so the real cause (refused, DNS, bad REALITY key...) exists nowhere but in the core's log.
 */
const lastDialError = new Map<string, { message: string; at: number } | undefined>()

const TCP_DIAL_ERROR_RE = /\[TCP\] dial node_(\d+)\b.*? error: (.*)"\s*$/
const LOG_DELIVERY_GRACE_MS = 60

/** Feed the log output of one core process; `localUrls[i]` is the listener that dials through `node_<i>`. */
export function trackCoreDialErrors(localUrls: readonly string[]): {
  append: (chunk: string) => void
  dispose: () => void
} {
  for (const url of localUrls) lastDialError.set(url, undefined)
  let pending = ''
  return {
    append: (chunk) => {
      const lines = (pending + chunk).split('\n')
      pending = (lines.pop() ?? '').slice(-4096)
      for (const line of lines) {
        const match = TCP_DIAL_ERROR_RE.exec(line)
        const url = match ? localUrls[Number(match[1])] : undefined
        if (url)
          lastDialError.set(url, { message: match![2]!.replaceAll('\\"', '"'), at: Date.now() })
      }
    },
    dispose: () => {
      for (const url of localUrls) lastDialError.delete(url)
    }
  }
}

/** The core's own reason for a failure seen on `proxyUrl` since `since`, if it logged one. */
export async function readCoreDialError(
  proxyUrl: string | undefined,
  since: number
): Promise<string | undefined> {
  if (!proxyUrl || !lastDialError.has(proxyUrl)) return undefined
  // The connection may close just before the matching log line arrives.
  if (!lastDialError.get(proxyUrl)) await sleep(LOG_DELIVERY_GRACE_MS)
  const last = lastDialError.get(proxyUrl)
  return last && last.at >= since ? last.message : undefined
}
