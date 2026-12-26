import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { load as yamlLoad } from 'js-yaml'
import {
  isNonRoutableOrFakeIpv4,
  isVirtualOrTunInterfaceName,
  parseLinuxDefaultRouteInterfaces,
  parseMacOsNetstatDefaultInterfaces,
  parseWindowsDefaultRouteLocalIps,
  resolveOutboundBypassInterface
} from '../../src/main/isolation/proxy/networkInterface'
import {
  buildMihomoConfigYaml,
  DEFAULT_MIHOMO_VERSION,
  extractBinaryFromZip,
  getMihomoExecutableName,
  MihomoCore,
  resolveMihomoReleaseAsset,
  verifyArchiveSha256
} from '../../src/main/isolation/proxy/mihomoCore'
import {
  clearDirectExitIpCache,
  INSTAGRAM_CN_LEAK_UA,
  INSTAGRAM_CN_LEAK_URL,
  parseInstagramCountryCode,
  probeInstagramCnLeak,
  probeProxyUrl,
  verifyAccountEgress
} from '../../src/main/isolation/proxy/proxyHealthCheck'
import {
  directFetchWithDoH,
  resolveIpv4ViaDirectDoH
} from '../../src/main/isolation/proxy/proxyTransport'
import {
  computeCoreNodeFingerprint,
  INTERNAL_DIALER_CHAIN_KEY,
  isLikelySubscriptionHttpUrl,
  parseOvpnContent,
  parseSubscriptionContent
} from '../../src/main/isolation/subscription/subscriptionParser'
import { SubscriptionService } from '../../src/main/isolation/subscription/subscriptionService'
import { AppStore } from '../../src/main/store/appStore'
import { SecretStore } from '../../src/main/store/secretStore'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'museisle-sub-test-'))
  tempDirs.push(dir)
  return dir
}

function makeMemorySecretStore(dir: string): SecretStore {
  return new SecretStore({
    dataDir: dir,
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (plain) => Buffer.from(`enc:${plain}`, 'utf8'),
      decryptString: (buf) => buf.toString('utf8').replace(/^enc:/, '')
    }
  })
}

function buildMinimalZip(fileName: string, payload: Buffer): Buffer {
  const nameBuf = Buffer.from(fileName, 'utf8')
  const compressed = deflateRawSync(payload)
  const localHeader = Buffer.alloc(30 + nameBuf.length)
  localHeader.writeUInt32LE(0x04034b50, 0)
  localHeader.writeUInt16LE(20, 4)
  localHeader.writeUInt16LE(0, 6)
  localHeader.writeUInt16LE(8, 8) // deflate
  localHeader.writeUInt32LE(compressed.length, 18)
  localHeader.writeUInt32LE(payload.length, 22)
  localHeader.writeUInt16LE(nameBuf.length, 26)
  localHeader.writeUInt16LE(0, 28)
  nameBuf.copy(localHeader, 30)

  const cdOffset = localHeader.length + compressed.length
  const cdHeader = Buffer.alloc(46 + nameBuf.length)
  cdHeader.writeUInt32LE(0x02014b50, 0)
  cdHeader.writeUInt16LE(20, 4)
  cdHeader.writeUInt16LE(20, 6)
  cdHeader.writeUInt16LE(0, 8)
  cdHeader.writeUInt16LE(8, 10)
  cdHeader.writeUInt32LE(compressed.length, 20)
  cdHeader.writeUInt32LE(payload.length, 24)
  cdHeader.writeUInt16LE(nameBuf.length, 28)
  cdHeader.writeUInt16LE(0, 30)
  cdHeader.writeUInt16LE(0, 32)
  cdHeader.writeUInt32LE(0, 42)
  nameBuf.copy(cdHeader, 46)

  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(cdHeader.length, 12)
  eocd.writeUInt32LE(cdOffset, 16)

  return Buffer.concat([localHeader, compressed, cdHeader, eocd])
}

