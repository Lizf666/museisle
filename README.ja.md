<p align="center">
  <img src="./docs/assets/hero-banner.png" alt="MuseIsle — Muse・Hark・Hey Momo 対応アンチ連鎖 BAN マルチアカウントデスクトップワークステーション" width="100%" />
</p>

<h1 align="center">MuseIsle</h1>

<p align="center">
  <a href="./README.md">English</a> | <a href="./README.zh-CN.md">简体中文</a> | <strong>日本語</strong>
</p>

> 軽量・連鎖 BAN（アカウント紐付け）対策を備えたマルチアカウント Electron デスクトップワークステーション。**Meta Muse** のチーム連携＆独立分離を中核に、**Hark** および **Hey Momo** の独立マルチアカウント運用にも対応。純粋なディスパッチ型 Orchestrator、マルチアカウント・グループルーム、ローカル Markdown メモリ＆日記、`standalone` 独立モード、Claude Code / Codex 向けローカルデュアルモード MCP サーバーを内蔵しています。

---

## 概要と設計思想

**MuseIsle** は **Meta Muse (`https://muse.ai`)** のマルチアカウント連携を中心に据えつつ、同じ Fail-Closed（障害時遮断）隔離サンドボックスを **Hark (`https://app.hark.com/`)** と **Hey Momo (`https://hey-momo.com/app`)** の独立マルチアカウント運用にも提供します。非公開プロトコルのリバースエンジニアリングやサードパーティ製クローン UI を作るのではなく、Electron ネイティブの `WebContentsView` 上で各プラットフォームの公式 Web アプリをそのまま描画します。

