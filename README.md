<p align="center">
  <img src="./docs/assets/hero-banner.png" alt="MuseIsle — Anti-Chain-Ban Multi-Account Desktop Workstation for Muse, Hark & Hey Momo" width="100%" />
</p>

<h1 align="center">MuseIsle</h1>

<p align="center">
  <strong>English</strong> | <a href="./README.zh-CN.md">简体中文</a> | <a href="./README.ja.md">日本語</a>
</p>

> A lightweight, anti-chain-ban multi-account Electron desktop workstation built around **Meta Muse** team collaboration and standalone isolation, with full isolated multi-account support for **Hark** and **Hey Momo**, plus built-in Orchestrator dispatch, collaboration rooms, local Markdown memory, and a local MCP server for Claude Code & Codex.

---

## Overview & Philosophy

**MuseIsle** centers on **Meta Muse (`https://muse.ai`)** multi-account collaboration while extending the exact same fail-closed isolation sandbox to standalone multi-account browsing on **Hark (`https://app.hark.com/`)** and **Hey Momo (`https://hey-momo.com/app`)**. Instead of reverse-engineering private web protocols or maintaining brittle third-party UI clones, MuseIsle renders each platform's official web application directly inside native Electron `WebContentsView` instances with strict main-process isolation boundaries.

- **Unified Anti-Chain-Ban Foundation**: Muse, Hark, and Hey Momo share the same isolated session partitions, per-account proxy bridges, built-in core & TUN bypass, frozen CDP device fingerprints, and permission guards.
- **Muse-Focused Collaboration**: Orchestrator, Rooms, local Markdown memory, and MCP serve only Muse `team` accounts; Hark and Hey Momo always run as air-gapped `standalone` accounts.
- **Native Official UI & Zero Protocol Reverse-Engineering**: Official web experiences and login flows stay inside Electron `WebContentsView` without altering private APIs.
- **Warm Editorial Aesthetic**: The desktop shell's Sand/Charcoal palette, typography, and low-clutter workspace layout are inspired by [BotArk](https://github.com/botark/botark), adapted for multi-account isolation workflows.

### Interface Preview

<p align="center">
  <img src="./docs/assets/workspace-preview.png" alt="MuseIsle Desktop Workspace Preview" width="100%" />
</p>

---

## Key Features

### 1. Multi-Platform Support & Permission Boundaries (Muse / Hark / Hey Momo)

- **Supported Platforms**: **Muse** (`muse.ai`, supporting both `team` collaboration and `standalone` mode), **Hark** (`app.hark.com`), and **Hey Momo** (`hey-momo.com/app`).
- **Hark & Hey Momo Are Always Standalone**: Locked to `standalone` mode—no collaboration preload or adapter scripts are ever attached, and they never participate in Orchestrator, Rooms, Memory, or MCP.
- **Muse-Only CN-Leak Blocking**: The pre-launch Instagram/Meta CN-leak ("送中") gate applies strictly to Muse accounts (and Muse failover filtering). Hark and Hey Momo are exempt from CN-leak blocking while still enforcing strict Fail-Closed network blocking whenever a proxy is missing or dead.
- **Per-Account Microphone Prompt**: Web permissions remain default-deny. Only an audio-only (non-video) microphone request from a platform's own main frame prompts via a native dialog (default button: Deny) and remembers the choice per account; it can be revoked anytime in the account editor. Camera, screen capture, geolocation, notifications, and clipboard-read remain permanently denied.

### 2. Six-Layer Anti-Chain-Ban Isolation (Fail-Closed)

Every account runs in an isolated sandbox designed to prevent cross-account correlation:

1. **Dedicated Session Partitions**: Each account uses its own `persist:muse-<id>` Electron session (isolated cookies, localStorage, IndexedDB, cache, and service workers).
2. **Multi-Pool Proxies, Built-in Core & Loopback Auth Bridge**: Supports standard `http://`, `https://`, `socks5://`, and `socks5h://` plus built-in `mihomo` core protocols (VLESS, Hysteria2, AnyTLS, OpenVPN, etc.). Upstream credentials are encrypted at rest and bridged through per-account loopback HTTP proxies so credentials never leak into Chromium proxy strings or auth popups.
3. **Fail-Closed Blackhole Guard**: Accounts with `strictProxyOnly` enabled or bound to a proxy pool default to the blackhole proxy rule `http://127.0.0.1:9` before a verified proxy is connected—if a proxy fails, is missing, or is quarantined, the account is hard-blocked instead of silently falling back to your local IP.
4. **Pre-Launch Exit-IP & Collision Gate + Quarantine**: Before loading the target site, MuseIsle probes the proxy's real exit IP and applies collision and CN-leak checks (CN-leak blocking applies only to Muse). Compromised or flagged proxies can be placed into `quarantined` status to immediately freeze bound views and prevent reassignment.
5. **Protocol & Popup Leak Prevention**:
   - WebRTC IP handling locked to `disable_non_proxied_udp`
   - Chromium `--disable-quic` and `--host-resolver-rules="MAP * ~NOTFOUND , EXCLUDE localhost , EXCLUDE 127.0.0.1 , EXCLUDE ::1"` applied **before** `app.whenReady()` to stop HTTP/3 UDP and local DNS leaks (if you intentionally run an unbound account with `strictProxyOnly` disabled / direct mode, launch with `MUSEISLE_SKIP_HOST_RESOLVER_RULES=1`)
   - OAuth / platform popup windows stay confined inside the exact same `persist:muse-<id>` session; launching external links in the host browser requires explicit confirmation warning about real-IP exposure
6. **Frozen CDP Fingerprint Profile & Anti-Correlation Stagger**: Every account receives a deterministic, persistent device fingerprint profile applied via Chrome DevTools Protocol (CDP) environment scripts aligning timezone, locale, `Accept-Language`, User-Agent, and Client Hints (`Sec-CH-UA*`), paired with a staggered task scheduler (`3–12s` randomized delay by default) for Muse team dispatches.

### 3. Per-Account Identity Notes, Warm Pool & Split-View

- **Manual Role / Identity Notes (`roleNote`)**: Assign each account a clear note directly in the UI; Muse `team` notes are surfaced to the Orchestrator and MCP `list_muses`.
- **Warm Keep-Alive Pool & Pin**: Keep up to `N` (default `4`) recently used account views alive in memory, and **Pin** critical accounts so they are never evicted by LRU rotation.
- **Dual Split-View**: View and interact with two accounts side by side with synchronized viewport bounds and automatic overlay hiding when modals or non-web tabs open.

### 4. Air-Gapped `standalone` Private Mode

Any Muse account can be set to `visibility: "standalone"`, and Hark / Hey Momo accounts are always `standalone`. Enforcement happens at the **main-process boundary** (`VisibilityGuard`) via five hard rules:

1. **No Collaboration Scripts Attached**: `museTeamPreload.js` and `museSiteAdapter` are **never** attached or injected into `standalone` views (CDP device-fingerprint scripts still run for all accounts, and read-only avatar sync runs for Muse accounts).
2. **Invisible to Orchestrator**: Excluded from the Orchestrator roster, system prompts, and tool schemas.
3. **Excluded from Collaboration Rooms**: Cannot be added to rooms; switching a Muse account from `team` to `standalone` immediately destroys its view and strips it from all rooms.
4. **Zero Memory & Diary Collection**: Never read, written, or indexed in `MEMORY.md`, `muses/*.md`, or `diaries/*.md` (with optional one-click historical memory purge when switching to `standalone`).
5. **Anti-Enumeration MCP Isolation**: Excluded from `list_muses`, and direct `send_to_muse` calls targeting a `standalone` ID return the exact same uniform `Account not found` error as a nonexistent ID.

### 5. Built-in Pure-Dispatcher Orchestrator