afterEach(() => {
  clearDirectExitIpCache()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('subscriptionParser: Clash YAML, OpenVPN, VLESS+REALITY, Hysteria2, AnyTLS, Base64 URIs', () => {
  it('parses Clash/Mihomo YAML with openvpn, vless+reality, hysteria2, anytls, and static socks5 preserving all fields', () => {
    const sampleYaml = `
mixed-port: 7890
proxies:
  - name: JP-OpenVPN-01
    type: openvpn
    server: 203.0.113.10
    port: 1862
    proto: tcp
    udp: false
    username: vpn
    password: vpn
    cipher: AES-128-CBC
    data-ciphers:
      - AES-128-CBC
    data-ciphers-fallback: AES-128-CBC
    auth: SHA1
    comp-lzo: 'no'
    ca: |
      -----BEGIN CERTIFICATE-----
      MIIBTESTCA
      -----END CERTIFICATE-----
    cert: |
      -----BEGIN CERTIFICATE-----
      MIIBTESTCERT
      -----END CERTIFICATE-----
    key: |
      -----BEGIN RSA PRIVATE KEY-----
      MIIBTESTKEY
      -----END RSA PRIVATE KEY-----
  - name: JP-VLESS-Reality
    type: vless
    server: 203.0.113.20
    port: 443
    uuid: 11111111-1111-1111-1111-111111111111
    tls: true
    flow: xtls-rprx-vision
    servername: www.microsoft.com
    client-fingerprint: chrome
    reality-opts:
      public-key: AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
      short-id: 01234567
  - name: SG-Hysteria2
    type: hysteria2
    server: 203.0.113.30
    port: 443
    password: hy2-secret-password
    obfs: salamander
    obfs-password: obfs-secret
    sni: sg.example.test
  - name: US-AnyTLS
    type: anytls
    server: 203.0.113.40
    port: 443
    password: anytls-secret-password
    sni: us.example.test
    client-fingerprint: chrome
    idle-session-check-interval: 30
    idle-session-timeout: 30
    min-idle-session: 0
  - name: Static-SOCKS5
    type: socks5
    server: 198.51.100.5
    port: 1080
    username: alice
    password: bob
`
    const res = parseSubscriptionContent(sampleYaml)
    expect(res.sourceType).toBe('yaml')
    expect(res.nodes).toHaveLength(5)

    const ovpn = res.nodes[0]!
    expect(ovpn.protocol).toBe('openvpn')
    expect(ovpn.coreManaged).toBe(true)
    expect(ovpn.supported).toBe(true)
    expect(ovpn.protocolDetail).toBe('TCP · AES-128-CBC')
    expect(ovpn.coreNode?.['data-ciphers-fallback']).toBe('AES-128-CBC')
    expect(ovpn.coreNode?.ca).toContain('BEGIN CERTIFICATE')
    expect(ovpn.coreNode?.key).toContain('BEGIN RSA PRIVATE KEY')

    const vless = res.nodes[1]!
    expect(vless.protocol).toBe('vless')
    expect(vless.protocolDetail).toBe('REALITY · Vision')
    expect(vless.coreManaged).toBe(true)

    const hy2 = res.nodes[2]!
    expect(hy2.protocol).toBe('hysteria2')
    expect(hy2.protocolDetail).toBe('obfs:salamander')
    expect(hy2.coreManaged).toBe(true)

    const anytls = res.nodes[3]!
    expect(anytls.protocol).toBe('anytls')
    expect(anytls.protocolDetail).toBe('uTLS:chrome')
    expect(anytls.coreManaged).toBe(true)

    const staticSocks = res.nodes[4]!
    expect(staticSocks.protocol).toBe('socks5h')
    expect(staticSocks.coreManaged).toBe(false)
    expect(staticSocks.standardCreds).toMatchObject({
      scheme: 'socks5h',
      host: '198.51.100.5',
      port: 1080,
      username: 'alice',
      password: 'bob'
    })
  })

  it('treats inherited object names as unsupported protocols instead of failing the import', () => {
    const parsed = parseSubscriptionContent(`
proxies:
  - { type: constructor, server: 203.0.113.1, port: 443 }
  - { name: Good, type: socks5, server: 203.0.113.2, port: 1080 }
`)
    expect(parsed.nodes.find((n) => n.supported)?.name).toBe('Good')
    expect(parsed.nodes.filter((n) => n.supported)).toHaveLength(1)
  })

  it('reports broken YAML by line number without quoting its content', () => {
    for (const secretLine of ['    password: "SECRETPW', '    password: *SECRETPW']) {
      const parsed = parseSubscriptionContent(
        `proxies:\n  - name: A\n    type: trojan\n${secretLine}\n    port: 443\n`
      )
      const text = parsed.warnings.join('\n')
      expect(text).toMatch(/YAML 解析失败：第 \d+ 行附近/)
      expect(text).not.toContain('SECRETPW')
    }
  })

  it('parses share URI links and Base64 subscriptions (VLESS+REALITY, Hysteria2, AnyTLS, Trojan, VMess, SS, TUIC)', () => {
    const vmessJson = Buffer.from(
      JSON.stringify({
        v: '2',
        ps: 'TW-VMess',
        add: '203.0.113.50',
        port: '443',
        id: '22222222-2222-2222-2222-222222222222',
        aid: '0',
        net: 'ws',
        host: 'vmess.example.test',
        path: '/ws',
        tls: 'tls'
      }),
      'utf8'
    ).toString('base64')
    const ssAuth = Buffer.from('aes-256-gcm:ss-pass', 'utf8').toString('base64')
    const lines = [
      'vless://11111111-1111-1111-1111-111111111111@203.0.113.1:443?security=reality&pbk=PUBKEY123&sid=abcd&sni=www.cloudflare.com&fp=chrome&flow=xtls-rprx-vision#JP-Reality',
      'hy2://hy2pass@203.0.113.2:443?sni=hy2.test&obfs=salamander&obfs-password=opass&mport=20000-20100#SG-Hy2',
      'anytls://anypass@203.0.113.3:443?sni=any.test&fp=chrome&alpn=h2,http/1.1&idle_session_check_interval=30#US-AnyTLS',
      'trojan://tpass@203.0.113.4:443?sni=tr.test&type=grpc&serviceName=trsvc#HK-Trojan',
      `vmess://${vmessJson}`,
      `ss://${ssAuth}@203.0.113.5:8388#JP-SS`,
      'tuic://33333333-3333-3333-3333-333333333333:tuicpass@203.0.113.6:443?congestion_control=bbr&alpn=h3&sni=tuic.test#KR-TUIC'
    ].join('\n')

    const b64 = Buffer.from(lines, 'utf8').toString('base64')
    const res = parseSubscriptionContent(b64)
    expect(res.nodes).toHaveLength(7)
    expect(res.nodes.map((n) => n.protocol)).toEqual([
      'vless',
      'hysteria2',
      'anytls',
      'trojan',
      'vmess',
      'ss',
      'tuic'
    ])
    expect(res.nodes[0]?.coreNode).toMatchObject({
      type: 'vless',
      flow: 'xtls-rprx-vision',
      'reality-opts': { 'public-key': 'PUBKEY123', 'short-id': 'abcd' }
    })
    expect(res.nodes[1]?.coreNode).toMatchObject({
      type: 'hysteria2',
      obfs: 'salamander',
      'obfs-password': 'opass',
      ports: '20000-20100'
    })
    expect(res.nodes[2]?.coreNode).toMatchObject({
      type: 'anytls',
      sni: 'any.test',
      'client-fingerprint': 'chrome',
      'idle-session-check-interval': 30
    })
  })

  it('parses raw .ovpn OpenVPN profile into native mihomo type: openvpn node', () => {
    const ovpn = `
client
dev tun
proto tcp
remote 203.0.113.88 1194
cipher AES-128-CBC
data-ciphers AES-256-GCM:AES-128-CBC
data-ciphers-fallback AES-128-CBC
auth SHA1
comp-lzo no
<ca>
-----BEGIN CERTIFICATE-----
TESTCA
-----END CERTIFICATE-----
</ca>
<cert>
-----BEGIN CERTIFICATE-----
TESTCERT
-----END CERTIFICATE-----
</cert>
<key>
-----BEGIN RSA PRIVATE KEY-----
TESTKEY
-----END RSA PRIVATE KEY-----
</key>
`
    const parsed = parseOvpnContent(ovpn, 'tokyo-residential.ovpn')
    expect(parsed).not.toBeNull()
    expect(parsed?.name).toBe('tokyo-residential')
    expect(parsed?.protocol).toBe('openvpn')
    expect(parsed?.coreNode).toMatchObject({
      type: 'openvpn',
      server: '203.0.113.88',
      port: 1194,
      proto: 'tcp',
      cipher: 'AES-128-CBC',
      'data-ciphers': ['AES-256-GCM', 'AES-128-CBC'],
      'data-ciphers-fallback': 'AES-128-CBC',
      auth: 'SHA1',
      'comp-lzo': 'no'
    })
  })
})

describe('proxyCoreManager helpers: Mihomo YAML generation & ZIP extraction', () => {
  it('enforces remote-dns-resolve on OpenVPN/WireGuard and respects relay protocol compatibility', () => {
    const rendered = buildMihomoConfigYaml(
      [
        {
          key: 'k1',
          port: 18101,
          node: {
            name: 'ovpn-tcp',
            type: 'openvpn',
            server: '203.0.113.10',
            port: 443,
            proto: 'tcp'
          }
        },
        {
          key: 'k2',
          port: 18102,
          node: { name: 'hy2', type: 'hysteria2', server: '203.0.113.11', port: 443, password: 'x' }
        }
      ],
      {
        chainThroughRelay: true,
        relayProxyUrl: 'http://127.0.0.1:7890'
      }
    )

    const doc = yamlLoad(rendered) as {
      profile?: Record<string, unknown>
      listeners: Array<{ port: number; proxy: string }>
      proxies: Array<Record<string, unknown>>
    }
    expect(doc.profile).toEqual({
      'store-selected': false,
      'store-fake-ip': false
    })
    expect(doc.listeners).toHaveLength(2)
    const ovpn = doc.proxies.find((p) => p.type === 'openvpn')!
    expect(ovpn['remote-dns-resolve']).toBe(true)
    expect(ovpn.dns).toEqual(['1.1.1.1', '8.8.8.8'])
    // TCP OpenVPN chains over HTTP relay, whereas UDP-only Hysteria2 skips HTTP relay safely.
    expect(ovpn['dialer-proxy']).toBe('__museisle_relay__')
    const hy2 = doc.proxies.find((p) => p.type === 'hysteria2')!
    expect(hy2['dialer-proxy']).toBeUndefined()
  })

  it('extracts mihomo executable cleanly from a deflated ZIP archive and resolves platform assets', () => {
    const fakeExe = Buffer.from('MZ-fake-mihomo-binary-content', 'utf8')
    const zip = buildMinimalZip('mihomo-windows-amd64-compatible.exe', fakeExe)
    expect(extractBinaryFromZip(zip).toString('utf8')).toBe(fakeExe.toString('utf8'))

    expect(resolveMihomoReleaseAsset('win32', 'x64').archiveType).toBe('zip')
    expect(resolveMihomoReleaseAsset('darwin', 'arm64').assetName).toContain('darwin-arm64')
    expect(resolveMihomoReleaseAsset('linux', 'x64').assetName).toContain('linux-amd64-compatible')
  })
})

describe('Instagram CN geo-leak ("送中") detection & pre-launch launch gate', () => {
  it('parses country_code with optional spaces around colon and streams split chunks cleanly', async () => {
    expect(parseInstagramCountryCode('{"foo":1,"country_code":"CN","bar":2}')).toBe('CN')
    expect(parseInstagramCountryCode('{"country_code" : "JP"}')).toBe('JP')
    expect(parseInstagramCountryCode('{"country_code":"invalid"}')).toBeUndefined()

    // Chunk boundary split right in the middle of `"country_code":"CN"`!
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder()
        controller.enqueue(enc.encode('<html><body>{"prefix":true,"country_'))
        controller.enqueue(enc.encode('code" : "CN","suffix":false}</body></html>'))
        controller.close()
      }
    })

    let seenUrl = ''
    let seenUa = ''
    const res = await probeInstagramCnLeak('http://127.0.0.1:7890', {
      fetchImpl: async (_proxy, url, init) => {
        seenUrl = url
        seenUa = (init?.headers as Record<string, string>)['User-Agent'] ?? ''
        return new Response(stream, { status: 200 })
      }
    })

    expect(seenUrl).toBe(INSTAGRAM_CN_LEAK_URL)
    expect(seenUa).toBe(INSTAGRAM_CN_LEAK_UA)
    expect(res).toMatchObject({
      status: 'cn_leaked',
      countryCode: 'CN',
      isCnLeaked: true
    })
  })

  it('attaches Instagram CN-leak status to probeProxyUrl and blocks launch when blockCnLeakedProxy is enabled', async () => {
    const dir = makeTempDir()
    const store = new AppStore(dir)
    const acc = await store.createAccount({ name: 'Muse CN Check', strictProxyOnly: true })

    const fetchMock = (igCode: string) => async (_proxy: string | undefined, url: string) => {
      if (url.includes('instagram.com')) {
        return new Response(`<html>"country_code":"${igCode}"</html>`, { status: 200 })
      }
      return new Response('ip=203.0.113.99\nloc=JP\n', { status: 200 })
    }

    const cleanProbe = await probeProxyUrl('http://203.0.113.1:8080', {
      checkCnLeak: true,
      fetchImpl: fetchMock('JP')
    })
    expect(cleanProbe.ok).toBe(true)
    expect(cleanProbe.cnLeakStatus).toBe('clean')
    expect(cleanProbe.igCountryCode).toBe('JP')

    // Even when Cloudflare says JP, Instagram returning CN MUST block when blockCnLeakedProxy is true.
    const blocked = await verifyAccountEgress({
      account: acc,
      proxyUrl: 'http://127.0.0.1:19999',
      isManagedCoreTunnel: true,
      blockCnLeakedProxy: true,
      directExitIp: '198.51.100.1',
      otherAccounts: [acc],
      enforceExitIpCheck: true,
      probeOptions: { fetchImpl: fetchMock('CN') }
    })
    expect(blocked.ok).toBe(false)
    expect(blocked.cnLeakBlocked).toBe(true)
    expect(blocked.probe?.cnLeakStatus).toBe('cn_leaked')

    // Managed core tunnel on 127.0.0.1 MUST still catch direct-IP leaks!
    const leakBlocked = await verifyAccountEgress({
      account: acc,
      proxyUrl: 'http://127.0.0.1:19999',
      isManagedCoreTunnel: true,
      blockCnLeakedProxy: true,
      directExitIp: '203.0.113.99',
      otherAccounts: [acc],
      enforceExitIpCheck: true,
      probeOptions: { fetchImpl: fetchMock('JP') }
    })
    expect(leakBlocked.ok).toBe(false)
    expect(leakBlocked.collision.reason).toBe('matches_direct_ip')
  })
})

