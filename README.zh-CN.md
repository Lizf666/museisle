<p align="center">
  <img src="./docs/assets/hero-banner.png" alt="MuseIsle — 防连坐多账号桌面工作站（支持 Muse、Hark 与 Hey Momo）" width="100%" />
</p>

<h1 align="center">MuseIsle</h1>

<p align="center">
  <a href="./README.md">English</a> | <strong>简体中文</strong> | <a href="./README.ja.md">日本語</a>
</p>

> 轻量级、防连坐多账号 Electron 桌面工作站：完整支持 **Meta Muse** 协作团队与独立隔离，同时支持 **Hark** 与 **Hey Momo** 独立多开；内置纯调度型编排器（Orchestrator）、多账号群聊室、本地 Markdown 记忆与日记、硬隔离 `standalone` 独立空间，以及面向 Claude Code 与 Codex 的本地双模 MCP 服务器。

---

## 项目概述与设计理念

**MuseIsle** 以 **Meta Muse (`https://muse.ai`)** 的多账号协同工作流为核心，同时将同一套防连坐隔离沙箱扩展至 **Hark (`https://app.hark.com/`)** 与 **Hey Momo (`https://hey-momo.com/app`)** 的多账号独立运行场景。与逆向私有协议或魔改第三方壳子的方案不同，MuseIsle 直接在 Electron 原生 `WebContentsView` 中渲染各平台官方网页，并在主进程层为每个账号构建严格、Fail-Closed（故障即阻断）的隔离边界。

