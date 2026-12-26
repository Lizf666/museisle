/**
 * Shared domain contracts for MuseIsle.
 *
 * Wave 2 workers (`isolation`, `orchestrator`, `ui`) and Wave 3 wiring all import
 * from `@shared/types` and `@shared/ipc`. Keep every interface additive and strictly typed.
 */

export type AccountVisibility = 'team' | 'standalone'

export type AccountHealth = 'active' | 'checkpoint' | 'banned' | 'quarantined'

export type AccountLiveState =
  | 'offline'
  | 'connecting'
  | 'idle'
  | 'streaming'
  | 'waiting_approval'
  | 'blocked'
  | 'error'

export type ProxyScheme = 'http' | 'https' | 'socks5' | 'socks5h'

export type CoreProxyProtocol =
  | 'vless'
  | 'hysteria2'
  | 'hysteria'
  | 'anytls'
  | 'openvpn'
  | 'ss'
  | 'ssr'
  | 'vmess'
  | 'trojan'
  | 'tuic'
  | 'wireguard'
  | 'snell'
  | 'mieru'
  | 'ssh'
  | 'masque'
  | 'sudoku'
  | 'trusttunnel'

export type ProxyProtocol = ProxyScheme | CoreProxyProtocol

export type ProxyMode = 'direct' | ProxyScheme

export type ProxySlotStatus = 'available' | 'assigned' | 'quarantined' | 'error'

export type CnLeakStatus = 'clean' | 'cn_leaked' | 'unknown'

export interface CnLeakCheckResult {
  status: CnLeakStatus
  /** ISO-3166-1 alpha-2 country code returned by Instagram signup endpoint (e.g. `JP`, `US`, `CN`). */
  countryCode?: string
  /** True when `countryCode === 'CN'` ("送中"). */
  isCnLeaked: boolean
  error?: string
  checkedAt: number
}

export interface UserAgentBrand {
  brand: string
  version: string
}

export interface UserAgentMetadata {
  brands: UserAgentBrand[]
  fullVersionList?: UserAgentBrand[]
  fullVersion: string
  platform: string
  platformVersion: string
  architecture: string
  model: string
  mobile: boolean
  bitness?: string
  wow64?: boolean
}

export type FingerprintGeoMode = 'auto_proxy' | 'locked'

export type DeviceOsFamily = 'macos' | 'windows'

export type DeviceOsPreference = 'auto' | DeviceOsFamily

export interface FingerprintWebglProfile {
  vendor: string
  renderer: string
}

export interface FingerprintProfile {
  /** Deterministic immutable seed generated at account creation. */
  profileSeed: string
  /** Device preset identifier from the coherent macOS/Windows device library. */
  devicePresetId?: string
  /** Human-readable device preset label (e.g. `MacBook Pro 14" (M3)` or `Windows 11 · RTX 4060`). */
  deviceLabel?: string
  /** Target OS family for this frozen profile (`'macos'` | `'windows'`). */
  deviceOs?: DeviceOsFamily
  /** Frozen User-Agent string aligned with `userAgentMetadata`. */
  userAgent: string
  /** Frozen Client Hints metadata for CDP `Network.setUserAgentOverride`. */
  userAgentMetadata: UserAgentMetadata
  /** IANA timezone aligned with proxy country (e.g. `Asia/Tokyo`, `Asia/Hong_Kong`, `Asia/Singapore`). */
  timezone: string
  /** BCP-47 locale aligned with proxy country (e.g. `ja-JP`, `zh-HK`, `en-SG`). */
  locale: string
  /** HTTP Accept-Language header aligned with locale. */
  acceptLanguage: string
  /**
   * Region alignment strategy:
   * - `'auto_proxy'` (default): automatically align timezone/locale/Accept-Language to bound proxy country.
   * - `'locked'`: lock timezone/locale/Accept-Language to a chosen region regardless of proxy changes.
   */
  geoMode?: FingerprintGeoMode
  /** ISO-3166-1 alpha-2 country code associated with the current geo profile (e.g. `HK`, `JP`, `SG`, `TW`). */
  regionCode?: string
  /** Common realistic hardwareConcurrency bucket matching the device profile. */
  hardwareConcurrency: 4 | 6 | 8 | 10 | 12 | 14 | 16
  /** Common realistic deviceMemory bucket in GB (Chrome spec caps at 8; legacy 16 is clamped at runtime). */
  deviceMemory: 4 | 8 | 16
  /** Common realistic screen geometry bucket. */
  screen: {
    width: number
    height: number
    colorDepth: 24
    devicePixelRatio: 1 | 1.25 | 1.5 | 2
    availWidth?: number
    availHeight?: number
    availTop?: number
    availLeft?: number
  }
  /** Coherent WebGL UNMASKED_VENDOR_WEBGL / UNMASKED_RENDERER_WEBGL pair matching `deviceOs`. */
  webgl?: FingerprintWebglProfile
  /** Deterministic micro-noise offsets for Canvas/AudioContext differentiation. */
  noiseSeed: number
  createdAt: number
}

