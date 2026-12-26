import { describe, expect, it } from 'vitest'
import { describeNodeError } from '../../src/shared/nodeError'

describe('describeNodeError', () => {
  it.each([
    // Wording logged by mihomo 1.19 for VLESS REALITY, Shadowsocks and HTTP nodes.
    [
      '203.0.113.9:443 connect error: dial tcp 203.0.113.9:443: connect: connection refused',
      '拒绝连接'
    ],
    ['203.0.113.9:443 connect error: dial tcp 203.0.113.9:443: i/o timeout', '超时'],
    ['203.0.113.9:443 connect error: context deadline exceeded', '超时'],
    ["node.invalid:443 connect error: dns resolve failed: couldn't find ip", '域名解析失败'],
    ['203.0.113.9:443 connect error: x509: certificate is valid for a.example', '握手失败'],
    ['203.0.113.9:443 connect error: REALITY authentication failed', '握手失败'],
    [
      '203.0.113.9:443 connect error: dial tcp 203.0.113.9:443: connect: network is unreachable',
      '本机网络不通'
    ],
    ['HTTP need auth', '账号或密码'],
    // Wording of the app's own probes.
    ['Proxy authentication failed (407): check username and password', '账号或密码'],
    ['Proxy connection timed out (>12s)', '超时'],
    ['Proxy connection reset by peer', '中断了连接'],
    ['Could not resolve proxy hostname', '域名解析失败'],
    ['Proxy refused connection (verify host and port)', '拒绝连接']
  ])('%s', (raw, expected) => {
    expect(describeNodeError(raw)).toContain(expected)
  })

  it('keeps readable and unknown messages, and never returns an empty text', () => {
    expect(describeNodeError('内置代理核心（mihomo）未安装 timed out')).toBe(
      '内置代理核心（mihomo）未安装 timed out'
    )
    expect(describeNodeError('something new')).toBe('something new')
    expect(describeNodeError(undefined)).toBe('节点连接失败')
  })
})