- **多平台统一防连坐底座**：Muse、Hark 与 Hey Momo 复用同一套独立 Session 分区、代理桥接、内置核心与 TUN 绕过、CDP 设备指纹与权限围栏。
- **Muse 专属协同能力**：Orchestrator、群聊室、本地记忆与 MCP 仅服务于开启 `team` 模式的 Muse 账号；Hark 与 Hey Momo 始终运行在独立空间，不混入协作边界。
- **原生官方界面与零协议逆向**：通过 Electron `WebContentsView` 完整呈现官方体验与登录流程，不逆向篡改私有接口协议。
- **温润桌面美学**：界面采用低视觉干扰的 Sand / Charcoal 暖灰沙色调与编辑级排版，视觉灵感源自 [BotArk](https://github.com/botark/botark)（特此致谢），并围绕多账号隔离工作流进行了深度定制。

### 界面预览

<p align="center">
  <img src="./docs/assets/workspace-preview.png" alt="MuseIsle 桌面工作区实机预览" width="100%" />
</p>

---

## 核心特性

### 1. 多平台支持与权限边界（Muse / Hark / Hey Momo）

- **支持平台**：**Muse**（`muse.ai`，支持 `team` 协作与 `standalone` 独立空间）、**Hark**（`app.hark.com`）与 **Hey Momo**（`hey-momo.com/app`）。
- **Hark 与 Hey Momo 始终为独立空间**：固定运行在 `standalone` 模式，不挂载协作预加载与页面适配器脚本，不参与 Orchestrator、协作群聊、本地记忆与 MCP。
- **送中拦截仅对 Muse 生效**：「启动账号前拦截已送中节点」开关基于 Instagram（Meta）地区判定，只拦截 Muse 账号并在 Muse 自动切换时跳过送中节点；Hark 与 Hey Momo 不受送中拦截影响，但节点失效或缺失时仍严格执行 Fail-Closed 断网保护。
- **按账号询问麦克风权限**：账号网页权限默认全部拒绝；仅当平台自身主页面发起纯音频（不含视频）的麦克风请求时弹出系统原生确认框（默认按钮为拒绝），并按账号记住选择，可在账号编辑弹窗中随时收回。摄像头、屏幕共享、定位、通知与剪贴板读取始终保持拒绝。

### 2. 六层防连坐隔离体系（Fail-Closed）

每个账号运行在彼此独立的隔离环境中，最大限度避免跨账号关联风险：

1. **独立 Session 分区**：每个账号拥有专属的 `persist:muse-<id>` 会话目录，Cookie、localStorage、IndexedDB、缓存与 Service Worker 完全物理隔离。
2. **多代理池、内置代理核心与本地回环桥**：支持标准 `http://`、`https://`、`socks5://`、`socks5h://` 及内置 `mihomo` 核心协议（VLESS / Hysteria2 / AnyTLS / OpenVPN 等），鉴权凭据加密保存在本机，并通过账号专属本地回环代理桥转发，避免上游代理账密暴露在 Chromium 参数或弹窗中。
3. **Fail-Closed 黑洞兜底**：开启 `strictProxyOnly` 或绑定代理池的账号在未连接有效代理前默认指向黑洞规则 `http://127.0.0.1:9`；一旦代理失效、缺失或被隔离，直接阻断出网，绝不静默回退至本机直连 IP。
4. **启动前出口 IP 校验、冲突拦截与隔离冻结**：加载目标网站前自动探测代理真实出口 IP，按策略检查冲突与送中状态（送中拦截仅针对 Muse）；出现异常的代理可一键标记为 `quarantined`（隔离态），立即冻结对应视图并禁止再分配。
5. **协议与弹窗防泄漏**：
   - WebRTC 强制锁定为 `disable_non_proxied_udp`
   - 在 `app.whenReady()` **之前**注入 `--disable-quic` 与 `--host-resolver-rules="MAP * ~NOTFOUND , EXCLUDE localhost , EXCLUDE 127.0.0.1 , EXCLUDE ::1"`，彻底阻断 HTTP/3 UDP 旁路与本地 DNS 泄漏（若刻意关闭账号的 `strictProxyOnly` 且未绑定代理池以使用本机直连模式，请在启动时设置环境变量 `MUSEISLE_SKIP_HOST_RESOLVER_RULES=1`）
   - OAuth 登录与平台弹窗严格约束在同一 `persist:muse-<id>` 会话内；打开外部系统浏览器前会弹窗提示真实 IP 风险
6. **冻结态 CDP 指纹档案 + 错峰防关联调度**：为所有账号生成持久化、确定性的设备指纹配置，通过 Chrome DevTools Protocol（CDP）注入设备环境脚本并对齐时区、语言环境、`Accept-Language`、User-Agent 与 Client Hints（`Sec-CH-UA*`）；Muse 多账号并发派发自动经过错峰调度器（默认 `3–12 秒` 随机抖动），避免同步请求特征。

### 3. 账号身份备注、热保活池与双栏分屏

- **手动身份/分工备注（`roleNote`）**：在界面中为每个账号自定义备注；Muse `team` 账号的备注会直接暴露给 Orchestrator 与 MCP `list_muses`。
- **热保活池（Warm Pool）与置顶（Pin）**：默认保留最近活跃的 `4` 个视图在内存中秒切响应，并支持将核心账号 **Pin 置顶** 以免被 LRU 回收。
- **双栏分屏（Dual Split-View）**：支持同屏并排操作两个账号；打开弹窗、设置或非网页标签页时自动隐藏原生 `WebContentsView`，避免遮挡 React 界面。

### 4. 硬隔离 `standalone` 独立空间模式

任意 Muse 账号均可切换为 `visibility: "standalone"`，Hark 与 Hey Momo 账号则默认锁定为 `standalone`，由主进程 **`VisibilityGuard`** 执行五条硬规则，彻底实现协作空气隔离：

1. **不挂载协作脚本**：绝不向 `standalone` 视图挂载 `museTeamPreload.js` 或注入 `museSiteAdapter` 协作适配器（所有账号仍通过 CDP 应用设备环境指纹，Muse 账号的头像读取为独立只读同步）。
2. **对 Orchestrator 彻底隐身**：不会出现在编排器账号花名册、系统提示词或工具列表中。
3. **禁止参与群聊室**：无法加入群聊；将 Muse 账号从 `team` 切换为 `standalone` 时，自动销毁其视图并将其从所有群聊室移出。
4. **零记忆与日记采集**：绝不读写或索引至 `MEMORY.md`、`muses/*.md` 或 `diaries/*.md`（切换为 `standalone` 时可选一键擦除其历史记录）。
5. **防枚举 MCP 隔离**：`list_muses` 中完全不可见；通过 `send_to_muse` 直接调用 `standalone` 账号 ID 时，返回与不存在 ID 完全一致的 `Account not found` 错误，不泄露账号存在性。

### 5. 内置纯调度型编排器（Orchestrator）

- **严格 OpenAI 兼容 `POST /chat/completions`**：兼容 OpenAI、DeepSeek、OpenRouter、vLLM 等任意标准 `/chat/completions` 接口。
- **纯粹调度与汇总**：结合可见 `team` 账号的身份备注、实时状态与 Markdown 记忆简报，自动拆解复杂目标、分派给最合适的 Muse 并整合答复。
- **高级网络与请求头定制**：支持自定义 `User-Agent`、任意自定义 HTTP Headers、温度、Token 上限与工具调用模式（`native_tools` / 提示词回退）。
- **独立网络出口**：Orchestrator 支持独立配置出口模式（`system` 系统代理 | `direct` 直连 | `custom` 自定义代理），**绝不复用**任何账号代理。

### 6. 多账号协同群聊室（Rooms）

- **编排器主导模式**：在群聊室发布目标，由 Orchestrator 自动协调多个参与的 `team` 账号分工讨论与收敛总结。
- **手动 `@mention` 点名模式**：直接通过 `@账号名` 向指定的一个或多个 `team` Muse 提问对比观点。
- **自动错峰派发**：群内多账号同时触发时统一经由防关联错峰调度器执行。

### 7. 本地 Markdown 记忆与每日日记

所有记忆均以透明、可读、可手动编辑的纯 Markdown 文件保存在 `<userData>/memory/` 目录下：

- `MEMORY.md` — 长期工作区记忆（个人偏好、长期项目背景、团队约定）
- `muses/<accountId>.md` — 单个 `team` Muse 账号的档案与近期任务滚动记录
- `diaries/YYYY-MM-DD.md` — 按日归档的任务时间线与可选每日摘要

**默认隐私优先策略**：
- **轨道 A（派发任务记录）**：默认自动记录通过 Orchestrator、群聊室与 MCP 派发给 `team` 账号的任务。
- **轨道 B（手动聊天观察器）**：默认 **`off`（关闭）**，绝不窥探或采集你在原生 Muse 页面中的手动聊天；用户可在设置中按需为 `team` 账号开启 `title_only`（仅标题）或 `summary`（摘要），`standalone` 账号始终严格零采集。

### 8. 本地双模 MCP 服务器（面向 Claude Code 与 Codex）

MuseIsle 内置仅监听回环地址（`127.0.0.1:39391`）的 Streamable HTTP MCP 服务器，让 **Claude Code**、**Codex** 等外部编码 Agent 安全协作调用你的 Muse 团队：

- **双模路由策略**（可在设置中实时切换）：
  - `both` *（默认）*：同时暴露 `delegate_task`（交由编排器统筹）与 `send_to_muse`（直连指定 `team` Muse）
  - `orchestrator_only`：仅暴露 `delegate_task`
  - `direct_only`：仅暴露 `send_to_muse`
  - 常驻读取与控制工具：`list_muses`、`get_workspace_brief`、`get_task_result`、`cancel_task`
- **纵深安全防护**：
  - 仅绑定本地回环 `127.0.0.1`，不对外网暴露
  - 256-bit Bearer Token 加密存储，常量时间比对，支持一键轮换
  - 桌面端实时审批闸门（默认 `prompt_every_write` 每次写操作弹窗确认，可选 `allow_authorized` 或 `read_only`）
  - 内置调用冷却与频率限制（默认 `15 秒` 冷却、每小时上限 `30` 次任务）

#### 快速接入配置示例

可直接在应用内 **设置 → MCP 服务器** 一键复制含 Token 的完整配置，或参考以下格式：

**Claude Code（CLI 或 `.mcp.json`）**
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

## 快速开始

### 环境要求

- **Node.js** `>= 22.19.0`
- **npm**（随 Node.js 附带）

> **Windows PowerShell 提示**：如果系统执行策略限制运行 `npm.ps1` / `npx.ps1`，请将下方命令中的 `npm` / `npx` 替换为 `npm.cmd` / `npx.cmd`。

### 常用命令

```powershell
# 1. 安装依赖
npm.cmd install

# 2. 启动开发环境（Electron + Vite 热更新）
npm.cmd run dev

# 3. 全量 TypeScript 类型检查（主进程/预加载 + 渲染进程）
npm.cmd run typecheck

# 4. 运行单元测试套件（Vitest）
npm.cmd test

# 5. 生产构建（类型检查 + electron-vite build）
npm.cmd run build

# 6. 打包 Windows 安装包（NSIS 安装程序 + Portable 绿色版）
npm.cmd run package:win
```

---

## 架构概览与目录结构

```text
museisle/
├── src/
│   ├── shared/                    # 跨进程共享类型契约、IPC 通道定义、1:1 代理池算法
│   │   ├── types.ts               # 核心领域模型（账号、代理、群聊、记忆、MCP 等）
│   │   ├── ipc.ts                 # 强类型 IPC 通道映射与 window.museisle 桥接契约
│   │   ├── teamBridgeChannels.ts  # 面向 sandbox 预加载脚本的独立叶子通道常量
│   │   ├── proxyUrl.ts            # 代理地址解析、规范化与节点唯一标识
│   │   └── proxyPool.ts           # 严格 1:1 代理分配、互斥锁与隔离态流转
│   ├── preload/
│   │   ├── appPreload.ts          # 桌面壳沙箱预加载脚本（暴露 window.museisle）
│   │   └── museTeamPreload.ts     # 仅注入给 team Muse 视图的极简桥接脚本
│   ├── main/
│   │   ├── index.ts               # 主进程入口（防泄漏 Chromium 参数、服务装配与生命周期）
│   │   ├── ipc/                   # 完整 ipcMain 处理器注册
│   │   ├── security/              # safeStorageGuard 与 VisibilityGuard（5 层独立账号隔离）
│   │   ├── store/                 # 原子落盘 JSON 存储与加密 SecretStore
│   │   ├── isolation/             # 视图管理、本地回环代理桥、CDP 指纹、OAuth 围栏与代理探测
│   │   ├── muse/                  # MuseBridge、页面适配器与错峰防关联任务调度器
│   │   ├── orchestrator/          # OpenAI /chat/completions 客户端与 OrchestratorEngine
│   │   ├── rooms/                 # 多账号群聊引擎（编排器主导 + @mention 点名）
│   │   ├── memory/                # 本地 Markdown 记忆库与每日摘要器
│   │   └── mcp/                   # 本地回环 Streamable HTTP MCP 服务器、审批闸门与 stdio 桥
│   └── renderer/
│       └── src/                   # React 19 + Tailwind CSS v4 + Zustand 5 桌面工作站界面
├── tests/                         # Vitest 单元与集成测试套件
├── electron.vite.config.ts
├── electron-builder.yml
└── package.json
```

---

## 安全与免责声明

- **凭据本地加密**：代理账密、Orchestrator API Key 与 MCP Bearer Token 均加密存储，绝不以明文落盘至普通配置 JSON。Windows 与 Linux 使用操作系统级 Electron `safeStorage`；macOS 使用数据目录内的本机密钥文件 `secrets.key.json`（AES-256-GCM），不会弹出钥匙串授权。该密钥与账号 Cookie 位于同一目录，请勿把整个数据目录分享给他人。
- **零云端遥测**：MuseIsle 完全在本地运行，网络请求仅发往各账号对应平台（`https://muse.ai`、`https://app.hark.com/`、`https://hey-momo.com/app`，经由对应账号的独立代理）、你配置的代理出口探测地址以及你自行配置的 Orchestrator API 端点。
- **合规声明**：MuseIsle 为独立开源桌面工作站工具，与 Meta / Muse、Hark 或 Hey Momo 官方均无隶属或背书关系。请使用者自行遵守各目标平台的服务条款及所在地区法律法规。项目提供的隔离与防关联机制旨在增强账号边界保护与隐私隔离，不构成对平台风控策略的绝对免疫保证。

---

## 许可证

MIT

---

友情链接：[LINUX DO](https://linux.do/)