export type AccountAvatarKind = 'video' | 'image'

export interface AccountAvatar {
  /** Local filename stored under `userData/avatars/` (e.g. `<accountId>.webm`). */
  fileName: string
  /** Validated media MIME type (e.g. `video/webm`, `video/mp4`, `image/png`). */
  mimeType: string
  /** Controls renderer playback (`<video>` for animated Muse avatars, `<img>` for static fallback). */
  kind: AccountAvatarKind
  /** SHA-256 hex digest of cached media bytes for change detection & cache-busting. */
  sha256: string
  /** File size in bytes. */
  sizeBytes: number
  /** Epoch ms when the avatar file was last written. */
  updatedAt: number
}

export type AccountProvider = 'muse' | 'hark' | 'heymomo'

export type MicrophoneAccess = 'allowed' | 'blocked'

export interface MuseAccount {
  id: string
  name: string
  /** Target platform (`'muse'` by default for backwards compatibility with existing accounts). */
  provider?: AccountProvider
  /** Manual user-authored role note; primary routing signal for Orchestrator & MCP. */
  roleNote: string
  /** `'team'` (default for Muse) participates in collaboration; `'standalone'` triggers 5-layer airgap. */
  visibility: AccountVisibility
  /** Keep view resident in the warm pool (never evicted). */
  pinned: boolean
  /** Bound proxy slot ID from the proxy pool (`null` only when direct/unassigned). */
  proxySlotId: string | null
  /** Optional proxy pool binding (`pool_xxx`): account prefers/draws nodes from this pool. */
  proxyPoolId?: string | null
  /**
   * Optional per-account auto-failover override: when `true`, automatically switches to the next
   * healthy non-CN-leaked node in the same pool if the active node fails or is CN-leaked.
   * When `undefined`, inherits `ProxyPool.autoFailover` (which defaults to `false`).
   */
  autoFailoverInPool?: boolean
  /** Fail-closed default `true`: refuse to load the target site without a verified proxy. */
  strictProxyOnly: boolean
  /** Permanently frozen per-account fingerprint profile. */
  fingerprint: FingerprintProfile
  /** Locally cached Muse avatar media synced from this account's isolated view. */
  avatar?: AccountAvatar | null
  /** Per-account microphone access choice (`undefined` prompts on first own-domain audio request). */
  microphoneAccess?: MicrophoneAccess
  health: AccountHealth
  lastVerifiedExitIp?: string
  lastVerifiedCountry?: string
  lastLatencyMs?: number
  lastVerifiedAt?: number
  quarantinedReason?: string
  createdAt: number
  updatedAt: number
}