describe('SubscriptionService: preview, batch check, CN-leak filtering, and encrypted SecretStore persistence', () => {
  it('checks subscription nodes, skips CN-leaked nodes, and stores core configs encrypted without plaintext leakage', async () => {
    const dir = makeTempDir()
    const appStore = new AppStore(dir)
    const secretStore = makeMemorySecretStore(dir)
    const coreManager = new MihomoCore({ userDataDir: dir })

    // Mock withTempListeners to assign deterministic fake loopback URLs per node key.
    coreManager.withTempListeners = async (items, fn) => {
      const map = new Map<string, string>()
      items.forEach((item, idx) => map.set(item.key, `http://127.0.0.1:${29100 + idx}`))
      return await fn(map, new Map())
    }

    const subYaml = `
proxies:
  - name: JP-Clean-OpenVPN
    type: openvpn
    server: 203.0.113.101
    port: 1194
    proto: tcp
    ca: "-----BEGIN CERTIFICATE-----\\nMOCK_CA_CERT\\n-----END CERTIFICATE-----"
    cert: "-----BEGIN CERTIFICATE-----\\nMOCK_CLIENT_CERT\\n-----END CERTIFICATE-----"
    password: super-secret-ovpn-password
    key: "-----BEGIN RSA PRIVATE KEY-----\\nSUPER_SECRET_PRIVATE_KEY\\n-----END RSA PRIVATE KEY-----"
  - name: HK-Leaked-AnyTLS
    type: anytls
    server: 203.0.113.102
    port: 443
    password: super-secret-anytls-password
    sni: hk.example.test
`
    const service = new SubscriptionService({
      appStore,
      secretStore,
      coreManager,
      fetchImpl: async (proxyUrl, url) => {
        const isFirstNode = proxyUrl?.endsWith(':29100')
        if (url.includes('instagram.com')) {
          return new Response(isFirstNode ? '{"country_code":"JP"}' : '{"country_code":"CN"}', {
            status: 200
          })
        }
        return new Response(
          isFirstNode ? 'ip=203.0.113.101\nloc=JP\n' : 'ip=203.0.113.102\nloc=HK\n',
          { status: 200 }
        )
      }
    })

    const preview = await service.preview({
      rawContent: subYaml,
      sourceLabel: 'private-test.yaml'
    })
    expect(preview.totalParsed).toBe(2)
    expect(preview.supportedCount).toBe(2)

    const checked = await service.check({ sessionId: preview.sessionId, checkCnLeak: true })
    expect(checked.checkedCount).toBe(2)
    expect(checked.reachableCount).toBe(2)
    expect(checked.cleanCount).toBe(1)
    expect(checked.cnLeakedCount).toBe(1)

    const imported = await service.importSelected({
      sessionId: preview.sessionId,
      excludeCnLeaked: true
    })
    expect(imported.added).toBe(1)
    expect(imported.skippedCnLeaked).toBe(1)
    expect(imported.items[0]).toMatchObject({
      label: 'JP-Clean-OpenVPN',
      protocol: 'openvpn',
      coreManaged: true,
      lastExitIp: '203.0.113.101',
      lastCountry: 'JP',
      lastCnLeakStatus: 'clean',
      lastIgCountryCode: 'JP'
    })

    // Hard security invariant: proxy-pool.json MUST NEVER contain plaintext keys or passwords.
    const poolFile = readFileSync(join(dir, 'proxy-pool.json'), 'utf8')
    expect(poolFile).not.toContain('SUPER_SECRET_PRIVATE_KEY')
    expect(poolFile).not.toContain('super-secret-ovpn-password')
    expect(poolFile).not.toContain('super-secret-anytls-password')

    // Re-importing same clean node deduplicates cleanly.
    const importedAgain = await service.importSelected({
      sessionId: preview.sessionId,
      excludeCnLeaked: true
    })
    expect(importedAgain.added).toBe(0)
    expect(importedAgain.skippedDuplicates).toBe(1)
  })

  it('preserves Trojan colon passwords, AnyTLS min-idle-session, Base64 OVPN, validates OVPN mandatory fields, and redacts malformed-line secrets', () => {
    const uriInput = [
      'anytls://anypass@203.0.113.10:443?sni=any.test&min-idle-session=3#AnyTLS-Hyphen',
      'trojan://user:secret_colon_pass@203.0.113.11:443?sni=tr.test#Trojan-Colon',
      'socks5://alice:TOP_SECRET_PASSWORD_999@invalid-host:99999'
    ].join('\n')

    const parsed = parseSubscriptionContent(uriInput)
    expect(parsed.nodes).toHaveLength(2)
    expect(parsed.nodes[0]?.coreNode?.['min-idle-session']).toBe(3)
    expect(parsed.nodes[1]?.coreNode?.password).toBe('user:secret_colon_pass')
    expect(parsed.warnings.length).toBeGreaterThan(0)
    expect(parsed.warnings.join('\n')).not.toContain('TOP_SECRET_PASSWORD_999')
    expect(parsed.warnings.join('\n')).not.toContain('alice')

    // Valid Base64-encoded raw .ovpn (with inline <ca> and <auth-user-pass>) parses as supported.
    const rawValidOvpn = [
      'client',
      'dev tun',
      'proto tcp',
      'remote 203.0.113.88 1194',
      'cipher AES-256-GCM',
      '<ca>',
      '-----BEGIN CERTIFICATE-----',
      'MOCK_CA',
      '-----END CERTIFICATE-----',
      '</ca>',
      '<auth-user-pass>',
      'vpnuser',
      'vpnpass',
      '</auth-user-pass>'
    ].join('\n')
    const b64Ovpn = Buffer.from(rawValidOvpn, 'utf8').toString('base64')
    const parsedOvpn = parseSubscriptionContent(b64Ovpn, { sourceLabel: 'b64.ovpn' })
    expect(parsedOvpn.sourceType).toBe('ovpn')
    expect(parsedOvpn.nodes).toHaveLength(1)
    expect(parsedOvpn.nodes[0]?.protocol).toBe('openvpn')
    expect(parsedOvpn.nodes[0]?.supported).toBe(true)
    expect(parsedOvpn.nodes[0]?.host).toBe('203.0.113.88')

    // Incomplete .ovpn missing <ca> or auth MUST be flagged supported=false with clear reason.
    const missingCa = parseOvpnContent('client\ndev tun\nproto tcp\nremote 203.0.113.88 1194\n')
    expect(missingCa?.supported).toBe(false)
    expect(missingCa?.unsupportedReason).toMatch(/CA/)

    const missingAuth = parseOvpnContent(
      'client\nproto tcp\nremote 203.0.113.88 1194\n<ca>\nCERT\n</ca>\n'
    )
    expect(missingAuth?.supported).toBe(false)
    expect(missingAuth?.unsupportedReason).toMatch(/认证|cert\+key|username/)
  })

  it('rolls back added slots cleanly if SecretStore fails during subscription import', async () => {
    const dir = makeTempDir()
    const appStore = new AppStore(dir)
    const failingSecretStore = new SecretStore({
      dataDir: dir,
      safeStorage: {
        isEncryptionAvailable: () => false,
        encryptString: () => {
          throw new Error('OS keychain locked')
        },
        decryptString: () => ''
      }
    })
    const coreManager = new MihomoCore({ userDataDir: dir })
    const service = new SubscriptionService({
      appStore,
      secretStore: failingSecretStore,
      coreManager
    })

    const preview = await service.preview({
      rawContent: 'anytls://pass123@203.0.113.70:443?sni=test.invalid#RollbackNode'
    })
    expect(preview.supportedCount).toBe(1)

    await expect(service.importSelected({ sessionId: preview.sessionId })).rejects.toThrow(/回滚/)
    // No secretless zombie coreManaged slot may remain in proxy-pool.json.
    expect(appStore.listProxySlots()).toHaveLength(0)
  })

  it('preserves leading-zero & scientific-looking REALITY short-id and numeric passwords in Clash YAML', () => {
    const yamlInput = `
proxies:
  - name: Reality-LeadingZero
    type: vless
    server: 203.0.113.10
    port: 443
    uuid: 11111111-1111-1111-1111-111111111111
    tls: true
    servername: www.microsoft.com
    client-fingerprint: chrome
    reality-opts:
      public-key: AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
      short-id: 01234567
  - { name: Reality-SciHex, type: vless, server: 203.0.113.11, port: 443, uuid: 11111111-1111-1111-1111-111111111111, tls: true, reality-opts: { public-key: AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA, short-id: 12e4 } }
  - name: Numeric-Pass-AnyTLS
    type: anytls
    server: 203.0.113.12
    port: 443
    password: 00123456789012345678
`
    const parsed = parseSubscriptionContent(yamlInput)
    expect(parsed.nodes).toHaveLength(3)
    const r1 = parsed.nodes[0]!.coreNode!['reality-opts'] as Record<string, unknown>
    const r2 = parsed.nodes[1]!.coreNode!['reality-opts'] as Record<string, unknown>
    expect(r1['short-id']).toBe('01234567')
    expect(r2['short-id']).toBe('12e4')
    expect(parsed.nodes[2]!.coreNode!.password).toBe('00123456789012345678')
  })

  it('autoAssignProxyPool prioritizes clean nodes and skips CN-leaked nodes when blockCnLeakedProxy is enabled', async () => {
    const dir = makeTempDir()
    const store = new AppStore(dir)
    await store.updateSettings({
      isolation: {
        ...store.getSettings().isolation,
        maxAccountsPerProxy: 1,
        blockCnLeakedProxy: true
      }
    })
    await store.addProxySlots([
      {
        creds: { scheme: 'socks5h', host: '203.0.113.1', port: 1080 },
        label: 'Leaked-Node',
        lastCnLeakStatus: 'cn_leaked',
        lastIgCountryCode: 'CN'
      },
      {
        creds: { scheme: 'socks5h', host: '203.0.113.2', port: 1080 },
        label: 'Unchecked-Node'
      },
      {
        creds: { scheme: 'socks5h', host: '203.0.113.3', port: 1080 },
        label: 'Clean-Node',
        lastCnLeakStatus: 'clean',
        lastIgCountryCode: 'JP'
      }
    ])

    const acc1 = await store.createAccount({ name: 'Acc-1', visibility: 'team' })
    const acc2 = await store.createAccount({ name: 'Acc-2', visibility: 'team' })
    const acc3 = await store.createAccount({ name: 'Acc-3', visibility: 'team' })

    await store.autoAssignProxyPool()

    const slotsById = new Map(store.listProxySlots().map((s) => [s.id, s]))
    const a1Slot = store.getAccount(acc1.id)?.proxySlotId
    const a2Slot = store.getAccount(acc2.id)?.proxySlotId
    const a3Slot = store.getAccount(acc3.id)?.proxySlotId

    // First account gets the verified clean slot, second gets unchecked, third stays unassigned (NOT leaked).
    expect(a1Slot && slotsById.get(a1Slot)?.label).toBe('Clean-Node')
    expect(a2Slot && slotsById.get(a2Slot)?.label).toBe('Unchecked-Node')
    expect(a3Slot).toBeNull()
  })

  it('resolves same-subscription dialer-proxy chains recursively, rejects dangling/cyclic chains, and emits deduplicated hops + DNS config in Mihomo YAML', () => {
    const chainedYaml = `
proxies:
  - name: FRONT
    type: anytls
    server: front.example.test
    port: 443
    password: front-secret-password
    sni: front.example.test
  - name: JP-OVPN-01
    type: openvpn
    server: 203.0.113.11
    port: 1194
    proto: tcp
    dialer-proxy: FRONT
    ca: "-----BEGIN CERTIFICATE-----\\nCA1\\n-----END CERTIFICATE-----"
    username: u1
    password: p1
  - name: JP-OVPN-02
    type: openvpn
    server: 203.0.113.12
    port: 1194
    proto: tcp
    dialer-proxy: FRONT-GROUP
    ca: "-----BEGIN CERTIFICATE-----\\nCA2\\n-----END CERTIFICATE-----"
    username: u2
    password: p2
  - name: BROKEN-MISSING
    type: vless
    server: 203.0.113.13
    port: 443
    uuid: 11111111-1111-1111-1111-111111111111
    dialer-proxy: DOES-NOT-EXIST
  - name: CYCLE-A
    type: anytls
    server: 203.0.113.14
    port: 443
    password: a
    dialer-proxy: CYCLE-B
  - name: CYCLE-B
    type: anytls
    server: 203.0.113.15
    port: 443
    password: b
    dialer-proxy: CYCLE-A
proxy-groups:
  - name: FRONT-GROUP
    type: select
    proxies:
      - FRONT
`
    const parsed = parseSubscriptionContent(chainedYaml)
    const jp1 = parsed.nodes.find((n) => n.name === 'JP-OVPN-01')!
    const jp2 = parsed.nodes.find((n) => n.name === 'JP-OVPN-02')!
    const broken = parsed.nodes.find((n) => n.name === 'BROKEN-MISSING')!
    const cycleA = parsed.nodes.find((n) => n.name === 'CYCLE-A')!

    expect(jp1.supported).toBe(true)
    expect(jp1.protocolDetail).toContain('via FRONT')
    expect(Array.isArray(jp1.coreNode?.[INTERNAL_DIALER_CHAIN_KEY])).toBe(true)
    expect(jp2.supported).toBe(true)
    expect(jp2.protocolDetail).toContain('via FRONT')

    expect(broken.supported).toBe(false)
    expect(broken.unsupportedReason).toMatch(/DOES-NOT-EXIST/)
    expect(cycleA.supported).toBe(false)
    expect(cycleA.unsupportedReason).toMatch(/循环引用/)

    // Render YAML with both chained nodes + global relay enabled:
    // - FRONT must be emitted ONCE (deduplicated as `chain_hop_0`) and chained through `__museisle_relay__`
    // - Both JP-OVPN-01 and JP-OVPN-02 must point `dialer-proxy` to `chain_hop_0`
    // - Internal `__museisle_dialer_chain` metadata must be stripped
    // - Clean `dns` block must be present without binding any local `listen` port
    const yamlOut = buildMihomoConfigYaml(
      [
        { key: 'jp1', port: 31001, node: jp1.coreNode! },
        { key: 'jp2', port: 31002, node: jp2.coreNode! }
      ],
      { chainThroughRelay: true, relayProxyUrl: 'http://127.0.0.1:7890' }
    )
    const doc = yamlLoad(yamlOut) as {
      dns?: Record<string, unknown>
      proxies: Array<Record<string, unknown>>
    }
    expect(doc.dns?.enable).toBe(true)
    expect(doc.dns?.listen).toBeUndefined()
    expect(Array.isArray(doc.dns?.['proxy-server-nameserver'])).toBe(true)

    const hops = doc.proxies.filter((p) => String(p.name).startsWith('chain_hop_'))
    expect(hops).toHaveLength(1)
    expect(hops[0]).toMatchObject({
      name: 'chain_hop_0',
      type: 'anytls',
      server: 'front.example.test',
      'dialer-proxy': '__museisle_relay__'
    })

    const node0 = doc.proxies.find((p) => p.name === 'node_0')!
    const node1 = doc.proxies.find((p) => p.name === 'node_1')!
    expect(node0['dialer-proxy']).toBe('chain_hop_0')
    expect(node1['dialer-proxy']).toBe('chain_hop_0')
    expect(node0[INTERNAL_DIALER_CHAIN_KEY]).toBeUndefined()
    expect(node1[INTERNAL_DIALER_CHAIN_KEY]).toBeUndefined()
  })

  it('bisects bad nodes in withTempListeners so healthy nodes still get listeners', async () => {
    const dir = makeTempDir()
    const exeName = getMihomoExecutableName()
    const fakeBin = join(dir, 'bin', exeName)
    mkdirSync(join(dir, 'bin'), { recursive: true })
    writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', 'utf8')

    const coreManager = new MihomoCore({ userDataDir: dir })

    // Simulate Mihomo failing whenever the YAML contains the bad server `bad.invalid`
    const fakeChild = {
      exitCode: 0,
      killed: true,
      once: () => fakeChild,
      off: () => fakeChild,
      kill: () => true
    } as unknown as import('node:child_process').ChildProcess

    ;(
      coreManager as unknown as {
        spawnMihomoAndWait: (
          bin: string,
          yaml: string,
          ports: readonly number[],
          label: string
        ) => Promise<{
          child: import('node:child_process').ChildProcess
          configPath: string
          stderrRef: { text: string }
        }>
      }
    ).spawnMihomoAndWait = async (_bin, yaml, _ports, label) => {
      if (yaml.includes('bad.invalid')) {
        throw new Error('mihomo 提前退出 (code=1): invalid openvpn field')
      }
      return { child: fakeChild, configPath: join(dir, `${label}.yaml`), stderrRef: { text: '' } }
    }

    const items = [
      {
        key: 'good-1',
        node: { type: 'anytls', server: 'good1.example', port: 443, password: 'p' }
      },
      { key: 'bad-1', node: { type: 'openvpn', server: 'bad.invalid', port: 1194 } },
      { key: 'good-2', node: { type: 'anytls', server: 'good2.example', port: 443, password: 'p' } }
    ]

    let gotUrls!: Map<string, string>
    let gotErrors!: Map<string, string>
    await coreManager.withTempListeners(items, async (urls, errs) => {
      gotUrls = urls
      gotErrors = errs
    })

    expect(gotUrls.has('good-1')).toBe(true)
    expect(gotUrls.has('good-2')).toBe(true)
    expect(gotUrls.has('bad-1')).toBe(false)
    expect(gotErrors.get('bad-1')).toMatch(/invalid openvpn field/)
    expect(gotErrors.size).toBe(1)
  })

  it('prefers userData over bundled so forceDownload takes effect, while upgrading stale older userData to newer bundled', () => {
    const dir = makeTempDir()
    const resDir = join(dir, 'resources')
    const exeName = getMihomoExecutableName()
    const bundledPath = join(resDir, 'bin', `${process.platform}-${process.arch}`, exeName)
    const userDataPath = join(dir, 'bin', exeName)
    mkdirSync(join(resDir, 'bin', `${process.platform}-${process.arch}`), { recursive: true })
    mkdirSync(join(dir, 'bin'), { recursive: true })
    writeFileSync(bundledPath, 'bundled', 'utf8')

    const coreManager = new MihomoCore({ userDataDir: dir, resourceDirs: [resDir] })

    // 1. Fresh packaged install without userData -> resolves bundled
    expect(coreManager.resolveCoreBinary()).toEqual({ binaryPath: bundledPath, source: 'bundled' })

    // 2. After forceDownload writes userData + current version -> resolves userData immediately
    writeFileSync(userDataPath, 'downloaded', 'utf8')
    writeFileSync(`${userDataPath}.version`, `${DEFAULT_MIHOMO_VERSION}\n`, 'utf8')
    expect(coreManager.resolveCoreBinary()).toEqual({
      binaryPath: userDataPath,
      source: 'userData'
    })

    // 3. Stale older userData binary (< DEFAULT_MIHOMO_VERSION) yields to newer bundled binary
    writeFileSync(`${userDataPath}.version`, 'v1.18.0\n', 'utf8')
    expect(coreManager.resolveCoreBinary()).toEqual({ binaryPath: bundledPath, source: 'bundled' })
  })

  it('verifies pinned SHA-256 digests, enforces ZIP bounds, and differentiates expanded fingerprint fields', () => {
    const payload = Buffer.from('test-archive-bytes')
    const digest = createHash('sha256').update(payload).digest('hex')
    expect(() => verifyArchiveSha256(payload, digest, 'test.gz')).not.toThrow()
    expect(() => verifyArchiveSha256(payload, '0'.repeat(64), 'test.gz')).toThrow(/SHA-256/)

    // Truncated / too-short ZIP buffers throw cleanly
    expect(() => extractBinaryFromZip(Buffer.from('short'))).toThrow(/Invalid ZIP/)

    // Expanded fingerprint distinguishes dialer-proxy, obfs, alpn, ports, ca
    const fpBase = computeCoreNodeFingerprint('hysteria2', '1.2.3.4', 443, {
      password: 'p',
      obfs: 'salamander',
      'obfs-password': 'o1',
      alpn: ['h3'],
      ports: '20000-30000'
    })
    const fpDiffObfs = computeCoreNodeFingerprint('hysteria2', '1.2.3.4', 443, {
      password: 'p',
      obfs: 'salamander',
      'obfs-password': 'o2',
      alpn: ['h3'],
      ports: '20000-30000'
    })
    const fpDiffDialer = computeCoreNodeFingerprint('hysteria2', '1.2.3.4', 443, {
      password: 'p',
      obfs: 'salamander',
      'obfs-password': 'o1',
      alpn: ['h3'],
      ports: '20000-30000',
      'dialer-proxy': 'FRONT'
    })
    expect(fpBase).not.toBe(fpDiffObfs)
    expect(fpBase).not.toBe(fpDiffDialer)
  })
})