- **Strictly OpenAI-Compatible `POST /chat/completions`**: Works with OpenAI, DeepSeek, OpenRouter, vLLM, or any standard `/chat/completions` gateway.
- **Pure Dispatcher & Aggregator**: Reads your visible `team` accounts' `roleNote`, live status, and Markdown memory brief, decomposes complex goals, dispatches subtasks to the right Muse accounts, and synthesizes results.
- **Advanced Request Customization**: Configure custom `User-Agent`, arbitrary custom HTTP headers, temperature, token limits, and tool-calling mode (`native_tools` or prompt fallback).
- **Independent Network Egress**: Orchestrator traffic uses its own egress setting (`system` | `direct` | `custom` proxy) and **never** reuses account proxies.

### 6. Multi-Account Group Chat Rooms

- **Orchestrator-Led Rooms**: Post a goal into a room and let the Orchestrator coordinate participating `team` accounts automatically.
- **Manual `@mention` Rooms**: Tag one or more `team` Muses directly with `@Name` for targeted multi-perspective answers.
- **Staggered Execution**: Concurrent dispatches to multiple accounts are automatically paced through the anti-correlation stagger scheduler.

### 7. Local Markdown Memory & Daily Diary

All memory is stored transparently as plain Markdown files under `<userData>/memory/`:

- `MEMORY.md` — Editable long-term workspace memory (preferences, ongoing projects, team conventions)
- `muses/<accountId>.md` — Per-account profile and rolling archive of recent tasks
- `diaries/YYYY-MM-DD.md` — Chronological daily timeline and optional automated daily summary

**Privacy-first tracking defaults**:
- **Track A (Dispatched Tasks)**: Tasks sent via Orchestrator, Rooms, or MCP are recorded automatically for `team` accounts.
- **Track B (Manual Chat Observer)**: Defaults to **`off`** (zero observation of your manual Muse chats). Users can optionally enable `title_only` or `summary` per preference in Settings for `team` accounts only (`standalone` accounts remain strictly untouched).

### 8. Local Dual-Mode MCP Server (Claude Code & Codex)

MuseIsle embeds a loopback-only (`127.0.0.1:39391`) Streamable HTTP MCP server so external coding agents like **Claude Code** and **Codex** can collaborate with your Muse team safely:

- **Dual-Mode Routing Policy** (configurable in Settings):
  - `both` *(default)*: Exposes both `delegate_task` (via Orchestrator) and `send_to_muse` (direct to a specific `team` Muse)
  - `orchestrator_only`: Exposes `delegate_task` only
  - `direct_only`: Exposes `send_to_muse` only
  - Always available (read/control): `list_muses`, `get_workspace_brief`, `get_task_result`, `cancel_task`
- **Defense-in-Depth Security**:
  - Loopback-only binding (`127.0.0.1`)
  - 256-bit Bearer Token encrypted at rest with constant-time verification and one-click rotation
  - Desktop Approval Gate (`prompt_every_write` default | `allow_authorized` | `read_only`) with interactive toast notifications
  - Rate limiting & cooldowns (`15s` cooldown, `30 tasks/hour` default)

#### Quick MCP Client Setup

Copy ready-to-use snippets directly from **Settings → MCP Server**, or configure manually:

**Claude Code (CLI or `.mcp.json`)**
```bash
claude mcp add --transport http museisle http://127.0.0.1:39391/mcp \
  --header "Authorization: Bearer <YOUR_MUSEISLE_MCP_TOKEN>"
```

```json
{
  "mcpServers": {
    "museisle": {
      "type": "http",
      "url": "http://127.0.0.1:39391/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_MUSEISLE_MCP_TOKEN>"
      }
    }
  }
}
```

**Codex (`~/.codex/config.toml`)**
```toml
[mcp_servers.museisle]
url = "http://127.0.0.1:39391/mcp"
bearer_token_env_var = "MUSEISLE_MCP_TOKEN"
```

---

## Quick Start

### Prerequisites

- **Node.js** `>= 22.19.0`
- **npm** (bundled with Node.js)

> **Windows PowerShell Note**: If your system execution policy blocks `npm.ps1` / `npx.ps1`, use `npm.cmd` and `npx.cmd` instead of `npm` and `npx`.