export interface CreateAccountInput {
  name: string
  /** Target platform (`'muse' | 'hark' | 'heymomo'`; defaults to `'muse'`). */
  provider?: AccountProvider
  roleNote?: string
  visibility?: AccountVisibility
  pinned?: boolean
  proxySlotId?: string | null
  proxyPoolId?: string | null
  autoFailoverInPool?: boolean
  strictProxyOnly?: boolean
  /** Optional target device OS for the new account (`'auto'` defaults to matching the host OS). */
  deviceOs?: DeviceOsPreference
  fingerprint?: Partial<FingerprintProfile>
}

export type FingerprintGeoPatch = Partial<
  Pick<FingerprintProfile, 'geoMode' | 'regionCode' | 'timezone' | 'locale' | 'acceptLanguage'>
>

export interface UpdateAccountInput {
  name?: string
  roleNote?: string
  visibility?: AccountVisibility
  pinned?: boolean
  proxySlotId?: string | null
  proxyPoolId?: string | null
  /** Pass `null` to clear per-account override and inherit the pool's `autoFailover` toggle. */
  autoFailoverInPool?: boolean | null
  strictProxyOnly?: boolean
  /** Update fingerprint geo strategy (auto-follow proxy vs locked region) or timezone/locale. */
  fingerprint?: FingerprintGeoPatch
  /**
   * Explicitly regenerate the account's hardware/OS device fingerprint (e.g. switch a legacy Windows
   * profile to `'macos'` or roll a fresh preset) while preserving geo settings & proxy bindings.
   */
  regenerateDeviceFingerprint?: boolean | DeviceOsPreference
  /**
   * Wipe this account's isolated Electron partition storage & cache (Cookies, localStorage,
   * IndexedDB, CacheStorage, HTTP cache) while preserving account settings & proxy bindings.
   * Strongly recommended when switching OS family (e.g. Windows -> macOS) so stale OS-era
   * cookies or one-click login tokens cannot clash with the new device fingerprint.
   */
  clearBrowserData?: boolean
  /** Update or clear (`null`) the locally cached Muse avatar metadata. */
  avatar?: AccountAvatar | null
  /** Update per-account microphone access (`null` clears saved choice to prompt next time). */
  microphoneAccess?: MicrophoneAccess | null
  health?: AccountHealth
  /** Pass `null` when the current node's exit IP / country could not be determined. */
  lastVerifiedExitIp?: string | null
  lastVerifiedCountry?: string | null
  lastLatencyMs?: number
  lastVerifiedAt?: number
  quarantinedReason?: string
  /** When switching `team` -> `standalone`, optionally erase historical memory & diary records. */
  eraseHistoryOnStandalone?: boolean
}

/** Named proxy pool grouping slots, optional subscription URL, and optional auto-failover policy. */
export interface ProxyPool {
  id: string
  name: string
  note?: string
  /** True for the built-in default pool (`pool_default`), which cannot be deleted. */
  isDefault?: boolean
  /**
   * Optional auto-failover toggle (default `false`): when enabled, accounts using this pool
   * automatically switch to the next healthy non-CN-leaked node in this pool on failure/CN-leak.
   */
  autoFailover?: boolean
  /** Local subscription URL bound to this pool for one-click refresh (stored locally in userData). */
  subscriptionUrl?: string
  /** Optional proxy URL used only when refreshing this pool's subscription. */
  subscriptionFetchProxy?: string
  lastSyncedAt?: number
  lastSyncSummary?: string
  lastSyncError?: string
  createdAt: number
  updatedAt: number
}

export interface CreateProxyPoolInput {
  name: string
  note?: string
  autoFailover?: boolean
  /** Optional subscription URL bound to this pool for one-click refresh. */
  subscriptionUrl?: string
  subscriptionFetchProxy?: string
}

export interface UpdateProxyPoolInput {
  name?: string
  note?: string
  autoFailover?: boolean
  /** Provide a URL string to save/replace, empty string or `null` to clear, or `undefined` to keep unchanged. */
  subscriptionUrl?: string | null
  subscriptionFetchProxy?: string
}