- **マルチプラットフォーム共通の隔離基盤**：Muse・Hark・Hey Momo の全アカウントで、専用セッションパーティション、プロキシブリッジ、内蔵コア＆TUN バイパス、CDP フィンガープリント、権限ガードを共通利用。
- **Muse 特化の連携機能**：Orchestrator・グループルーム・ローカルメモリ・MCP は Muse の `team` アカウントのみが対象。Hark と Hey Momo は常に独立空間（`standalone`）として動作します。
- **ネイティブ公式 UI ＆プロトコル逆解析ゼロ**：Electron `WebContentsView` 上で公式 UI・認証フローをそのまま維持し、非公開 API を改変しません。
- **洗練されたデスクトップデザイン**：Sand / Charcoal 基調の落ち着いた配色と低ノイズなワークスペース設計は [BotArk](https://github.com/botark/botark) から着想を得ており（謝辞を記します）、マルチアカウント隔離運用向けに最適化しています。

### 画面プレビュー

<p align="center">
  <img src="./docs/assets/workspace-preview.png" alt="MuseIsle デスクトップワークスペースのプレビュー" width="100%" />
</p>

---

## 主な機能

### 1. マルチプラットフォーム対応と権限境界（Muse / Hark / Hey Momo）

- **対応プラットフォーム**：**Muse**（`muse.ai`、`team` 連携・`standalone` 独立の両対応）、**Hark**（`app.hark.com`）、**Hey Momo**（`hey-momo.com/app`）。
- **Hark と Hey Momo は常に独立空間**：`standalone` 固定で動作し、連携用プリロードやページアダプタスクリプトはアタッチされず、Orchestrator・グループルーム・メモリ・MCP には一切参加しません。
- **送中（CN 判定）ブロックは Muse のみ有効**：Instagram（Meta）ベースの送中ノード遮断スイッチは Muse アカウントのみに適用されます。Hark と Hey Momo は送中ブロックの対象外ですが、プロキシ障害・未割当時の Fail-Closed 通信遮断は全プラットフォームで同様に強制されます。
- **アカウント別マイク権限プロンプト**：Web 権限は原則すべて拒否。プラットフォーム自身のメインフレームから音声のみ（映像なし）のマイク要求があった場合のみ OS ネイティブの確認ダイアログ（デフォルトは拒否）を表示してアカウント単位で記憶し、アカウント編集画面からいつでも取り消せます。カメラ・画面共有・位置情報・通知・クリップボード読み取りは引き続き常に拒否されます。

### 2. 6 層アンチ連鎖 BAN 隔離（Fail-Closed）

各アカウントは独立したサンドボックス内で動作し、アカウント間の相関リスクを徹底的に抑えます。

1. **専用セッションパーティション**：アカウントごとに独立した `persist:muse-<id>` セッション（Cookie・localStorage・IndexedDB・キャッシュ・Service Worker を完全分離）。
2. **マルチプロキシプール・内蔵コア＆ループバック認証ブリッジ**：標準の `http://` / `https://` / `socks5://` / `socks5h://` に加え、内蔵 `mihomo` コアによる各種プロトコル（VLESS / Hysteria2 / AnyTLS / OpenVPN 等）に対応。認証情報は暗号化して保存され、アカウント専用のローカルループバックブリッジ経由で中継されるため、Chromium の設定文字列や認証ダイアログに露出しません。
3. **Fail-Closed ブラックホール保護**：`strictProxyOnly` 有効またはプロキシプール紐付け済みアカウントは、検証済みプロキシが接続されるまでブラックホールルール `http://127.0.0.1:9` に固定されます。プロキシ障害・未設定・隔離時にもローカル回線へサイレントフォールバックしません。
4. **起動前出口 IP 検証・重複ブロック＆隔離（Quarantine）**：対象サイトを読み込む前にプロキシの実出口 IP を検証し、重複や送中状態（送中遮断は Muse のみ）を検査します。異常なプロキシは `quarantined` 状態にして該当ビューを即座に凍結し、再割当を禁止できます。
5. **プロトコル／ポップアップ漏洩対策**：
   - WebRTC を `disable_non_proxied_udp` に固定
   - `app.whenReady()` の**実行前**に `--disable-quic` および `--host-resolver-rules="MAP * ~NOTFOUND , EXCLUDE localhost , EXCLUDE 127.0.0.1 , EXCLUDE ::1"` を適用し、HTTP/3 UDP バイパスとローカル DNS リークを遮断（プール未紐付けかつ `strictProxyOnly` 無効の直結モードを意図的に使う場合は環境変数 `MUSEISLE_SKIP_HOST_RESOLVER_RULES=1` を指定してください）
   - OAuth 認証やプラットフォームポップアップを同一の `persist:muse-<id>` セッション内に封じ込め、外部ブラウザ起動時は実 IP 露出警告の確認ダイアログを表示
6. **固定 CDP フィンガープリントプロファイル＆時間差（Stagger）スケジューラ**：全アカウントに決定的かつ永続的なデバイスフィンガープリントを生成し、Chrome DevTools Protocol（CDP）経由の環境スクリプトでタイムゾーン・ロケール・`Accept-Language`・User-Agent・Client Hints（`Sec-CH-UA*`）を整合適用。Muse チームへの同時タスク送信は時間差スケジューラ（デフォルト `3〜12 秒` のランダム遅延）を通してバースト相関を回避します。

### 3. アカウント別ロールメモ・ウォームキープアライブ・2 画面分割

- **手動ロール／役割メモ（`roleNote`）**：UI 上で各アカウントにメモを設定可能。Muse `team` アカウントのメモは Orchestrator や MCP `list_muses` に連携されます。
- **ウォームプール＆ピン留め（Pin）**：最近使用した最大 `4` 個（設定変更可）のビューをメモリ上に常駐させ、重要アカウントは **Pin** することで LRU 退避を防止できます。
- **デュアルスプリットビュー**：2 つのアカウントを並べて同時操作可能。モーダルや設定画面、非 Web タブを開く際はネイティブ `WebContentsView` を自動で非表示にし、React UI の重なりを防ぎます。

### 4. 完全エアギャップ型 `standalone` 独立モード

任意の Muse アカウントを `visibility: "standalone"` に切り替えられ、Hark と Hey Momo は常に `standalone` 固定です。メインプロセス側の **`VisibilityGuard`** が以下 5 つの厳格なルールを強制します。

1. **連携スクリプト未アタッチ**：`museTeamPreload.js` および `museSiteAdapter` 連携アダプタは `standalone` ビューへ一切アタッチ・注入されません（全アカウント向けの CDP デバイスフィンガープリント適用および Muse 向けの読み取り専用アバター同期とは分離されています）。
2. **Orchestrator から完全不可視**：アカウント一覧、システムプロンプト、ツール定義から完全に除外されます。
3. **グループルーム参加禁止**：ルームへ追加不可。Muse アカウントを `team` から `standalone` へ切り替えると、即座にビューを破棄し全ルームから除外します。
4. **メモリ＆日記収集ゼロ**：`MEMORY.md`、`muses/*.md`、`diaries/*.md` への読み書き・検索対象外（`standalone` 切替時に過去履歴を一括削除するオプション付き）。
5. **列挙防止 MCP 隔離**：`list_muses` に一切表示されず、`send_to_muse` で `standalone` の ID を直接指定しても、存在しない ID と完全に同一の `Account not found` エラーを返します。

### 5. 内蔵ディスパッチ専用 Orchestrator

- **厳格な OpenAI 互換 `POST /chat/completions` 専用**：OpenAI、DeepSeek、OpenRouter、vLLM などの標準 `/chat/completions` エンドポイントに対応。
- **純粋なタスク配分＆集約**：可視 `team` アカウントの `roleNote`・稼働状態・Markdown メモリ要約をもとに、目標を分解して最適な Muse へ配分し、回答を統合します。
- **高度なリクエストカスタマイズ**：カスタム `User-Agent`、任意のカスタム HTTP ヘッダー、Temperature、トークン上限、ツール呼び出し方式（`native_tools` / プロンプトフォールバック）を詳細設定可能。
- **独立したネットワーク経路**：Orchestrator の通信経路（`system` | `direct` | `custom` プロキシ）は独立管理され、アカウント用プロキシを**絶対に再利用しません**。

### 6. マルチアカウント・グループチャットルーム（Rooms）

- **Orchestrator 主導ルーム**：目標を投稿すると、Orchestrator が参加中の `team` Muse 同士の分担・集約を自動で進めます。
- **手動 `@mention` ルーム**：`@アカウント名` で特定の `team` Muse を直接指名し、複数視点の回答を比較できます。
- **時間差実行**：複数アカウントへの一斉ディスパッチは自動的にアンチ相関スタッガースケジューラを経由します。

### 7. ローカル Markdown メモリ＆日次ダイアリー

すべての記憶は人間が直接読解・編集できるプレーンな Markdown として `<userData>/memory/` 配下に保存されます。

- `MEMORY.md` — 長期ワークスペースメモリ（好み、進行中プロジェクト、チーム方針）
- `muses/<accountId>.md` — 各 `team` Muse のプロフィールと直近タスク履歴
- `diaries/YYYY-MM-DD.md` — 日別の実行タイムラインおよび任意の自動日次サマリー

**プライバシー優先の初期設定**：
- **Track A（ディスパッチタスク記録）**：Orchestrator・Rooms・MCP 経由で `team` アカウントに送信されたタスクを自動記録。
- **Track B（手動チャット監視）**：初期設定は **`off`**（ネイティブ Muse 画面での手動チャットは一切収集しません）。必要な場合のみ設定から `team` アカウント向けに `title_only` または `summary` を有効化できます（`standalone` アカウントは常に完全対象外）。

### 8. ローカルデュアルモード MCP サーバー（Claude Code & Codex 連携）

ローカルループバック専用（`127.0.0.1:39391`）の Streamable HTTP MCP サーバーを内蔵し、**Claude Code** や **Codex** などの外部コーディングエージェントから安全に Muse チームと連携できます。

- **デュアルモードルーティング方針**（設定から切替可能）：
  - `both` *（デフォルト）*：`delegate_task`（Orchestrator 経由）と `send_to_muse`（特定の `team` Muse へ直接送信）の両方を公開
  - `orchestrator_only`：`delegate_task` のみ公開
  - `direct_only`：`send_to_muse` のみ公開
  - 常時利用可能（参照・制御系）：`list_muses`、`get_workspace_brief`、`get_task_result`、`cancel_task`
- **多層セキュリティ**：
  - ループバック（`127.0.0.1`）限定バインド
  - 暗号化保存される 256-bit Bearer Token（定数時間検証＆ワンクリック再発行）
  - デスクトップ承認ゲート（初期設定 `prompt_every_write` / `allow_authorized` / `read_only`）と即時承認トースト UI
  - クールダウン＆レート制限（デフォルト `15 秒` クールダウン、`30 タスク/時間` 上限）

#### MCP クライアント設定例

アプリ内の **設定 → MCP サーバー** からトークン入りスニペットをワンクリックでコピーできます。

**Claude Code（CLI または `.mcp.json`）**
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

**Codex（`~/.codex/config.toml`）**
```toml
[mcp_servers.museisle]
url = "http://127.0.0.1:39391/mcp"
bearer_token_env_var = "MUSEISLE_MCP_TOKEN"
```

---

## クイックスタート

### 前提環境

- **Node.js** `>= 22.19.0`
- **npm**（Node.js 同梱）

> **Windows PowerShell 注意事項**：実行ポリシーにより `npm.ps1` / `npx.ps1` がブロックされる場合は、`npm` / `npx` の代わりに `npm.cmd` / `npx.cmd` を使用してください。

### コマンド一覧

```bash
# 1. 依存パッケージのインストール
npm install          # Windows PowerShell: npm.cmd install

# 2. 開発モード起動（Electron + Vite HMR）
npm run dev          # Windows PowerShell: npm.cmd run dev

# 3. 型チェック（main/preload + renderer）
npm run typecheck    # Windows PowerShell: npm.cmd run typecheck

# 4. ユニットテスト実行（Vitest）
npm test             # Windows PowerShell: npm.cmd test

# 5. 本番ビルド（型チェック + electron-vite build）
npm run build        # Windows PowerShell: npm.cmd run build

# 6. Windows パッケージ作成（NSIS インストーラ + Portable 版）
npm run package:win  # Windows PowerShell: npm.cmd run package:win
```

---

## アーキテクチャとディレクトリ構成

```text
museisle/
├── src/
│   ├── shared/                    # 共有 TypeScript 型定義、IPC チャンネル、1:1 プロキシプール
│   │   ├── types.ts               # ドメインモデル（アカウント・プロキシ・ルーム・メモリ・MCP）
│   │   ├── ipc.ts                 # 型付き IPC チャンネル＆window.museisle ブリッジ契約
│   │   ├── teamBridgeChannels.ts  # sandbox プリロード独立バンドル用のリーフ定数
│   │   ├── proxyUrl.ts            # プロキシ URL 解析・正規化・エンドポイント識別子
│   │   └── proxyPool.ts           # 厳格 1:1 プロキシ割当・ロック・隔離ステート管理
│   ├── preload/
│   │   ├── appPreload.ts          # デスクトップシェル用サンドボックスプリロード
│   │   └── museTeamPreload.ts     # team Muse ビュー専用の最小ブリッジプリロード
│   ├── main/
│   │   ├── index.ts               # メインエントリーポイント（漏洩対策スイッチ＆起動シーケンス）
│   │   ├── ipc/                   # 全 ipcMain ハンドラ登録
│   │   ├── security/              # safeStorageGuard＆VisibilityGuard（5 層 standalone エアギャップ）
│   │   ├── store/                 # アトミック JSON ストア＆暗号化 SecretStore
│   │   ├── isolation/             # ViewManager・ローカルプロキシブリッジ・CDP 指紋・OAuth 保護・出口検証
│   │   ├── muse/                  # MuseBridge・MuseSiteAdapter・時間差スケジューラ
│   │   ├── orchestrator/          # OpenAI /chat/completions クライアント＆OrchestratorEngine
│   │   ├── rooms/                 # マルチアカウント RoomEngine（Orchestrator 主導＆@mention）
│   │   ├── memory/                # ローカル Markdown MemoryStore＆DiarySummarizer
│   │   └── mcp/                   # ローカル Streamable HTTP MCP サーバー・承認ゲート・stdio ブリッジ
│   └── renderer/
│       └── src/                   # React 19 + Tailwind CSS v4 + Zustand 5 ワークステーション UI
├── tests/                         # Vitest ユニット＆結合テストスイート
├── electron.vite.config.ts
├── electron-builder.yml
└── package.json
```

---

## セキュリティと免責事項

- **認証情報のローカル暗号化**：プロキシ認証情報、Orchestrator API キー、MCP Bearer Token はすべて暗号化保存され、設定 JSON に平文で書き出されることはありません。Windows と Linux は OS 管理の Electron `safeStorage`、macOS はデータフォルダー内のローカル鍵ファイル `secrets.key.json`（AES-256-GCM）を使うため、キーチェーンの確認は表示されません。この鍵はアカウントの Cookie と同じ場所にあるため、データフォルダー全体を他人に渡さないでください。
- **クラウドテレメトリなし**：MuseIsle は完全にローカルで動作します。外部通信は各アカウントの対象プラットフォーム（`https://muse.ai`、`https://app.hark.com/`、`https://hey-momo.com/app`、各アカウント専用プロキシ経由）、設定されたプロキシ検証先、およびユーザーが設定した Orchestrator API エンドポイントに限定されます。
- **免責事項**：MuseIsle は独立したデスクトップワークスペースツールであり、Meta / Muse、Hark、Hey Momo の公式製品・提携プロジェクトではありません。各プラットフォームの利用規約および適用法令の遵守は利用者ご自身の責任となります。本ツールの隔離・相関低減機能はアカウント分離とプライバシー保護を目的としており、プラットフォーム側の措置に対する完全な免除を保証するものではありません。

---

## ライセンス

MIT
