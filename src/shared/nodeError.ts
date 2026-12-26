/** First match wins: the core reports causes in Go wording, the app's own probes in Node/undici wording. */
const NODE_ERROR_RULES: ReadonlyArray<[RegExp, string]> = [
  [
    /x509|certificate|reality|tls: |handshake fail/i,
    '与节点握手失败（密钥、SNI 或证书对不上，订阅可能已更新）'
  ],
  [
    /need auth|\b407\b|auth(?:entication)?\b.*(?:fail|reject)|(?:invalid|wrong) password/i,
    '节点账号或密码不正确'
  ],
  [
    /dns resolve failed|couldn't find ip|no such host|resolve proxy hostname|ENOTFOUND|EAI_AGAIN/i,
    '节点域名解析失败'
  ],
  [
    /network is unreachable|no route to host|ENETUNREACH|EHOSTUNREACH|no such (?:network )?(?:device|interface)|interface not found/i,
    '本机网络不通，或绑定的网卡不可用'
  ],
  [/connection refused|refused connection|ECONNREFUSED/i, '节点服务器拒绝连接（服务可能已停止）'],
  [/i\/o timeout|deadline exceeded|timed? ?out|ETIMEDOUT/i, '连接节点超时，服务器没有响应'],
  [
    /reset by peer|\bEOF\b|ECONNRESET|broken pipe|closed (?:network )?connection|Proxy returned HTTP 50[234]/i,
    '节点中断了连接（UUID 或密码可能已失效，或线路不稳定）'
  ]
]

/** Readable cause of a node connection failure. Unknown causes and already readable messages are kept as is. */
export function describeNodeError(error: string | undefined): string {
  const raw = error?.trim()
  if (!raw) return '节点连接失败'
  if (/[\u4e00-\u9fff]/.test(raw)) return raw
  return NODE_ERROR_RULES.find(([pattern]) => pattern.test(raw))?.[1] ?? raw
}
