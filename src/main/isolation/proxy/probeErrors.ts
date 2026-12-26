/**
 * Human-readable error formatting and fatal-failure classification for proxy probes.
 *
 * Responsibility: extract nested error codes/messages and translate proxy errors for users
 * Features: proxy health probe, CN-leak probe
 * Depends on: none
 */

const DEFAULT_TIMEOUT_MS = 8_000

function extractErrorCode(err: unknown): string {
  if (!err || typeof err !== 'object') return ''
  const rec = err as { code?: unknown; cause?: unknown }
  if (typeof rec.code === 'string' && rec.code) return rec.code
  if (rec.cause && typeof rec.cause === 'object') {
    const causeCode = (rec.cause as { code?: unknown }).code
    if (typeof causeCode === 'string' && causeCode) return causeCode
  }
  return ''
}

function collectErrorText(err: unknown): string {
  const parts: string[] = []
  let cur: unknown = err
  for (let depth = 0; depth < 4 && cur; depth += 1) {
    if (cur instanceof Error) {
      if (cur.message) parts.push(cur.message)
      cur = cur.cause
    } else if (typeof cur === 'object') {
      const msg = (cur as { message?: unknown }).message
      if (typeof msg === 'string' && msg) parts.push(msg)
      cur = (cur as { cause?: unknown }).cause
    } else {
      parts.push(String(cur))
      break
    }
  }
  return parts.join(' | ')
}

function formatRelayProxyError(code: string, text: string): string {
  if (code === 'ECONNREFUSED' || /ECONNREFUSED/i.test(text)) {
    return '前置中转代理拒绝连接（请确认 Clash / v2rayN 已启动且端口正确）'
  }
  if (/407|auth/i.test(text)) {
    return '前置中转代理鉴权失败，请检查中转代理用户名和密码'
  }
  return `前置中转代理连接失败：${text.split(' | ')[0]}`
}

function isTimeoutError(err: unknown, code: string, text: string): boolean {
  if (code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ETIMEDOUT') return true
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
    return true
  }
  return /timed?\s*out|aborted/i.test(text)
}

function matchNetworkErrorLabel(code: string, text: string, relayActive: boolean): string | null {
  if (code === 'ECONNREFUSED' || /ECONNREFUSED/i.test(text)) {
    return relayActive
      ? '代理或前置中转拒绝连接（请检查中转端口与海外代理地址）'
      : 'Proxy refused connection (verify host and port)'
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || /ENOTFOUND|EAI_AGAIN/i.test(text)) {
    return 'Could not resolve proxy hostname'
  }
  if (code === 'ECONNRESET' || /ECONNRESET|socket hang up/i.test(text)) {
    return 'Proxy connection reset by peer'
  }
  if (/ERR_TLS|CERT_|SSL|self[- ]signed|handshake/i.test(text)) {
    return 'Proxy TLS handshake failed'
  }
  if (/socks/i.test(text) && /auth|not allowed|rejected/i.test(text)) {
    return 'SOCKS5 proxy authentication failed'
  }
  return null
}

export function formatProxyProbeError(
  err: unknown,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  relayActive = false
): string {
  const code = extractErrorCode(err)
  const text = collectErrorText(err)
  if (/Relay proxy/i.test(text)) {
    return formatRelayProxyError(code, text)
  }
  if (/407|Proxy Authentication Required|proxy auth/i.test(text)) {
    return 'Proxy authentication failed (407): check username and password'
  }
  if (isTimeoutError(err, code, text)) {
    const secs = Math.max(1, Math.round(timeoutMs / 1000))
    return relayActive
      ? `Proxy connection timed out (>${secs}s via relay)`
      : `Proxy connection timed out (>${secs}s)`
  }
  const matched = matchNetworkErrorLabel(code, text, relayActive)
  if (matched) return matched
  return text.split(' | ')[0] || 'Proxy connection failed'
}

export function isFatalProxyFailure(err: unknown): boolean {
  const code = extractErrorCode(err)
  const text = collectErrorText(err)
  return (
    code === 'ECONNREFUSED' ||
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    /407|Proxy Authentication Required|ECONNREFUSED|ENOTFOUND|socks.*auth|Invalid (?:relay )?proxy URL/i.test(
      text
    )
  )
}