export interface SyncProxyPoolOptions {
  /** Probe synced nodes & run CN-leak check after refreshing (default `false` for fast sync; UI offers quick check). */
  probeAfterSync?: boolean
  checkCnLeak?: boolean
  /**
   * Remove nodes this pool's subscription added earlier but no longer contains, if no account uses them.
   * Nodes added by hand or imported from another subscription are never removed.
   */
  pruneUnboundRemoved?: boolean
  fetchProxyUrl?: string
}

export interface SyncProxyPoolResult {
  pool: ProxyPool
  added: number
  updated: number
  removed: number
  totalInPool: number
  /** Existing nodes whose credentials or endpoint settings were replaced, so open accounts must reconnect. */
  credentialChangedSlotIds: string[]
  probed?: number
  cleanCount?: number
  cnLeakedCount?: number
  items: ProxySlot[]
  pools: ProxyPool[]
}

/** Public view of a proxy slot (never exposes plaintext password or private keys to renderer). */
export interface ProxySlot {
  id: string
  /** Owning proxy pool ID (defaults to `pool_default` for backward compatibility). */
  poolId?: string
  /** Pool whose bound subscription added this node; only such nodes are pruned when they vanish upstream. */
  syncedFromPoolId?: string
  label?: string
  scheme: ProxyScheme
  /** Underlying protocol (e.g. `vless`, `hysteria2`, `anytls`, `openvpn`, `ss`, `vmess`, `trojan`, `tuic`, `wireguard`). */
  protocol?: ProxyProtocol
  /** True when traffic must be tunneled through the built-in proxy core (`mihomo`). */
  coreManaged?: boolean
  /** Compact transport/cipher summary for UI display (e.g. `REALITY · Vision`, `TCP · AES-128-CBC`). */
  protocolDetail?: string
  /** Optional import origin label (e.g. filename or subscription hostname; never stores raw secret URLs). */
  sourceLabel?: string
  /** Deterministic deduplication key for core-managed nodes. */
  nodeFingerprint?: string
  host: string
  port: number
  username?: string
  hasPassword: boolean
  /** Reference key inside `SecretStore` for encrypted credentials or encrypted core node config (main-process internal). */
  secretRef?: string
  status: ProxySlotStatus
  /** Primary bound account ID (kept synced with `assignedAccountIds[0]` for backward compatibility). */
  assignedAccountId?: string
  /** All account IDs bound to this proxy slot (up to `isolation.maxAccountsPerProxy`, max 3). */
  assignedAccountIds?: string[]
  lastExitIp?: string
  lastCountry?: string
  lastLatencyMs?: number
  lastCheckedAt?: number
  lastError?: string
  /** Last Instagram `country_code` CN geo-leak ("送中") check status. */
  lastCnLeakStatus?: CnLeakStatus
  /** ISO-3166-1 alpha-2 country code returned by Instagram (`CN` means "送中"). */
  lastIgCountryCode?: string
  lastCnLeakError?: string
  lastCnLeakCheckedAt?: number
  quarantinedAt?: number
  quarantinedReason?: string
  createdAt: number
}

/** Decrypted proxy credentials used strictly inside the main process. */
export interface ProxyCredentials {
  scheme: ProxyScheme
  host: string
  port: number
  username?: string
  password?: string
}

export interface ProxyProbeResult {
  ok: boolean
  exitIp?: string
  country?: string
  latencyMs?: number
  suggestedTimezone?: string
  suggestedLocale?: string
  /** Instagram CN geo-leak ("送中") detection status. */
  cnLeakStatus?: CnLeakStatus
  /** ISO-3166-1 alpha-2 country code reported by Instagram (`CN` = 送中). */
  igCountryCode?: string
  cnLeakError?: string
  error?: string
  checkedAt: number
}