### Commands

```bash
# 1. Install dependencies
npm install          # Windows PowerShell: npm.cmd install

# 2. Launch development app (Electron + Vite HMR)
npm run dev          # Windows PowerShell: npm.cmd run dev

# 3. Typecheck (main/preload + renderer)
npm run typecheck    # Windows PowerShell: npm.cmd run typecheck

# 4. Run unit test suite (Vitest)
npm test             # Windows PowerShell: npm.cmd test

# 5. Production build (typecheck + electron-vite build)
npm run build        # Windows PowerShell: npm.cmd run build

# 6. Package Windows installer (NSIS + Portable)
npm run package:win  # Windows PowerShell: npm.cmd run package:win
```

---

## Architecture Overview

```text
museisle/
├── src/
│   ├── shared/                    # Shared TypeScript contracts, IPC channels, proxy pool logic
│   │   ├── types.ts               # Core domain types (accounts, proxies, rooms, memory, MCP)
│   │   ├── ipc.ts                 # Typed IPC channel map & window.museisle bridge contract
│   │   ├── teamBridgeChannels.ts  # Leaf channel constants for sandbox-safe preload bundling
│   │   ├── proxyUrl.ts            # Proxy URI parser, normalizer & endpoint identity
│   │   └── proxyPool.ts           # Strict 1:1 proxy allocation, locking & quarantine state
│   ├── preload/
│   │   ├── appPreload.ts          # Sandboxed desktop shell preload (exposes window.museisle)
│   │   └── museTeamPreload.ts     # Minimal bridge preload ONLY for team Muse views
│   ├── main/
│   │   ├── index.ts               # Main entrypoint (anti-leak switches, service bootstrap)
│   │   ├── ipc/                   # Typed ipcMain handler registration
│   │   ├── security/              # safeStorageGuard & VisibilityGuard (5-layer standalone airgap)
│   │   ├── store/                 # Atomic JSON store & encrypted SecretStore
│   │   ├── isolation/             # ViewManager, LocalProxyBridge, CDP fingerprint, OAuth guard, proxy probe
│   │   ├── muse/                  # MuseBridge, MuseSiteAdapter & StaggeredTaskScheduler
│   │   ├── orchestrator/          # OpenAI /chat/completions client & OrchestratorEngine
│   │   ├── rooms/                 # Multi-account RoomEngine (orchestrator + @mention)
│   │   ├── memory/                # Local Markdown MemoryStore & DiarySummarizer
│   │   └── mcp/                   # Loopback Streamable HTTP MCP server, ApprovalGate & stdio bridge
│   └── renderer/
│       └── src/                   # React 19 + Tailwind CSS v4 + Zustand 5 workstation UI
├── tests/                         # Vitest unit & integration suites
├── electron.vite.config.ts
├── electron-builder.yml
└── package.json
```

---

## Security & Disclaimer

- **Local-First Credentials**: Proxy credentials, Orchestrator API keys, and MCP Bearer tokens are encrypted at rest and never written in plaintext to config JSON files. Windows and Linux use OS-backed Electron `safeStorage`; macOS uses a local key file (`secrets.key.json`, AES-256-GCM) in the data folder, so there are no Keychain prompts. That key sits next to the account cookies, so never share the whole data folder.
- **No Cloud Telemetry**: MuseIsle operates strictly locally on your machine; network traffic goes only to each account's platform (`https://muse.ai`, `https://app.hark.com/`, `https://hey-momo.com/app`, via each account's dedicated proxy), your configured proxy health-check endpoint, and your configured Orchestrator API endpoint.
- **Compliance Notice**: MuseIsle is an independent desktop workspace utility and is not affiliated with or endorsed by Meta / Muse, Hark, or Hey Momo. Users are solely responsible for complying with each platform's Terms of Service and applicable local laws. Anti-correlation and isolation features are designed to protect account separation and privacy, and cannot guarantee immunity against platform enforcement policies.

---

## License

MIT

---

Friend link: [LINUX DO](https://linux.do/)