describe('Host TUN bypass, physical NIC detection, and resilient subscription fetching', () => {
  it('detects physical NICs across macOS/Linux/Windows routing tables while filtering out TUN/Fake-IP adapters', async () => {
    expect(isVirtualOrTunInterfaceName('utun4')).toBe(true)
    expect(isVirtualOrTunInterfaceName('Meta')).toBe(true)
    expect(isVirtualOrTunInterfaceName('Clash')).toBe(true)
    expect(isVirtualOrTunInterfaceName('Tailscale')).toBe(true)
    expect(isVirtualOrTunInterfaceName('vEthernet (WSL)')).toBe(true)
    expect(isVirtualOrTunInterfaceName('en0')).toBe(false)
    expect(isVirtualOrTunInterfaceName('WLAN')).toBe(false)
    expect(isVirtualOrTunInterfaceName('eth0')).toBe(false)

    expect(isNonRoutableOrFakeIpv4('198.18.0.1')).toBe(true)
    expect(isNonRoutableOrFakeIpv4('198.19.255.254')).toBe(true)
    expect(isNonRoutableOrFakeIpv4('127.0.0.1')).toBe(true)
    expect(isNonRoutableOrFakeIpv4('169.254.10.2')).toBe(true)
    expect(isNonRoutableOrFakeIpv4('192.168.1.50')).toBe(false)
    expect(isNonRoutableOrFakeIpv4('203.0.113.10')).toBe(false)

    // macOS netstat with Clash Verge TUN hijacking `0/1` & `128.0/1` + Fake-IP gateway on utun4,
    // while real physical default route remains on `en0`.
    const macNetstat = `
Routing tables
Internet:
Destination        Gateway            Flags               Netif Expire
0/1                198.18.0.1         UGScg               utun4
default            192.168.50.1       UGScg                 en0
default            link#22            UCSIg               utun4
128.0/1            198.18.0.1         UGSc                utun4
`
    expect(parseMacOsNetstatDefaultInterfaces(macNetstat)).toEqual(['en0'])

    const linuxIpRoute = `
default dev Meta scope link
default via 192.168.1.1 dev eth0 proto dhcp metric 100
default via 10.0.0.1 dev wlan0 metric 600
`
    expect(parseLinuxDefaultRouteInterfaces(linuxIpRoute)).toEqual(['eth0', 'wlan0'])

    const winRoutePrint = `
IPv4 Route Table
===========================================================================
Active Routes:
Network Destination        Netmask          Gateway       Interface  Metric
          0.0.0.0          0.0.0.0      198.18.0.1      198.18.0.2       1
          0.0.0.0          0.0.0.0     192.168.1.1    192.168.1.88      35
          0.0.0.0          0.0.0.0     192.168.2.1    192.168.2.10      50
`
    expect(parseWindowsDefaultRouteLocalIps(winRoutePrint)).toEqual([
      '192.168.1.88',
      '192.168.2.10'
    ])

    // resolveOutboundBypassInterface respects disabled flag, relay override, and manual override.
    expect(
      await resolveOutboundBypassInterface({ bypassHostTun: false, bypassTunInterface: 'en0' })
    ).toBeUndefined()
    expect(
      await resolveOutboundBypassInterface({
        bypassHostTun: true,
        bypassTunInterface: 'en0',
        chainThroughRelay: true
      })
    ).toBeUndefined()
    expect(
      await resolveOutboundBypassInterface({
        bypassHostTun: true,
        bypassTunInterface: 'en0',
        chainThroughRelay: false
      })
    ).toBe('en0')
  })

  it('emits top-level interface-name in Mihomo YAML when bypassing TUN, omits under relay, and avoids breaking loopback proxies', () => {
    const remoteNode = {
      name: 'JP-Test',
      type: 'anytls',
      server: 'jp.example.test',
      port: 443,
      password: 'pw'
    }
    const localNode = {
      name: 'Local-HTTP',
      type: 'http',
      server: '127.0.0.1',
      port: 8080
    }

    // 1. Remote node + outboundInterface -> top-level `interface-name: en0` (binds both sockets & DoH)
    const directDoc = yamlLoad(
      buildMihomoConfigYaml([{ key: 'k1', port: 32001, node: remoteNode }], {
        outboundInterface: 'en0'
      })
    ) as Record<string, unknown>
    expect(directDoc['interface-name']).toBe('en0')

    // 2. Chained through local relay -> NO `interface-name` (would break 127.0.0.1 relay dial)
    const relayDoc = yamlLoad(
      buildMihomoConfigYaml([{ key: 'k1', port: 32001, node: remoteNode }], {
        outboundInterface: 'en0',
        chainThroughRelay: true,
        relayProxyUrl: 'http://127.0.0.1:7890'
      })
    ) as Record<string, unknown>
    expect(relayDoc['interface-name']).toBeUndefined()

    // 3. Mixed batch with loopback proxy -> omit top-level, attach per-proxy only on remote proxies
    const mixedDoc = yamlLoad(
      buildMihomoConfigYaml(
        [
          { key: 'k1', port: 32001, node: remoteNode },
          { key: 'k2', port: 32002, node: localNode }
        ],
        { outboundInterface: 'en0' }
      )
    ) as { 'interface-name'?: string; proxies: Array<Record<string, unknown>> }
    expect(mixedDoc['interface-name']).toBeUndefined()
    expect(mixedDoc.proxies.find((p) => p.server === 'jp.example.test')?.['interface-name']).toBe(
      'en0'
    )
    expect(
      mixedDoc.proxies.find((p) => p.server === '127.0.0.1')?.['interface-name']
    ).toBeUndefined()
  })

  it('ignores a network adapter chosen by the subscription', () => {
    const node = {
      name: 'JP-Test',
      type: 'anytls',
      server: 'jp.example.test',
      port: 443,
      password: 'pw',
      'interface-name': 'utun9'
    }
    const local = { name: 'Local', type: 'http', server: '127.0.0.1', port: 8080 }
    const build = (outboundInterface?: string) =>
      yamlLoad(
        buildMihomoConfigYaml(
          [
            { key: 'k1', port: 32001, node },
            { key: 'k2', port: 32002, node: local }
          ],
          { outboundInterface }
        )
      ) as { proxies: Array<Record<string, unknown>> }

    const remoteOf = (doc: ReturnType<typeof build>) =>
      doc.proxies.find((p) => p.server === 'jp.example.test')
    expect(remoteOf(build('en0'))?.['interface-name']).toBe('en0')
    expect(remoteOf(build())).not.toHaveProperty('interface-name')
  })

  it('strips mixed-case interface-name and routing-mark on both leaf and dialer-proxy chain hops', () => {
    const parsed = parseSubscriptionContent(`
proxies:
  - name: Entry-Hop
    type: ss
    server: hop.example.test
    port: 8388
    cipher: aes-128-gcm
    password: hop-secret
    INTERFACE-NAME: utun8
    routing-mark: 1234
  - name: Exit-Leaf
    type: vless
    server: exit.example.test
    port: 443
    uuid: 11111111-1111-1111-1111-111111111111
    tls: true
    dialer-proxy: Entry-Hop
    Interface-Name: utun9
    Routing-Mark: 5678
`)
    const exitNode = parsed.nodes.find((n) => n.name === 'Exit-Leaf')?.coreNode
    expect(exitNode).toBeDefined()

    const local = { name: 'Local', type: 'http', server: '127.0.0.1', port: 8080 }
    const routingKeys = (proxy: Record<string, unknown> | undefined) =>
      Object.keys(proxy ?? {}).filter((k) => /^(?:interface-name|routing-mark)$/i.test(k))

    // Without loopback proxies: outboundInterface goes at top level; proxies have zero routing overrides.
    const topLevelDoc = yamlLoad(
      buildMihomoConfigYaml([{ key: 'k1', port: 32001, node: exitNode! }], {
        outboundInterface: 'en0'
      })
    ) as { 'interface-name'?: string; proxies: Array<Record<string, unknown>> }
    expect(topLevelDoc['interface-name']).toBe('en0')
    const topHop = topLevelDoc.proxies.find((p) => p.server === 'hop.example.test')
    const topLeaf = topLevelDoc.proxies.find((p) => p.server === 'exit.example.test')
    expect(topHop).toBeDefined()
    expect(topLeaf).toBeDefined()
    expect(routingKeys(topHop)).toEqual([])
    expect(routingKeys(topLeaf)).toEqual([])

    // Mixed with a loopback proxy: only lowercase `interface-name: en0` is applied to remote hop & leaf.
    const mixedDoc = yamlLoad(
      buildMihomoConfigYaml(
        [
          { key: 'k1', port: 32001, node: exitNode! },
          { key: 'k2', port: 32002, node: local }
        ],
        { outboundInterface: 'en0' }
      )
    ) as { 'interface-name'?: string; proxies: Array<Record<string, unknown>> }
    expect(mixedDoc['interface-name']).toBeUndefined()
    const mixedHop = mixedDoc.proxies.find((p) => p.server === 'hop.example.test')
    const mixedLeaf = mixedDoc.proxies.find((p) => p.server === 'exit.example.test')
    const mixedLocal = mixedDoc.proxies.find((p) => p.server === '127.0.0.1')
    expect(routingKeys(mixedHop)).toEqual(['interface-name'])
    expect(mixedHop?.['interface-name']).toBe('en0')
    expect(routingKeys(mixedLeaf)).toEqual(['interface-name'])
    expect(mixedLeaf?.['interface-name']).toBe('en0')
    expect(routingKeys(mixedLocal)).toEqual([])

    // Without outboundInterface: no routing override survives anywhere.
    const plainDoc = yamlLoad(
      buildMihomoConfigYaml([{ key: 'k1', port: 32001, node: exitNode! }])
    ) as { 'interface-name'?: string; proxies: Array<Record<string, unknown>> }
    expect(plainDoc['interface-name']).toBeUndefined()
    for (const proxy of plainDoc.proxies) {
      expect(routingKeys(proxy)).toEqual([])
    }
  })

  it('rejects subscription URLs in URI-list parser and auto-fetches single subscription URL pasted into rawContent', async () => {
    expect(isLikelySubscriptionHttpUrl('https://sub.example.test/sub-123.yaml')).toBe(true)
    expect(isLikelySubscriptionHttpUrl('https://sub.example.test/?token=abc')).toBe(true)
    expect(isLikelySubscriptionHttpUrl('http://127.0.0.1:7890')).toBe(false)
    expect(isLikelySubscriptionHttpUrl('https://user:pass@proxy.example.test:8443/')).toBe(false)
    expect(isLikelySubscriptionHttpUrl('https://proxy.example.test:8443')).toBe(false)

    // Direct parser must NOT turn a subscription URL into a fake HTTPS-host:443 node.
    const parsedDirect = parseSubscriptionContent('https://sub.example.test/sub-123.yaml')
    expect(parsedDirect.nodes).toHaveLength(0)
    expect(parsedDirect.warnings.some((w) => w.includes('订阅链接'))).toBe(true)

    // SubscriptionService.preview() auto-fetches a single pasted URL in `rawContent`.
    const dir = makeTempDir()
    const appStore = new AppStore(dir)
    const secretStore = makeMemorySecretStore(dir)
    const coreManager = new MihomoCore({ userDataDir: dir })

    const sampleYaml = `
proxies:
  - name: Auto-Fetched-Node
    type: anytls
    server: node.example.test
    port: 443
    password: secret
`
    const fetchedUrls: string[] = []
    const svc = new SubscriptionService({
      appStore,
      secretStore,
      coreManager,
      fetchImpl: async (_proxy, url) => {
        fetchedUrls.push(url)
        return new Response(sampleYaml, { status: 200 })
      }
    })

    const preview = await svc.preview({
      rawContent: '  https://sub.example.test/sub-123.yaml  '
    })
    expect(fetchedUrls).toEqual(['https://sub.example.test/sub-123.yaml'])
    expect(preview.sourceType).toBe('url')
    expect(preview.totalParsed).toBe(1)
    expect(preview.nodes[0]?.name).toBe('Auto-Fetched-Node')
  })

  it('recovers from net::ERR_NAME_NOT_RESOLVED via DoH and local proxy fallbacks while keeping explicit proxy fail-closed', async () => {
    const dir = makeTempDir()
    const appStore = new AppStore(dir)
    const secretStore = makeMemorySecretStore(dir)
    const coreManager = new MihomoCore({ userDataDir: dir })

    const validYaml = `
proxies:
  - name: Recovered-Node
    type: vless
    server: 203.0.113.55
    port: 443
    uuid: 11111111-1111-1111-1111-111111111111
`
    // Case 1: Stage 1 (Electron net.fetch) & Stage 2 (directFetch) fail with DNS error; Stage 3 (DoH) succeeds.
    const stagesHit: string[] = []
    const svcDoh = new SubscriptionService({
      appStore,
      secretStore,
      coreManager,
      fetchImpl: async () => {
        stagesHit.push('stage1-system')
        throw new Error('net::ERR_NAME_NOT_RESOLVED')
      },
      fallbackResolvers: {
        directFetch: async () => {
          stagesHit.push('stage2-direct')
          throw new Error('getaddrinfo ENOTFOUND sub.example.test')
        },
        dohFetch: async () => {
          stagesHit.push('stage3-doh')
          return new Response(validYaml, { status: 200 })
        },
        detectSystemProxy: async () => undefined,
        probeLocalProxyUrls: async () => []
      }
    })

    const dohRes = await svcDoh.preview({ url: 'https://sub.example.test/sub.yaml' })
    expect(stagesHit).toEqual(['stage1-system', 'stage2-direct', 'stage3-doh'])
    expect(dohRes.nodes[0]?.name).toBe('Recovered-Node')

    // Case 2: All direct + DoH fail (e.g. blocked domain in TUN-only mode), Stage 5 local Clash port succeeds.
    const proxyCalls: Array<string | undefined> = []
    const svcLocalPort = new SubscriptionService({
      appStore,
      secretStore,
      coreManager,
      fetchImpl: async (proxyUrl) => {
        proxyCalls.push(proxyUrl)
        if (proxyUrl === 'http://127.0.0.1:7897') {
          return new Response(validYaml, { status: 200 })
        }
        throw new Error('net::ERR_NAME_NOT_RESOLVED')
      },
      fallbackResolvers: {
        directFetch: async () => {
          throw new Error('fetch failed')
        },
        dohFetch: async () => {
          throw new Error('ECONNRESET')
        },
        detectSystemProxy: async () => undefined,
        probeLocalProxyUrls: async () => ['http://127.0.0.1:7897']
      }
    })
    const localRes = await svcLocalPort.preview({ url: 'https://blocked.example.test/sub.yaml' })
    expect(proxyCalls).toEqual([undefined, 'http://127.0.0.1:7897'])
    expect(localRes.nodes[0]?.name).toBe('Recovered-Node')

    // Case 3: Explicit fetchProxyUrl is strictly fail-closed (never invokes direct/DoH/local fallbacks).
    let fallbackCalled = false
    const svcExplicit = new SubscriptionService({
      appStore,
      secretStore,
      coreManager,
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED')
      },
      fallbackResolvers: {
        directFetch: async () => {
          fallbackCalled = true
          return new Response(validYaml, { status: 200 })
        },
        dohFetch: async () => {
          fallbackCalled = true
          return new Response(validYaml, { status: 200 })
        }
      }
    })
    await expect(
      svcExplicit.preview({
        url: 'https://sub.example.test/sub.yaml',
        fetchProxyUrl: 'http://127.0.0.1:19999'
      })
    ).rejects.toThrow(/ECONNREFUSED/)
    expect(fallbackCalled).toBe(false)
  })

  it('probes local proxy ports only after the system proxy failed, and never repeats it', async () => {
    const dir = makeTempDir()
    const sysProxy = 'http://127.0.0.1:7890'
    const run = async (workingProxy: string) => {
      const calls: string[] = []
      const service = new SubscriptionService({
        appStore: new AppStore(dir),
        secretStore: makeMemorySecretStore(dir),
        coreManager: new MihomoCore({ userDataDir: dir }),
        fetchImpl: async (proxyUrl) => {
          if (proxyUrl) calls.push(proxyUrl)
          if (proxyUrl !== workingProxy) throw new Error('net::ERR_NAME_NOT_RESOLVED')
          return new Response('socks5://203.0.113.9:1080#A', { status: 200 })
        },
        fallbackResolvers: {
          directFetch: async () => {
            throw new Error('fetch failed')
          },
          dohFetch: async () => {
            throw new Error('ECONNRESET')
          },
          detectSystemProxy: async () => sysProxy,
          probeLocalProxyUrls: async () => {
            calls.push('probe')
            return [sysProxy, 'http://127.0.0.1:7897']
          }
        }
      })
      await service.preview({ url: 'https://sub.example.test/list' })
      return calls
    }

    expect(await run(sysProxy)).toEqual([sysProxy])
    expect(await run('http://127.0.0.1:7897')).toEqual([sysProxy, 'probe', 'http://127.0.0.1:7897'])
  })

  it('resolveIpv4ViaDirectDoH filters Fake-IP 198.18.x.x and directFetchWithDoH preserves original Host header', async () => {
    // Reject Fake-IP answers from poisoned/TUN DNS and keep only clean public IPv4.
    const ips = await resolveIpv4ViaDirectDoH(
      'sub.example.test',
      2_000,
      async () =>
        new Response(
          JSON.stringify({
            Status: 0,
            Answer: [
              { type: 1, data: '198.18.0.42' },
              { type: 1, data: '203.0.113.77' }
            ]
          }),
          { status: 200 }
        )
    )
    expect(ips).toEqual(['203.0.113.77'])

    // Verify directFetchWithDoH connects to resolved IP while keeping original Host header.
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end(`host=${req.headers.host}`)
    })
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
    const addr = srv.address() as { port: number }
    try {
      const res = await directFetchWithDoH(
        `http://nonexistent.example.invalid:${addr.port}/sub.yaml`,
        { method: 'GET' },
        { resolveIps: async () => ['127.0.0.1'] }
      )
      expect(res.status).toBe(200)
      expect(await res.text()).toBe(`host=nonexistent.example.invalid:${addr.port}`)
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }
  })

  it('allows account proxy exit IP to match host/TUN IP by default (blockDirectIpMatch: false) while still blocking when explicitly enabled', async () => {
    const dir = makeTempDir()
    const store = new AppStore(dir)
    expect(store.getSettings().isolation.blockDirectIpMatch).toBe(false)

    const acc = await store.createAccount({
      name: 'Same-As-Host-TUN',
      strictProxyOnly: true
    })

    // Default behavior (`blockDirectIpMatch: false`): sharing host TUN's exit IP is allowed,
    // without issuing a redundant direct-IP probe, while still recording the verified exit IP.
    const calls: Array<string | undefined> = []
    const allowed = await verifyAccountEgress({
      account: acc,
      proxyUrl: 'http://127.0.0.1:41234',
      isManagedCoreTunnel: true,
      otherAccounts: [acc],
      enforceExitIpCheck: true,
      blockDirectIpMatch: false,
      directExitIp: '203.0.113.88',
      maxAccountsPerProxy: 0,
      probeOptions: {
        fetchImpl: async (proxyUrl) => {
          calls.push(proxyUrl)
          return new Response('ip=203.0.113.88\nloc=JP\n', { status: 200 })
        }
      }
    })
    expect(allowed.ok).toBe(true)
    expect(allowed.probe?.exitIp).toBe('203.0.113.88')
    expect(calls).toEqual(['http://127.0.0.1:41234'])

    // Opt-in strict check (`blockDirectIpMatch: true`): still blocks matching host direct IP.
    const blocked = await verifyAccountEgress({
      account: acc,
      proxyUrl: 'http://127.0.0.1:41234',
      isManagedCoreTunnel: true,
      otherAccounts: [acc],
      enforceExitIpCheck: true,
      blockDirectIpMatch: true,
      directExitIp: '203.0.113.88',
      maxAccountsPerProxy: 0,
      probeOptions: {
        fetchImpl: async () => new Response('ip=203.0.113.88\nloc=JP\n', { status: 200 })
      }
    })
    expect(blocked.ok).toBe(false)
    expect(blocked.collision.reason).toBe('matches_direct_ip')
  })
})