export interface ProxyCoreStatus {
  available: boolean
  engine: 'mihomo'
  binaryPath?: string
  version?: string
  source?: 'custom' | 'bundled' | 'userData' | 'path'
  supportedProtocols: CoreProxyProtocol[]
  /** Auto-detected active physical outbound NIC (e.g. `en0`, `WLAN`, `eth0`) for bypassing host TUN. */
  detectedPhysicalInterface?: string
  error?: string
}

export interface ParsedSubscriptionNodeSummary {
  tempId: string
  name: string
  protocol: ProxyProtocol
  protocolDetail?: string
  host: string
  port: number
  coreManaged: boolean
  supported: boolean
  unsupportedReason?: string
  probe?: ProxyProbeResult
}

export interface SubscriptionPreviewInput {
  /** Remote Clash/V2Ray subscription URL (`http://` or `https://`). */
  url?: string
  /** Raw Clash YAML, URI lines, Base64 URI list, or `.ovpn` content. */
  rawContent?: string
  /** Optional display label (e.g. uploaded filename). */
  sourceLabel?: string
  /** Optional custom proxy URL used only when fetching `url`. */
  fetchProxyUrl?: string
}

export interface SubscriptionPreviewResult {
  sessionId: string
  sourceType: 'url' | 'yaml' | 'uri_list' | 'ovpn'
  sourceLabel?: string
  totalParsed: number
  supportedCount: number
  unsupportedCount: number
  nodes: ParsedSubscriptionNodeSummary[]
  warnings: string[]
}

export interface SubscriptionCheckInput {
  sessionId: string
  /** Optional subset of `tempId`s to check; checks all supported nodes when omitted. */
  tempIds?: string[]
  /** Run Instagram `country_code` ("送中") detection on every reachable node (default `true`). */
  checkCnLeak?: boolean
  /** Max concurrent probes (1..10, default 5). */
  concurrency?: number
  /** Per-node timeout in ms (default 12000). */
  timeoutMs?: number
}

export interface SubscriptionCheckResult {
  sessionId: string
  checkedCount: number
  reachableCount: number
  cleanCount: number
  cnLeakedCount: number
  unknownCnCount: number
  results: Record<string, ProxyProbeResult>
}

export interface SubscriptionImportInput {
  sessionId: string
  /** Specific `tempId`s to import; if omitted, imports all supported nodes respecting `excludeCnLeaked` / `onlyReachable`. */
  tempIds?: string[]
  /** Skip nodes detected as CN-leaked ("送中"). */
  excludeCnLeaked?: boolean
  /** Only import nodes whose probe succeeded. */
  onlyReachable?: boolean
  /** Target proxy pool ID (defaults to `pool_default`). */
  poolId?: string
  /** When provided, creates a new proxy pool with this name and imports into it. */
  newPoolName?: string
  /** Optional auto-failover toggle when creating a new pool during import. */
  autoFailover?: boolean
  /** Save the previewed subscription URL (encrypted) onto the target pool for future one-click refresh. */
  saveSubscriptionToPool?: boolean
}

export interface SubscriptionImportResult {
  poolId: string
  added: number
  skippedDuplicates: number
  skippedCnLeaked: number
  total: number
  items: ProxySlot[]
  pools: ProxyPool[]
}

export interface SystemProxyDetectionResult {
  detected: boolean
  proxyUrl?: string
  raw?: string
  source?: 'electron' | 'env' | 'none'
  message?: string
}

export interface ExitIpCollisionCheck {
  ok: boolean
  exitIp?: string
  directExitIp?: string
  collidingAccountId?: string
  collidingAccountName?: string
  /** Total accounts (including current account) using this exact exit IP. */
  sharedAccountCount?: number
  /** Peer account names currently sharing this exact exit IP. */
  sharedAccountNames?: string[]
  reason?: 'matches_direct_ip' | 'collides_with_account' | 'probe_failed'
  message?: string
}

export type OrchestratorToolCallMode = 'native_tools' | 'json_fallback'

export type OrchestratorProxyMode = 'system' | 'direct' | 'custom'

export interface OrchestratorConfig {
  /** OpenAI-compatible base URL (normalized to `/chat/completions`). */
  baseUrl: string
  /** SecretStore reference key for the encrypted API key (never stored in plaintext). */
  apiKeyRef: string
  /** True when an encrypted API key exists in SecretStore (computed view field). */
  hasApiKey?: boolean
  model: string
  temperature: number
  maxTokens: number
  requestTimeoutMs: number
  toolCallMode: OrchestratorToolCallMode
  /** Advanced setting: exact HTTP `User-Agent` header override. */
  customUserAgent: string
  /** Advanced setting: additional HTTP headers sent with every `/chat/completions` call. */
  customHeaders: Record<string, string>
  /** Physically isolated from Muse proxy pool: never reuses a Muse residential proxy. */
  proxyMode: OrchestratorProxyMode
  customProxyUrl?: string
}

export interface OrchestratorConfigUpdateInput
  extends Partial<Omit<OrchestratorConfig, 'apiKeyRef' | 'hasApiKey'>> {
  /** Optional new plaintext API key; encrypted via `safeStorage` into `SecretStore`. */
  apiKey?: string
  /** Explicitly clear the stored API key. */
  clearApiKey?: boolean
}

export interface OrchestratorTestResult {
  ok: boolean
  endpoint: string
  sentUserAgent: string
  statusCode?: number
  latencyMs: number
  modelReply?: string
  error?: string
}

export type TaskSource = 'orchestrator' | 'room' | 'mcp_delegate' | 'mcp_direct' | 'manual'

export type TaskStatus =
  | 'queued'
  | 'running'
  | 'waiting_approval'
  | 'completed'
  | 'failed'
  | 'cancelled'

export interface TaskRecord {
  id: string
  source: TaskSource
  /** Target team Muse account ID (`null` for parent orchestration tasks). */
  accountId: string | null
  parentTaskId?: string
  roomId?: string
  title: string
  prompt: string
  status: TaskStatus
  resultText?: string
  artifactsSummary?: string[]
  error?: string
  /** Applied anti-correlation stagger delay in milliseconds. */
  staggerDelayMs?: number
  createdAt: number
  startedAt?: number
  completedAt?: number
  updatedAt: number
}

export type RoomMode = 'orchestrator_led' | 'manual_mention'

export interface Room {
  id: string
  name: string
  description?: string
  mode: RoomMode
  /** Team-only Muse account IDs; standalone accounts are strictly stripped. */
  memberAccountIds: string[]
  orchestratorEnabled: boolean
  createdAt: number
  updatedAt: number
}

export type RoomMessageRole = 'user' | 'orchestrator' | 'muse' | 'system'

export interface RoomMessage {
  id: string
  roomId: string
  role: RoomMessageRole
  authorId?: string
  authorName: string
  content: string
  mentionedAccountIds?: string[]
  taskIds?: string[]
  status?: 'streaming' | 'done' | 'error'
  createdAt: number
}

export interface OrchestratorMessage {
  id: string
  sessionId: string
  role: 'user' | 'assistant' | 'tool' | 'system'
  content: string
  toolName?: string
  toolArgs?: Record<string, unknown>
  toolResult?: string
  dispatchedTaskIds?: string[]
  createdAt: number
}

export type ManualObserverMode = 'off' | 'title_only' | 'summary'

export interface MemorySettings {
  /** Track B manual observer mode for `team` accounts. Default: `'off'`. */
  manualObserverMode: ManualObserverMode
  /** Debounce quiet window before recording manual activity (default 15000 ms). */
  observerDebounceMs: number
  /** Auto-summarize previous day's diary on first daily launch. */
  autoDailySummary: boolean
  /** Approximate token budget for Orchestrator context assembly. */
  contextTokenBudget: number
}

export type McpRoutingPolicy = 'both' | 'orchestrator_only' | 'direct_only'

export type McpApprovalMode = 'prompt_every_write' | 'allow_authorized' | 'read_only'

export interface McpSettings {
  enabled: boolean
  host: '127.0.0.1'
  port: number
  /** Default `'both'`: expose both `delegate_task` and `send_to_muse`. */
  routingPolicy: McpRoutingPolicy
  approvalMode: McpApprovalMode
  /** Minimum cooldown seconds between external dispatches to the same Muse account. */
  cooldownSec: number
  /** Maximum external write dispatches per hour per account. */
  maxTasksPerHour: number
  /** SecretStore reference key for the 256-bit Bearer Token. */
  bearerTokenRef: string
}

export type McpApprovalDecision = 'pending' | 'approved' | 'denied' | 'expired'

export interface McpApprovalRequest {
  id: string
  toolName: 'delegate_task' | 'send_to_muse'
  clientName?: string
  accountId?: string
  accountName?: string
  promptPreview: string
  fullPrompt: string
  decision: McpApprovalDecision
  createdAt: number
  expiresAt: number
  decidedAt?: number
}

export interface IsolationSettings {
  /** Number of active Muse views kept warm in memory (1..8, default 4). */
  warmPoolSize: number
  /** Maximum accounts allowed to share a single proxy slot (`0` = unlimited, default; or `1..3`). */
  maxAccountsPerProxy: number
  /** Minimum anti-correlation stagger delay in ms (default 3000). */
  staggerMinMs: number
  /** Maximum anti-correlation stagger delay in ms (default 12000). */
  staggerMaxMs: number
  /** Block account launch when exit IP leaks host direct IP (and optionally enforces positive maxAccountsPerProxy cap). */
  enforceExitIpCheck: boolean
  /** Automatically verify proxy health before loading `https://muse.ai`. */
  preLaunchProxyCheck: boolean
  /** Route overseas proxy slots through a local upstream relay proxy (e.g. Clash/v2rayN in Mainland China). */
  relayProxyEnabled?: boolean
  /** Local upstream relay proxy URL (e.g. `http://127.0.0.1:7890` or `socks5://127.0.0.1:7891`). */
  relayProxyUrl?: string
  /** Automatically run Instagram `country_code` ("送中") detection during proxy probes (default `true`). */
  checkCnLeakOnProbe?: boolean
  /** Block account launch when the bound proxy node is detected as CN-leaked ("送中", `IG: CN`). */
  blockCnLeakedProxy?: boolean
  /** Chain built-in proxy core nodes (e.g. OpenVPN) through the Mainland relay proxy when enabled. */
  chainCoreThroughRelay?: boolean
  /** Optional custom path to local `mihomo` binary (overrides bundled/userData core). */
  proxyCoreBinaryPath?: string
  /** Bind built-in Mihomo outbound sockets directly to the host physical NIC (`interface-name`) to bypass host TUN (default `true`). */
  bypassHostTun?: boolean
  /** Optional explicit physical interface name for TUN bypass (e.g. `en0`, `WLAN`, `eth0`; empty = auto-detect). */
  bypassTunInterface?: string
  /** Block launch when a proxy's exit IP matches the host's current direct/TUN exit IP (default `false`, allowing accounts to share the same node as host TUN). */
  blockDirectIpMatch?: boolean
}

export type ThemeMode = 'system' | 'light' | 'dark'

export type LocaleCode = 'zh-CN' | 'en-US'

export interface AppSettings {
  theme: ThemeMode
  /** Internal one-time migration marker for switching legacy default `'dark'` to `'light'`. */
  themeDefaultMigratedV2?: boolean
  /** Internal one-time migration marker for switching legacy per-IP cap to unlimited (`0`). */
  unlimitedIpSharingMigratedV1?: boolean
  locale: LocaleCode
  isolation: IsolationSettings
  memory: MemorySettings
  mcp: McpSettings
  orchestrator: OrchestratorConfig
}

/** Why a requested host-TUN bypass is not in effect for an account's proxy traffic. */
export type TunBypassIssueReason = 'core_missing' | 'interface_not_found' | 'interface_is_tun'

export interface TunBypassIssue {
  reason: TunBypassIssueReason
  /** Host TUN adapter currently capturing traffic (e.g. `Meta`, `utun4`). */
  hostTunInterface: string
  /** User-facing explanation including how to fix it. */
  message: string
}

export interface NetworkAuditSnapshot {
  accountId: string
  partition: string
  proxySlotId: string | null
  proxyPoolId?: string | null
  proxyPoolName?: string
  proxyStatus: 'standby' | 'connected' | 'blocked_fail_closed' | 'direct' | 'error'
  /** Set while the connected node no longer answers; traffic stays on the node, never on the host network. */
  nodeUnreachable?: { since: number; message: string }
  /** The Muse page failed to load over a connected route. `nodeOk` is set once the node was checked and works. */
  pageLoadError?: { message: string; nodeOk?: boolean }
  proxyProtocol?: ProxyProtocol
  coreTunnelActive?: boolean
  localBridgeUrl?: string
  /** True when this account's proxy traffic is chained through the configured Mainland relay proxy. */
  relayActive?: boolean
  /** Sanitized relay proxy endpoint (`scheme://host:port`) when `relayActive` is true. */
  relayEndpoint?: string
  /** Physical NIC this account's core tunnel is bound to (host TUN bypass in effect). */
  outboundInterface?: string
  /** Set when a host TUN is active but this account's proxy traffic could not bypass it. */
  tunBypassIssue?: TunBypassIssue
  verifiedExitIp?: string
  verifiedCountry?: string
  /** Number of accounts currently using this exact exit IP (or proxy slot). */
  ipSharedAccountCount?: number
  /** Names of accounts currently using this exact exit IP (or proxy slot). */
  ipSharedAccountNames?: string[]
  cnLeakStatus?: CnLeakStatus
  igCountryCode?: string
  latencyMs?: number
  webrtcPolicy: 'disable_non_proxied_udp'
  quicDisabled: boolean
  remoteDnsEnforced: boolean
  cdpFingerprintApplied: boolean
  bridgeInjected: boolean
  lastError?: string
  checkedAt: number
}

export interface AccountRuntimeSnapshot {
  accountId: string
  liveState: AccountLiveState
  isAttached: boolean
  isWarm: boolean
  url?: string
  sessionTitle?: string
  adapterHealthy: boolean
  adapterWarning?: string
  activeTaskId?: string
  queuedCount: number
  network: NetworkAuditSnapshot
}

export interface RuntimeStatusSnapshot {
  totalAccounts: number
  teamAccounts: number
  standaloneAccounts: number
  activeViews: number
  warmPoolSize: number
  proxiesTotal: number
  proxiesHealthy: number
  proxiesQuarantined: number
  mcpRunning: boolean
  mcpPort: number
  mcpPendingApprovals: number
  directExitIp?: string
  accounts: Record<string, AccountRuntimeSnapshot>
}

export interface ViewBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface SplitViewLayout {
  enabled: boolean
  primaryAccountId: string | null
  secondaryAccountId: string | null
}

export interface DiaryEntrySummary {
  date: string
  filePath: string
  entryCount: number
  hasSummary: boolean
}

export interface MemorySearchHit {
  source: 'memory' | 'muse' | 'diary'
  fileName: string
  date?: string
  accountId?: string
  snippet: string
  score: number
}

export interface MuseBridgeActivityEvent {
  accountId: string
  kind: 'session_state' | 'manual_activity' | 'adapter_health' | 'approval_required'
  liveState?: AccountLiveState
  sessionTitle?: string
  summaryText?: string
  adapterHealthy?: boolean
  adapterWarning?: string
  timestamp: number
}
