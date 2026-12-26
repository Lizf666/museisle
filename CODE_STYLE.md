# MuseIsle 代码规范（项目法律）

> 适用范围：MuseIsle 全部代码，包括主进程（后端）、预加载脚本与界面（前端）。
>
> **本文件是强制约束，不是建议。** 违反红线的代码不允许合并；存量问题按 §1.6 处理。
>
> 与其他文档的关系：《README.zh-CN.md》定义**做什么**，本文档定义**怎么写**。本项目暂无独立的路线文档，技术选型以附录 D 为准，进度以 GitHub Releases 与提交历史为准。
>
> 状态：v0.2（变更记录见附录 C）
>
> **标签说明**：`[通用]` 全部代码适用；`[后端]` 指 Electron 主进程 `src/main`、`src/preload`；`[前端]` 指 `src/renderer`。

---

## 1. 总原则 [通用]

> **目的**：确立判断标准。遇到没写到的情况，按这里的标准判断。

### 1.1 可发现性优先（目录即文档）

理想状态：**光看目录树，就知道这个项目有哪些功能、分别在哪个文件。**

1. **看目录**能知道项目有哪些功能（模块名即功能名）；
2. **看文件名**能猜出它管什么；
3. **看文件顶部**能知道它涉及哪些功能、依赖谁。

### 1.2 可接手性优先

代码的生命周期远长于写它的人。两个标准：

1. **上手快**：按固定路径读 6 个地方，就能知道项目是什么、做到哪了、某功能在哪；
2. **定位准**：出问题时，能从日志、错误信息、提交历史定位到具体环节，而不是靠猜。

#### 接手路径（按顺序读）

| 顺序 | 读什么 | 能知道什么 |
| --- | --- | --- |
| 1 | `README.zh-CN.md` | 项目是什么、怎么跑起来、架构概览 |
| 2 | GitHub Releases 与 `git log` | 现在做到哪个版本、最近改了什么 |
| 3 | 本文档 | 代码怎么写、有哪些红线 |
| 4 | 各模块 `README.md`（§5.3，待补） | 每个模块有什么能力、对外接口是什么 |
| 5 | 文件头注释 | 每个文件管什么、依赖谁 |
| 6 | 代码 | 具体实现 |

#### 定位要求

| 要求 | 说明 |
| --- | --- |
| **日志** | 关键失败点打日志，带账号 ID 或节点 ID，能还原现场（§6.4） |
| **错误信息** | `code` 可搜索、`message` 说明发生了什么和下一步怎么做、`detail` 放原始错误 |
| **异常不吞** | 吞掉的异常 = 丢失的线索（§1.4 第 9 条） |
| **注释写为什么** | 非直觉的实现，三个月后自己也想不起来（§4.2） |
| **提交粒度** | 一个 commit 一件事（§19） |

#### 自检标准

- 没看过这段代码的人，只看文件头和注释，能否知道它在干什么？
- 出错时，日志和错误信息能否定位到具体环节？

### 1.3 为可维护性而拆，不为行数而拆

> **行数不是目的，可维护性才是。** 真正防屎山靠的是**职责分离、复杂度控制、分层**，行数只是辅助信号。

- 超过文件红线（§1.5）时，**优先判断能不能拆**；
- 拆了反而更难维护，**允许不拆**，但要写豁免说明并登记（§1.6）；
- **绝对不允许新增超过绝对禁止线（§1.5）的文件**。

### 1.4 禁止屎山

以下 12 条出现任何一条即视为不合格，必须整改后才能提交：

| # | 特征 | 判定 |
| --- | --- | --- |
| 1 | 巨型文件 | 超过红线且无豁免说明；或超过绝对禁止线（§1.5） |
| 2 | 巨型方法 | 单个方法 / 函数 / 组件超过红线（§1.5） |
| 3 | 深层嵌套 | 超过红线深度（§1.5） |
| 4 | 参数爆炸 | 超过红线个数（§1.5），改用对象参数 |
| 5 | 复制粘贴 | 相似逻辑 ≥ 3 处未抽取 |
| 6 | 上帝类 | 一个类同时承担 IPC、业务、数据读写 |
| 7 | 分层穿透 | IPC 处理器里写业务；界面直接碰文件或网络 |
| 8 | 死代码 | 注释掉的代码块（历史交给 git） |
| 9 | 吞异常 | 空 catch，或 catch 后不处理、不抛出、不返回明确错误 |
| 10 | 魔法值 | 硬编码状态字符串、URL、超时、阈值、文案（§10） |
| 11 | 循环依赖 | 文件间、模块间互相 import |
| 12 | 垃圾命名 | `a` `tmp` `data1` `MyClass2` `doSomethingAndThenOther` |

### 1.5 阈值与豁免

#### 阈值表

| 对象 | 提醒线（自查，不阻断） | 红线（必须处理） | 绝对禁止 |
| --- | --- | --- | --- |
| 任意源文件（不含样式文件） | 300 行 | **500 行** | **1000 行** |
| 后端方法 | 50 行 | 150 行 | — |
| 前端函数 / Hook | 80 行 | 150 行 | — |
| 前端单个组件 | 150 行 | 150 行（工具统一卡）；确有理由时登记豁免，最多 400 行 | — |
| CSS / 样式文件 | 400 行 | 800 行 | — |
| 嵌套深度 | 3 层 | 4 层 | — |
| 方法参数 | 4 个 | 5 个 | — |
| 圈复杂度 | 10 | 15 | — |
| 类字段数 | 8 个 | 12 个 | — |
| 同一类技术的手写 / 复制特效数（§14.7） | 2 个 | 3 个 | — |

> **本表是全文阈值的唯一来源。** 调整时只改这张表和附录 A。
>
> 行数不计空行，与附录 A 的 `skipBlankLines` 一致。前后端同为 TypeScript、共用一套 ESLint，所以后端阈值与前端统一（模板原为后端方法 80 行、嵌套 3 层、参数 4 个、复杂度 10）。

- **提醒线**：不阻断提交，但要能说清"为什么它需要这么长"。
- **红线**：必须处理，三选一：**拆分**（优先）/ **申请豁免** / **重构**。
- **绝对禁止**：不允许豁免，必须拆。

#### 不受行数限制的文件

仍受 §2 职责分离约束：

| 类型 | 本项目对应 |
| --- | --- |
| 测试文件 | `tests/**` |
| 配置 / 常量数据文件 | `src/shared/deviceProfiles.ts`、`*.config.*` |
| 跨模块共享的类型定义 | `src/shared/types.ts` |
| 自动生成的代码 | 暂无 |
| 数据库迁移脚本 | 无数据库 |

#### 豁免机制

1. **文件顶部注释**说明理由：

```ts
/**
 * Checkout orchestrator.
 *
 * Responsibility: pricing, discounts, stock reservation, order assembly
 *
 * Size exemption: 620 lines, over the 500-line limit (§1.5).
 * Cost of splitting: the four steps share one pricing context; splitting means
 *   passing 12 parameters between 4 files. Split when a new checkout form is added.
 */
```

2. 在 §1.6 登记（路径、行数、理由、日期）；
3. 把路径加进附录 A 的 `LARGE_FILE_ALLOWLIST`。

### 1.6 豁免清单

| 文件路径 | 当前行数 | 豁免理由 | 登记日期 |
| --- | --- | --- | --- |
| （暂无） | — | — | — |

#### 存量基线（本项目补充）

**目的**：规范生效前已有 27 个文件超过红线。一次改完风险太大，全部放行又等于没有规范。

- 下表文件**不算已豁免**，只是暂缓；行数只许减少，不许增加；
- 改到其中某个文件时，把正在改的那块职责顺手拆出去，单独一个 commit；
- 不在表里的文件一律按 §1.5 执行；
- 工具侧用 ESLint 的 suppressions 基线实现（§18.2）；
- 全量整理（`code-style` 分支）的目标是清空下面两张表：A 表不允许有剩余，B 表剩下的必须走豁免登记。

**A. 超过绝对禁止线，必须拆（10 个，2026-12-26 按 `b5fd12e` 统计）**

| 文件 | 行数 | 建议拆分方向 |
| --- | --- | --- |
| `src/main/isolation/viewManager.ts` | 2465 | 视图显示 / 会话准备 / 节点健康与切换 |
| `src/renderer/src/components/settings/SettingsView.tsx` | 2379 | 每个设置页签一个组件 |
| `src/main/store/appStore.ts` | 1734 | 账号 / 代理池 / 群聊 / 设置各一个 |
| `src/main/isolation/fingerprintProfile.ts` | 1498 | 按职责拆 |
| `src/main/isolation/subscriptionParser.ts` | 1348 | 每种协议一个解析器 |
| `src/main/ipc/registerIpcHandlers.ts` | 1201 | 每个 IPC 域一个注册文件 |
| `src/renderer/src/store/useAppStore.ts` | 1190 | 按域拆成 Zustand slice |
| `src/main/isolation/proxyCoreManager.ts` | 1180 | 核心安装 / 进程管理 / 隧道配置 |
| `src/renderer/src/components/accounts/AccountModal.tsx` | 1151 | 平台选择 / 基本信息 / 代理选择 / 表单状态 Hook |
| `src/main/isolation/subscriptionService.ts` | 1071 | 预览检测 / 导入 / 同步 |

**B. 超过红线，待拆或登记豁免（17 个）**

| 文件 | 行数 |
| --- | --- |
| `src/renderer/src/components/settings/SubscriptionImportCard.tsx` | 858 |
| `src/renderer/src/components/sidebar/Sidebar.tsx` | 838 |
| `src/main/mcp/mcpServer.ts` | 794 |
| `src/main/orchestrator/openaiClient.ts` | 753 |
| `src/main/memory/memoryStore.ts` | 742 |
| `src/main/orchestrator/orchestratorEngine.ts` | 734 |
| `src/main/isolation/proxyHealthCheck.ts` | 723 |
| `src/renderer/src/components/common/BrandIcons.tsx` | 672 |
| `src/main/isolation/accountAvatarService.ts` | 663 |
| `src/shared/proxyPool.ts` | 651 |
| `src/renderer/src/components/rooms/RoomsView.tsx` | 648 |
| `src/renderer/src/components/muse/MuseViewportHeader.tsx` | 621 |
| `src/main/isolation/oauthGuard.ts` | 561 |
| `src/renderer/src/components/muse/MuseViewportHost.tsx` | 538 |
| `src/renderer/src/lib/uiHelpers.ts` | 512 |
| `src/main/muse/museSiteAdapter.ts` | 508 |
| `src/renderer/src/components/memory/MemoryView.tsx` | 501 |

---

## 2. 职责分离 [通用]

> **原则**：「能分开写一个效果、一个功能的话，就一定要分开写。硬生生把两个、三个东西堆积在一个文件里，那确实不行。」
>
> 判断标准永远不是行数，而是：**这个文件里有没有本该各自独立的多个东西？**

### 2.1 一个概念 = 一个文件

| 粒度 | 规则 |
| --- | --- |
| 一个 Service / Engine / Store 类 | 一个文件 |
| 一个领域的一组纯函数 | 一个文件（按领域，不按"工具"），如 `proxyUrl.ts` |
| 一种协议 / 策略的实现 | 一个文件 |
| 一个 React 组件 | 一个 `.tsx` 文件（极小的私有子组件除外） |
| 一个自定义 Hook | 一个文件 |

### 2.2 必须拆的 5 个信号

出现任一，**必须自查是否该拆**：

1. 一个文件里有 ≥2 个可独立命名的类 / 组件；
2. 混了不同层的职责：同时有数据获取 + 业务计算 + 持久化；
3. 混了不同领域的逻辑；
4. 出现了分区注释（`// -------- XX --------`）；
5. 出现了一个可以独立命名的概念。

> 第 4 条是"必须自查"而非"必须拆"。目前有分区注释的文件有 9 个：`index.ts`、`registerIpcHandlers.ts`、`viewManager.ts`、`mcpServer.ts`、`memoryStore.ts`、`staggeredScheduler.ts`、`orchestratorEngine.ts`、`roomEngine.ts`、`appStore.ts`。

### 2.3 为什么拆细对 Agent 友好

| 拆得细 | 收益 |
| --- | --- |
| Agent 定位精准 | 改某功能时只需读对应文件，不用吞下整个模块 |
| 省上下文 / 省成本 | 小文件 = 少 token |
| 改错风险低 | 改 A 文件不会误伤 B 逻辑 |
| 人一眼看懂 | 目录树就是文档 |
| 并行开发 | 不同 Agent 可同时改不同文件，不冲突 |

### 2.4 反面 / 正面例子

```ts
// ❌ subscriptionService.ts：一个类塞了三件事
export class SubscriptionService {
  async preview(input: PreviewInput) { /* 拉取与解析 */ }
  async importSelected(input: ImportInput) { /* 写入节点 */ }
  // ---------------- pool sync ----------------   ← 看到这行就该自查了
  async syncPoolSubscription(poolId: string) { /* 比对与更新 */ }
}
```

```text
isolation/subscription/
├── subscriptionFetcher.ts    # 只做拉取与预览
├── subscriptionImporter.ts   # 只做导入
└── subscriptionSync.ts       # 只做刷新与比对
```

### 2.5 第三方依赖走适配层

- 第三方 SDK / 引擎**只允许在适配层 import**，业务代码依赖项目自己的接口；
- **不需要包装的**：Electron、React、Zustand、Node 内置模块。

| 第三方 | 唯一允许 import 的位置 |
| --- | --- |
| mihomo 核心进程 | `src/main/isolation/proxyCoreManager.ts` |
| `undici`、`js-yaml` | `src/main/isolation/` |
| `https-proxy-agent`、`socks-proxy-agent` | `src/main/isolation/`、`src/main/orchestrator/` |
| `@modelcontextprotocol/sdk` | `src/main/mcp/` |
| `clsx`、`tailwind-merge` | `src/renderer/src/lib/cn.ts` |
| Muse 页面结构（选择器、注入脚本） | `src/main/muse/museSiteAdapter.ts` |
| 平台差异（网址、允许的弹窗域名、是否支持协作、是否受送中拦截） | `src/shared/siteProviders.ts` |

新增平台先改 `siteProviders.ts`；其他文件读它的字段，不写 `provider === 'hark'` 这类判断（按平台选图标的 `BrandIcons.tsx` 除外）。

---

## 3. 命名规范 [通用]

### 3.1 通用命名

| 对象 | 规则 | 示例 |
| --- | --- | --- |
| 类 / 接口 / 类型 | PascalCase，不加 `I` 前缀 | `RoomEngine`、`ProxySlot` |
| 方法 / 函数 | camelCase，动词开头 | `probeProxyUrl()` |
| 变量 | camelCase | `matchedSlots` |
| 模块级常量 | UPPER_SNAKE_CASE，时间带单位后缀 | `NODE_CONNECT_TIMEOUT_MS` |
| 状态值 | 字符串字面量联合，snake_case；不用 `enum` | `'blocked_fail_closed'` |
| 布尔值 | `is` / `has` / `can` 或形容词 | `nodeUnreachable` |

### 3.2 文件名必须自解释

**把文件名单独拿出来，能不能猜出它干什么。** 猜不出就改名。

**禁止** `Utils` / `Util` / `Helper` / `Manager` / `Common` / `Base` 作为文件名或类名主体。

| ❌ 不好 | ✅ 好 |
| --- | --- |
| `stringUtils.ts` | `proxyUrl.ts` |
| `errorHelper.ts` | `nodeError.ts` |
| `commonService.ts` | `subscriptionService.ts` |

存量待改名（拆分时一起改，不单独改）：

| 现在 | 建议 |
| --- | --- |
| `viewManager.ts` | `accountRuntime.ts` |
| `proxyCoreManager.ts` / `ProxyCoreManager` | `mihomoCore.ts` / `MihomoCore` |
| `LocalProxyBridgeManager` | `LocalProxyBridge` |
| `uiHelpers.ts` | 按内容拆，如 `accountStatusText.ts` |

### 3.3 方法命名

| 行为 | 前缀 | 示例 |
| --- | --- | --- |
| 查询单个 | `get` / `find` | `getAccount()` |
| 查询列表 | `list` | `listTasks()` |
| 创建 | `create` / `add` | `createAccount()` |
| 更新 | `update` | `updateSettings()` |
| 删除 | `delete` / `remove` | `deletePool()` |
| 判断 | `is` / `has` / `can` / `should` | `shouldHideNativeViews()` |
| 解析 / 转换 | `parse` / `to` | `parseVlessUri()` |
| 选择 | `pick` / `resolve` | `pickBestSlotInPool()` |

禁止 `doSomething()`、`handleData()`、`process()` 这类无信息量命名。

---

## 4. 注释规范 [通用]

> 注释补充代码无法表达的信息（为什么、约束、来源），而不是复述代码。

### 4.1 文件头注释

**所有源文件**顶部一句话职责；**对外接口与复杂业务类 / 组件**用完整格式：

```ts
/**
 * Proxy subscription import and refresh.
 *
 * Responsibility: fetch, preview, check, import, and sync the nodes of a subscription
 * Features: subscription import, one-click pool refresh
 * Depends on: subscriptionParser (parsing), proxyHealthCheck (probing), AppStore (storage)
 */
```

- 纯类型文件、纯展示组件：一行即可；
- 本项目没有需求编号，`Features` 写功能名，与 `README.zh-CN.md` 的「核心特性」对应；
- 现状：68 个源文件中 44 个有文件头，缺的 24 个主要是界面组件，改到时补上。

### 4.2 方法与行内注释

- **注释写「为什么」，不写「是什么」**；
- 复杂算法、非直觉实现、性能权衡、兼容处理必须写；
- 禁止注释掉的代码；禁止无负责人无期限的 `// TODO`（要留就写 `// TODO(名字, 日期): 原因`）；
- 注释语言全项目统一（本项目：英文）。界面文案与用户可见的错误信息用简体中文。

### 4.3 文档同步

以下文档**在同一个 commit 里**同步更新：

| 改了什么 | 同步更新 |
| --- | --- |
| 模块对外接口或能力 | 模块 `README.md`（§5.3） |
| 文件职责、依赖 | 文件头注释（§4.1） |
| 启动方式、环境要求、用户可见的功能 | `README.zh-CN.md`、`README.md`、`README.ja.md` 三份一起改 |
| 换库、加库 | 附录 D |
| 架构约定、红线、阈值 | 本文档（并在附录 C 记一笔） |

---

## 5. 目录与模块结构 [后端]

> 本项目没有服务器，"后端"指 Electron 主进程。

### 5.1 顶层结构

```text
museisle/
├── package.json             # 构建根文件：依赖、脚本、版本号
├── electron.vite.config.ts  # 三端构建配置
├── electron-builder.yml     # 打包配置
├── src/
│   ├── shared/              # 跨进程共享：类型、IPC 契约、平台注册表、纯函数
│   ├── preload/             # 界面与主进程之间的桥接
│   ├── main/                # 主进程
│   │   ├── index.ts         # 组装层：创建服务、注入依赖、生命周期
│   │   ├── ipc/             # 接口层：注册 IPC 处理器
│   │   ├── isolation/       # 账号视图、会话分区、代理与节点
│   │   ├── muse/            # Muse 页面桥接与任务调度（仅 Muse）
│   │   ├── orchestrator/    # 编排器与 LLM 客户端
│   │   ├── rooms/           # 协作群聊
│   │   ├── memory/          # 本地记忆与日记
│   │   ├── mcp/             # 本地 MCP 服务器与审批
│   │   ├── security/        # 加密与账号可见性规则
│   │   └── store/           # 本地数据读写
│   └── renderer/            # 前端（§14）
├── tests/                   # 测试，目录与 src 对应
├── scripts/                 # 打包脚本
└── docs/assets/             # 文档图片
```

### 5.2 模块内部结构

```text
src/main/{模块}/
├── README.md             # 能力清单、对外接口、依赖
├── {模块主类}.ts          # 对外入口，一个模块尽量只有一个
└── {概念}.ts             # 内部实现，一个概念一个文件
```

模块超过 10 个文件时，按子领域建子目录。`isolation/` 已有 15 个以上文件，拆分存量文件时一起分成 `views/`、`proxy/`、`subscription/`。

### 5.3 模块 README（必须存在）

每个模块根目录一个 `README.md`，三段内容，不超过 30 行。目前都还没有，新模块必须带，旧模块改到时补。示例：

```markdown
# mcp — 本地 MCP 服务器

## 能力
- 在本机回环地址提供 Streamable HTTP 的 MCP 服务
- 敏感操作先经用户审批
- 提供 stdio 桥接，给只支持 stdio 的客户端使用

## 对外接口
- MuseIsleMcpServer：启动、停止、查询状态
- ApprovalGate：审批请求与决定

## 依赖
- security（账号可见性）
- orchestrator、memory、store（仅类型，由 index.ts 注入实例）
```

### 5.4 依赖规则

```text
shared  ←  store / security  ←  isolation  ←  muse / orchestrator / rooms / memory / mcp  ←  ipc  ←  index.ts
（箭头指向被依赖方：右边可以 import 左边，反过来不行）
```

| 规则 | 说明 |
| --- | --- |
| `shared/` 不 import `electron`、`node:*`、React 或任何进程的代码 | 两端共用的纯函数与类型 |
| 业务模块之间只用 `import type` | 实例由 `index.ts` 创建后注入，方便测试替换 |
| 只有 `index.ts` 可以 `new` 跨模块的服务 | 唯一的组装点 |
| `ipc/` 不被任何业务模块 import | 接口层在最上面 |
| 禁止循环依赖 | 目前文件级没有循环；`store/` 与 `security/` 两个目录互相引用，不再增加 |

### 5.5 包命名

- 目录全小写，用功能名：`rooms`、`memory`；
- 跨进程共享用 `@shared/`，界面内部用 `@/`，主进程内部用相对路径；
- Node 内置模块一律加 `node:` 前缀；
- import 顺序：Node 内置 → 第三方 → `@shared/` → 项目内部。

---

## 6. 编码规范 [后端]

> 技术栈：TypeScript 5（strict）+ Electron 45 + Node.js ≥ 22.19。

### 6.1 语言特性白名单

| 允许 | 用途 |
| --- | --- |
| 具名导出 `export` | 全部导出 |
| `private` / `readonly` | 类内部成员、不重新赋值的字段 |
| 字面量联合类型 | 状态、模式 |
| `as const` / `satisfies` | 常量表、映射表 |

| 禁止 | 原因 |
| --- | --- |
| `export default` | 改名后搜不到引用 |
| `enum` | 与 JSON 数据互转麻烦，用字面量联合 |
| `any` | 绕过类型检查（§15） |
| `==` | 隐式转换（`== null` 除外） |
| 随手写非空断言 `!` | 只在上一行刚确认过时使用 |

### 6.2 接口使用规则

- **需要在测试里替换的外部能力**（Electron、网络探测、网卡）必须有接口，如 `AccountRuntimeProvider`；
- **模块内部**：按需。只有多实现或需要替换时才抽接口；
- 不做"每个类都 interface + Impl"的形式主义。

### 6.3 异常处理

- 业务错误用带 `code` 的错误类，如 `McpGateError`；数据损坏、密钥读不出等用专门的错误类，如 `JsonStoreReadError`；
- 隔离相关的告警统一走 `IsolationAlertEvent`：`{ severity, accountId, code, message, detail, timestamp }`；
- 用户可见的 `message` 用简体中文，写清原因和下一步；原始错误放 `detail`；
- 节点连接错误一律经过 `describeNodeError()` 转成可读原因；
- 禁止吞异常。`.catch(() => undefined)` 只能用于失败也无妨的清理动作；空 catch 必须写一句为什么可以忽略；
- 不等待的 Promise 写成 `void refresh()`，并确保内部已处理错误。

### 6.4 日志

- 目前只用 `console.warn`（可恢复）与 `console.error`（需要关注），禁止 `console.log`；
- 格式：`[模块] 发生了什么`，带账号 ID 或节点 ID；
- 禁止打印：API key、节点密码、Token、Cookie、订阅链接、用户输入的完整内容；
- 需要持久化日志时，先做一个统一的日志模块，不在各处自己写文件。

### 6.5 并发与原子性

> 本项目没有数据库事务，对应的风险是并发读写同一份数据。

- 读出来、修改、再写回的操作，必须包在 `withLock` 里；
- 锁内不做网络请求或其他长耗时操作；
- **`await` 之后状态可能已变**：重新确认账号、视图、节点还存在，再写入或显示；
- 同一账号的准备 / 切换操作要去重，不并行执行两次。

### 6.6 其他

- 字段优先 `readonly`；依赖从构造函数的 options 对象传入；
- 集合返回空数组而非 `null`；"没有"用 `undefined`，会写进 JSON 的可用 `null`；
- 定时器、监听器、子进程必须有对应的停止方法，退出应用时调用；
- 参数超过 3 个时改用对象参数。

### 6.7 类型命名

| 类型 | 规则 | 示例 |
| --- | --- | --- |
| 请求参数 | `XxxInput` | `CreateAccountInput` |
| 返回结果 | `XxxResult` | `SubscriptionImportResult` |
| 某一刻的状态 | `XxxSnapshot` / `XxxStatus` | `RuntimeStatusSnapshot` |
| 持久化的数据 | 领域名单数 | `MuseAccount`、`ProxySlot` |
| 推送事件 | `XxxEvent` | `IsolationAlertEvent` |

### 6.8 外部调用

- 所有外部调用**必须显式设置超时**（`AbortSignal.timeout(...)`）；
- 同一种用途共用一个超时常量，如节点连接统一用 `NODE_CONNECT_TIMEOUT_MS`；
- **只对幂等操作重试**，有次数上限和退避；发消息、派发任务不自动重试；
- 失败要有明确结果，不允许静默返回空结果掩盖失败；
- **账号流量只能走该账号的代理**：代理失败时必须断网，不能改走本机网络（§11.5）。

---

## 7. 分层职责 [后端]

| 层 | 职责 | 禁止 |
| --- | --- | --- |
| `ipc/`（接口层） | 接收参数、调用服务、返回结果 | 写业务逻辑、直接读写文件 |
| `*Service` / `*Engine` / 运行时（业务层） | 业务编排、状态、规则 | 直接操作 IPC、弹界面 |
| `store/`、`memory/memoryStore.ts`（数据层） | 本地数据读写与兼容旧格式 | 业务判断、网络请求 |
| `shared/`（契约与规则） | 类型、IPC 契约、纯函数规则 | 副作用、依赖 Electron |
| `preload/`（桥接） | 把 IPC 包成类型化的方法 | 业务逻辑、暴露 `ipcRenderer` 本身 |

持久化数据转成界面数据时**手写**转换，去掉密码等敏感字段，不直接整份返回。

---

## 8. 数据访问 [后端]

> 本项目没有数据库，也没有 ORM 与迁移工具。数据是本机的 JSON 与 Markdown 文件。

### 8.1 读写规范

- 只有 `store/`、`memory/memoryStore.ts` 与 `security/` 可以读写用户数据；
- 写 JSON 一律用 `writeJsonAtomic`（临时文件 + 改名），读用 `readJsonFile`（损坏时自动移走，不覆盖）；
- 读进来的数据视为不可信，先校验再使用；
- 文件"不存在"与"读不出来"要分开处理：读不出来时不能当成空数据写回去。

### 8.2 文件与字段命名

| 对象 | 规则 | 示例 |
| --- | --- | --- |
| 数据文件 | kebab-case，一类数据一个文件 | `proxy-pools.json`、`room-messages.json` |
| 加密文件 | `*.enc.json` | `secrets.enc.json` |
| 字段 | camelCase | `proxySlotId` |
| 关联字段 | `{领域}Id` | `proxyPoolId` |

### 8.3 格式变更

- 新增字段必须可选，并在读取时给默认值；
- 改名或改含义时，读取旧格式的代码要保留，并补一个"旧数据能正常升级"的测试；
- 不兼容的变更（旧版本读不了新数据）要写进发布说明。

---

## 9. API 契约 [后端]

> 本项目的接口是 Electron IPC，对外还有一个本机 MCP 服务。没有 REST，也没有 OpenAPI。

### 9.1 频道规范

| 规则 | 示例 |
| --- | --- |
| `museisle:{域}:{动作}`，动作用 kebab-case | `museisle:views:hide-all` |
| 频道名只写在 `src/shared/ipc.ts` 的 `IPC_CHANNELS` | 其他地方不写字符串 |
| 需要返回值用 `handle` / `invoke`；高频且无需返回的用 `on` / `send` | `setBounds` 用 `send` |

新增接口按顺序改 4 处：`shared/ipc.ts` → `registerIpcHandlers.ts` → `appPreload.ts` → `useAppStore.ts`。

### 9.2 请求与响应

- 参数与返回类型定义在 `src/shared/`，两端共用，不各写一份；
- 主进程不信任界面传来的参数，涉及账号、节点的先确认存在；
- 返回值不含密码与 Token 明文，用 `hasPassword` 这类标记代替；
- 来自任何平台账号页面的消息一律视为不可信。

### 9.3 错误体与文档

- IPC 失败直接抛 `Error`，`message` 可以直接显示给用户；
- 需要界面区分处理的，用带 `code` 的结果或告警事件，不靠匹配文案；
- 契约文档就是 `src/shared/ipc.ts` 的类型与注释。

---

## 10. 魔法值 [通用]

**方法 / 函数体里出现裸数字或裸字符串（除 `0`、`1`、纯布局值）一律打回。**

### 10.1 后端

| 类型 | 放哪 |
| --- | --- |
| 超时、间隔、并发数、上限 | 所属文件顶部的 `UPPER_SNAKE_CASE` 常量；多处共用时放领域文件并导出 |
| 用户可调的阈值 | `AppSettings`，默认值集中在 `appStore.ts` |
| 状态字符串 | `src/shared/types.ts` 的字面量联合类型 |
| URL、外部服务地址 | 所属模块顶部的常量 |
| 大数字 | 用下划线分隔：`12_000` |

### 10.2 前端

| 类型 | 放哪 |
| --- | --- |
| 颜色、字号、阴影 | `src/renderer/src/styles/globals.css` 的 `@theme` 变量，组件里只用类名，不写色值 |
| 动画时长、缓动 | `globals.css` 的 keyframes 与工具类 |
| 状态对应的文案 | `lib/` 的纯函数，方便测试 |
| 组件内部参数 | 组件文件顶部常量；多了再抽 `*.config.ts` |

---

## 11. 配置、密钥与个人数据 [通用]

### 11.1 密钥规则（前后端一致）

- **禁止把 API key、密码、证书、token 写进代码或提交到仓库**；
- **不允许用任何方式绕过**：改 `.gitignore`、改文件后缀、base64 编码后提交，均视为违规；
- 用户的节点密码、LLM API Key、MCP Token 只能存进 `SecretStore`，不能写进普通 JSON；
- 开发用的密钥放 `.env`（已在 `.gitignore`）。

### 11.2 后端配置

- 用户设置统一走 `AppSettings`，合并默认值只在 `appStore.ts` 一处；
- 新增设置项必须有默认值；影响断网保护的设置，默认取更安全的一侧。

### 11.3 前端配置

- 界面不持有任何密钥明文；
- 构建期常量用 Vite 的 `import.meta.env`，运行期配置从主进程获取。

### 11.4 个人数据

本项目涉及：账号名称与备注、Cookie、对话与日记、节点地址、出口 IP、订阅链接。

- **不提交到仓库**：测试用虚构账号；IP 用文档保留地址，如 `203.0.113.x`；截图先遮住账号和 IP；
- **不进日志和错误信息**：需要定位时只打内部 ID；
- **不外发**：不加遥测；只向 README 列明的地址发请求；
- **最小存储**：删除账号时，相关数据要一并清理或明确告诉用户还留着什么；
- 订阅链接按产品决定以明文保存在本机 `proxy-pools.json`，界面上要让用户知道。

### 11.5 断网保护（本项目补充，不能违反）

- 适用于所有平台（Muse、Hark、Hey Momo 及以后新增的）；
- 开了严格模式或绑定了代理池的账号，代理不可用时必须断网，不能改走本机网络；
- 出口检查没通过之前，不加载目标网站；
- 送中拦截只对 Muse 账号生效，其他平台不拦、不因此切换节点；这一条不影响上面的断网规则；
- 改动代理、视图加载、节点切换相关代码，必须有"节点失效时仍然断网"的测试；
- 账号网页的权限默认拒绝；麦克风只在网站要用时询问用户，并按账号记住；
- 独立空间（standalone）账号对编排器、群聊、MCP、日记不可见；Hark 与 Hey Momo 账号一律是独立空间；
- 可见性判断统一走 `visibilityGuard.ts`，不直接读 `account.visibility`。

---

## 12. 只读参考与外部代码 [通用]

被标记为「只读参考」的外部项目 / 目录 / 仓库是**只读**的：

- 只有读取权限，**没有写入权限**；
- 需要借鉴时复制到本项目对应位置，不在原目录修改。

### 12.1 复制外部代码

| 时机 | 要求 |
| --- | --- |
| 复制前：查许可证 | 只接受允许商用的许可（MIT、Apache 等）；禁止商用或没有声明许可的**不复制**，只参考思路后重写 |
| 复制前：查 import | 只能依赖项目已选定的库（§14.5） |
| 复制后：改造 | 按本规范改造命名、常量、副作用清理和文件头 |
| 复制后：注明来源 | 文件头写来源链接、作者、许可证、复制日期和改动内容；要求保留版权声明的一并保留 |
| 复制后：读懂 | 提交者（包括 AI）必须能解释每一段在做什么 |

```ts
/**
 * Atomic JSON file persistence.
 *
 * Source: https://github.com/xxx/yyy (author xxx, MIT, copied 2026-12-24)
 * Changes: async variant with rename retries on Windows; restricted file mode
 */
```

待补：以下 5 个文件写了改编自 BotArk，但没有链接、许可证和日期：`localProxyBridge.ts`、`oauthGuard.ts`、`proxyTransport.ts`、`jsonFile.ts`、`safeStorageGuard.ts`。

---

## 13. 测试 [通用]

> 把有限的测试投入放在出错代价最高的地方。

### 13.1 测试范围

**必须有单元测试的**：

- 断网保护、出口检查、节点切换（§11.5）
- 账号可见性规则
- 订阅与节点链接的解析、刷新比对
- 代理分配与排序
- 数据读写、加密、旧数据升级
- 任务编排与调度

**不强制单测的**：IPC 转发、纯展示组件。

修 bug 时必须补一个**修复前会失败**的测试。

### 13.2 后端测试规范

- Vitest；文件放 `tests/{模块}/`，命名 `{被测文件或主题}.test.ts`；
- 测试名用英文描述行为：`stays hidden when a slow page finishes loading after the dialog was opened`；
- 不连真实网络，外部能力从构造参数注入假实现；不 mock 被测逻辑本身；
- 不靠固定时长的等待，用可控的 Promise 或 `vi.waitFor`；
- 临时目录在 `afterEach` 删除；
- 禁止为了让测试变绿而弱化断言、跳过或删除用例。

### 13.3 前端测试说明

- 显示逻辑抽成纯函数后写单测（`tests/renderer/uiHelpers.test.ts`）；
- Hook 顺序有专门的检查（`tests/renderer/hookOrder.test.ts`），新增组件不能绕过；
- 交互验收：打包后的应用里手动点一遍，浅色与深色主题都看；
- 改动弹窗、菜单、浮层时，要在账号网页**正在加载**和**已加载**两种情况下各试一次，因为原生网页会盖住界面。

---

## 14. 前端：结构、组件与性能 [前端]

> 技术栈：React 19 + TypeScript + Vite 6 + Tailwind CSS 4。

### 14.1 目录

```text
src/renderer/src/
├── main.tsx           # 入口
├── App.tsx            # 只做编排：选择页面、挂载弹窗
├── components/
│   ├── common/        # 通用组件（不含业务）
│   ├── accounts/      # 账号弹窗
│   ├── muse/          # 所有平台的网页容器与顶栏
│   ├── orchestrator/  # 协调者
│   ├── rooms/         # 协作群聊
│   ├── memory/        # 记忆与日记
│   ├── settings/      # 设置
│   ├── mcp/           # MCP 审批
│   └── sidebar/       # 侧边栏
├── hooks/             # 通用 Hook（拆大组件时新建）
├── lib/               # 纯函数、IPC 客户端，不依赖 UI
├── store/             # Zustand 全局状态
└── styles/            # 全局样式与设计 token
```

### 14.2 命名

| 对象 | 规则 | 示例 |
| --- | --- | --- |
| 组件文件 / 组件名 | PascalCase | `MuseViewportHeader.tsx` |
| 非组件文件 | camelCase（与现有代码一致，不用 kebab-case） | `ipcClient.ts` |
| 自定义 Hook | `use` 前缀 + camelCase，文件同名 | `useAppStore.ts` |
| CSS 变量 | `--kebab-case` | `--color-status-error` |
| 类型 / 接口 | PascalCase，不加 `I` 前缀 | `MuseAccount` |

### 14.3 组件写法

- 函数组件 + Hook，不用 `React.FC`；class 只用于错误边界；
- **所有 Hook 写在任何提前 `return` 之前**；
- 逻辑抽到 Hook 或 `lib/`，组件保持"薄"；
- 一个组件超过 3 个 `useState` 时，考虑是否该拆。目前最多的是 `SettingsView.tsx`，有 68 个；
- props 必须显式定义类型；
- 条件样式用 `cn()`，只有动态计算的数值才用 `style`；
- 每个 `<button>` 写 `type`；纯图标按钮要有 `title` 或 `aria-label`；
- 会解绑或删除数据的操作先弹确认；
- 弹窗、菜单、浮层打开时要隐藏原生网页，统一走 `accountModalOpen` 这类状态或 `acquireOverlayLock`，不自己调用 `views.hideAll`；
- 弹窗包在错误边界里，出错时只关掉自己。

### 14.4 依赖方向

```text
@shared  ←  lib  ←  store  ←  components/common  ←  components/{域}  ←  App.tsx
（箭头指向被依赖方：右边可以 import 左边，反过来不行）
```

| 规则 | 说明 |
| --- | --- |
| 界面不 import `electron`、`node:*`、`src/main`、`src/preload` | 一律通过 `lib/ipcClient.ts` |
| `lib/` 不 import 组件和 store | 纯逻辑层，可以单独测试 |
| `components/common/` 不 import 业务组件 | 通用组件不知道业务 |
| 业务域之间不互相 import | 共用的上移到 `common/` 或 `lib/` |
| `App.tsx` 只做编排 | 不写业务逻辑 |

目前代码全部符合。

### 14.5 选型唯一

- 每一类能力只允许一个库，当前选型见附录 D；
- 要不要装库，先按 §14.7 判断；
- 要换或要加同类库：先改附录 D，再动代码；不允许新旧两个同类库长期并存。

### 14.6 性能预算

| 指标 | 预算 | 现在（`b5fd12e`） | 检测方式 |
| --- | --- | --- | --- |
| 首屏 JS（gzip） | ≤ 170 KB | 约 158 KB | 构建输出 |
| 首屏 CSS（gzip） | ≤ 30 KB | 约 11 KB | 构建输出 |
| 单个懒加载 chunk（gzip） | ≤ 150 KB | 暂无懒加载 | 构建输出 |
| LCP | < 2.5 s | 未测 | DevTools Performance |
| CLS | < 0.1 | 未测 | DevTools Performance |
| INP | < 200 ms | 未测 | DevTools Performance |
| 主线程长任务 | 无 > 200 ms 的任务 | 未测 | DevTools Performance |

> 首屏 JS 已接近上限。下次加较大的功能或依赖前，先把设置页、记忆页改成 `React.lazy` 懒加载。

通用优化手段：

1. **代码分割**：低频页面与重型依赖懒加载；
2. **动画只动 `transform` / `opacity`**；
3. **`will-change` 克制使用**；
4. **字体**：优先系统字体栈，Inter 自托管，不从外网加载；
5. **图片**：显式写宽高，防止布局偏移；
6. **看不见就别算**：窗口隐藏时停止界面上的轮询和动画（主进程的节点健康检查除外）；
7. **尊重 `prefers-reduced-motion`**：已在 `globals.css` 全局处理。

### 14.7 复制代码还是装库

#### 适用范围

**复制优先**：动效、装饰性效果；单个文件就能装下的小工具函数。

**必须用成熟的库，不复制、不手写**：复杂的无障碍交互、数据请求与缓存、日期与时区、图表、安全相关（HTML 过滤、加密）、通用格式的解析器（如 YAML）。

> 加密用 Node 内置的 `node:crypto`，不自己实现算法。节点链接没有合适的成熟库，解析器自己写，但每种协议都要有测试。

#### 判断顺序

1. **纯 CSS 能做 → 用 CSS**；
2. **单个、独立的效果 → 复制代码**（§12.1）；
3. **出现任一"装库信号" → 评估装库**，同类只装一个，写进附录 D。

#### 装库信号

| 信号 | 说明 |
| --- | --- |
| 数量 | 同一类技术的手写 / 复制实现达到红线个数（§1.5） |
| 重复 | 多处开始共用自己写的工具代码，等于在造引擎 |
| 能力 | 需要库的核心能力，如时间轴编排、虚拟列表、拖拽 |
| 规模 | 复制改造后仍超过文件红线（§1.5） |
| 维护 | 反复为兼容问题打补丁 |

#### 决定装库之后

- 装之前对比体积，必须在预算内（§14.6）；
- 已有的手写实现迁移到新库，不让两套方案长期并存。

---

## 15. 前端：TypeScript [前端]

> 本节对主进程同样适用。

- **禁止 `any`**，用 `unknown` 或具体类型；确实无法避免时写 `// @ts-expect-error` 并注明原因（目前全项目 0 处 `any`）；
- 保持 `strict`、`noUnusedLocals`、`noUnusedParameters` 开启；
- 跨进程类型放 `src/shared/types.ts`，局部类型就近定义；
- 只当类型用的写 `import type`；
- 导出的函数写明返回类型；
- IPC 类型从 `src/shared/ipc.ts` 引用，不手写第二份；
- 组件 props 显式类型，复杂 props 用具名类型。

---

## 16. 前端：Hooks 与副作用 [前端]

- 副作用写在 `useEffect` 且有清理函数（事件监听、ResizeObserver、定时器、IPC 订阅）；
- 依赖数组必须完整。有意省略时写一句原因。目前有 3 处待处理：`AccountModal.tsx`、`MuseViewportHost.tsx`、`SubscriptionImportCard.tsx`；
- 状态管理：Zustand 存跨页面状态和主进程推送的数据，`useState` 存组件自己的状态；
- 从 store 取值用选择器 `useAppStore((s) => s.accounts)`，不整个取出；
- 用户操作触发的行为放事件处理器，不改成 `useEffect`；
- **异步操作返回后先确认还需不需要**：弹窗可能已打开、账号可能已切换；用序号或 ref 判断，过期的结果直接丢弃；
- 表单只在打开时填一次初始值，后台更新不能重置用户正在输入的内容。

---

## 17. AI 生成代码的约束 [通用]

1. **生成前**：说明改哪些文件、每个文件预计多少行；预计超过文件提醒线（§1.5）先给拆分方案；
2. **生成中**：不"顺手重构"无关代码；
3. **复用**：先查 `src/shared/`、`lib/` 和现有服务，不重复造；
4. **生成后自检**：对照 §1.4 的 12 条特征自查；
5. **不生成**：未要求的抽象、预留扩展点、防御性兜底分支；
6. **新增依赖**：先说明理由、维护状态与许可证，确认后再加；`package-lock.json` 必须提交；
7. **说清楚验证范围**：哪些测过、哪些没测过（尤其是 macOS / Windows 真机和真实节点），不把模拟结果说成真机结果；
8. **分支与发布**：功能与修复只在 `dev`；全量整理只在 `code-style`；合并到 `main` 和发布版本需要项目负责人明确同意。

---

## 18. 自动化检查 [通用]

### 18.1 工具与职责

| 工具 | 作用 | 状态 |
| --- | --- | --- |
| TypeScript `strict` | 类型检查，前后端各一份配置 | 已启用：`npm run typecheck` |
| Vitest | 单元测试 | 已启用：`npm test`，224 个 |
| ESLint（代码） | 行数、复杂度、嵌套、参数、`any`、Hooks、未处理的 Promise | 未安装，配置见附录 A |
| ESLint `no-restricted-imports`（架构） | §5.4、§14.4 的主要依赖方向 | 未安装，配置见附录 A |
| Prettier + EditorConfig | 统一格式：无分号、单引号、2 空格、行尾不加逗号、每行 100 字符 | 未安装 |
| 构建输出 | 对照 §14.6 体积预算 | 手动看 |
| GitHub Actions `ci.yml` | 推送 `main` / `dev` 时跑类型检查、测试、构建 | 已配置，但至今没有运行记录，原因待查 |

### 18.2 工具只卡红线

**自动化检查只把「红线」配成 error，「提醒线」不阻断。**

| 文件行数 | 工具行为 |
| --- | --- |
| 320（提醒线以上） | 不报错；提交前自查"能说清为什么吗" |
| 520（红线以上） | 报 error；必须拆或登记豁免 |
| 1200（绝对禁止） | 报 error，且不允许登记豁免 |

存量问题用 ESLint 自带的基线处理。首次启用时运行一次，生成 `eslint-suppressions.json` 并提交：

```bash
npx eslint src tests --suppress-all
```

之后新增的违规会报错，旧的不会。修掉旧问题后清理基线：

```bash
npx eslint src tests --prune-suppressions
```

> 限制：基线只记"每个文件每条规则有几处"，存量大文件继续变长时工具不会报，靠 §20 自检。
>
> 首次启用时的存量：27 个超长文件、36 个超长函数、109 处复杂度、13 处嵌套、3 处参数、3 处 Hook 依赖、2 处未处理的 Promise，共 193 处。

---

## 19. 提交规范 [通用]

- 格式：`类型(范围): 简述`，用英文，如 `fix(isolation): reconnect after the network adapter changes`；
- 类型：`feat` / `fix` / `refactor` / `perf` / `docs` / `chore` / `style` / `test` / `build` / `ci`；
- 一个 commit 只做一件事；排版调整单独提交；
- **不添加 AI 署名或 AI 生成声明**；
- 不改写已推送的历史，不强制推送；
- 提交前跑一遍 §20 清单。

---

## 20. 提交前自检清单 [通用]

- [ ] ⭐ **这个文件里有没有本该独立的第二个东西？** 有就拆。**这条最重要**
- [ ] ⭐ **文件名自解释吗？**
- [ ] 文件是否超过红线（§1.5）？超过 → 拆 / 登记豁免 / 重构，三选一
- [ ] 改的是存量基线里的文件吗？→ 行数有没有增加？能不能顺手拆出一块？
- [ ] 文件是否超过提醒线？超过 → 能说清为什么吗？
- [ ] 函数 / 组件长度、嵌套深度、参数个数是否超过提醒线？
- [ ] 是否有重复逻辑未抽取？
- [ ] 是否有注释掉的代码、`console.log`、没有说明的空 catch？
- [ ] 是否有硬编码的 key、URL、阈值、文案、色值？
- [ ] 依赖方向对吗（§5.4、§14.4）？第三方 SDK 是否只在适配层 import（§2.5）？
- [ ] 是否新增了第三方依赖？理由说明了吗？锁文件提交了吗？
- [ ] 外部调用是否设了超时？失败时有明确结果吗？
- [ ] ⭐ **代理失败时仍然断网吗（§11.5）？** 有测试吗？
- [ ] 新增或改动平台：差异只写在 `siteProviders.ts` 吗（§2.5）？断网和可见性测试覆盖它了吗？
- [ ] `await` 之后有没有重新确认状态（§6.5、§16）？
- [ ] 数据格式变了吗？旧数据能正常升级吗（§8.3）？
- [ ] 日志、错误信息、测试素材里有没有个人数据（§11.4）？
- [ ] 用户可见的错误是中文，并写清原因和下一步了吗？
- [ ] 文件头是否有职责说明？
- [ ] 改了接口、模块能力或启动方式，对应文档同步了吗（§4.3）？
- [ ] 修 bug 有没有补"修复前会失败"的测试？
- [ ] 前端：副作用清理了吗？弹窗和浮层会不会被网页盖住（§13.3）？
- [ ] 前端：首屏体积在预算内吗（§14.6）？
- [ ] 有复制的外部代码：许可证、import、来源都写了吗（§12.1）？
- [ ] `npm run typecheck`、`npm test`、`npm run build` 是否全部通过？装上 ESLint 后加上 lint。

---

## 附录 A：ESLint 参考配置

> 数值与 §1.5 红线一致。已在 `b5fd12e` 的代码上用 ESLint 9 验证可以运行。

```js
// eslint.config.mjs
import tsParser from '@typescript-eslint/parser'
import tsPlugin from '@typescript-eslint/eslint-plugin'
import reactHooks from 'eslint-plugin-react-hooks'

/** 已登记豁免的大文件：必须同时有文件头豁免说明，并登记在 §1.6。 */
const LARGE_FILE_ALLOWLIST = []

const deny = (...group) => ({ 'no-restricted-imports': ['error', { patterns: [{ group }] }] })

export default [
  { ignores: ['node_modules/**', 'out/**', 'release/**', 'resources/bin/**'] },
  {
    files: ['src/**/*.{ts,tsx}', 'tests/**/*.ts'],
    plugins: { '@typescript-eslint': tsPlugin, 'react-hooks': reactHooks },
    languageOptions: { parser: tsParser },
    rules: {
      // §1.5 红线
      'max-lines': ['error', { max: 500, skipBlankLines: true, skipComments: false }],
      'max-lines-per-function': ['error', { max: 150, skipBlankLines: true, skipComments: true, IIFEs: true }],
      complexity: ['error', { max: 15 }],
      'max-depth': ['error', { max: 4 }],
      'max-params': ['error', { max: 5 }],
      // §15
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/consistent-type-imports': ['error', { prefer: 'type-imports', disallowTypeAnnotations: false }],
      // §16
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
      // 代码质量
      'no-console': ['error', { allow: ['warn', 'error'] }],
      'no-empty': 'error',
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'prefer-const': 'error',
      'no-var': 'error'
    }
  },
  // §6.3 没有等待的 Promise（需要类型信息，只查 src）
  {
    files: ['src/**/*.{ts,tsx}'],
    languageOptions: { parserOptions: { project: ['./tsconfig.node.json', './tsconfig.web.json'] } },
    rules: { '@typescript-eslint/no-floating-promises': 'error' }
  },
  // §5.4 / §14.4 依赖方向
  { files: ['src/shared/**'], rules: deny('electron', 'node:*', 'react', '**/main/**', '**/renderer/**', '**/preload/**') },
  { files: ['src/renderer/**'], rules: deny('electron', 'node:*', '**/main/**', '**/preload/**') },
  { files: ['src/main/**'], rules: deny('react', 'zustand', '**/renderer/**') },
  // §1.5 不受行数限制
  {
    files: ['tests/**', 'src/shared/types.ts', 'src/shared/deviceProfiles.ts', ...LARGE_FILE_ALLOWLIST],
    rules: { 'max-lines': 'off', 'max-lines-per-function': 'off' }
  }
]
```

依赖：

```bash
npm i -D eslint@9 @typescript-eslint/parser @typescript-eslint/eslint-plugin eslint-plugin-react-hooks
```

---

## 附录 B：重视觉特效项目（可选）

> **本项目无视觉特效**（没有 Canvas、WebGL、粒子或滚动叙事），本附录暂不适用。以后要加时，先按通用模板附录 B 补全以下各节。

- **B.1 双层结构**：关掉全部特效，内容和功能仍完整可用。
- **B.2 特效「三可」**：可懒加载、可降级、可关闭。
- **B.3 性能分级**：high / mid / low / off 四档，档位判定集中在一处。
- **B.4 特效注册表**：所有特效登记开关与各档参数。
- **B.5 渲染约束**：进视口才初始化，看不见就停，共用一个 rAF 调度器。
- **B.6 加特效前的自检**：删掉它，页面会变弱吗？不会就不加。
- **B.7 目录结构**：一个特效一个目录，渲染逻辑放 `lib/effects/`。

---

## 附录 C：变更记录

| 版本 | 日期 | 变更 |
| --- | --- | --- |
| v0.1 | 2026-12-26 | 由通用模板 v1.4 初始化；后端章节改写为 Electron 主进程；新增存量基线（§1.6）与断网保护（§11.5） |
| v0.2 | 2026-12-26 | 支持 Hark 与 Hey Momo：断网保护适用于所有平台，送中拦截只对 Muse，新增平台差异的唯一位置（§2.5）与麦克风规则，更新存量基线，登记 `code-style` 分支 |

---

## 附录 D：技术选型

> 本项目没有独立的路线文档，选型以本附录为准。按 §14.5，每类只用一个；要换先改这里。

### D.1 选型标准

| 标准 | 看什么 |
| --- | --- |
| 维护活跃 | 近半年有发版、issue 有人处理 |
| TypeScript 支持 | 自带类型 |
| 体积 | 支持按需引入，对照 §14.6 预算 |
| 许可证 | MIT / Apache 等宽松许可 |
| AI 熟悉度 | 优先选用户多、文档全的主流库 |

### D.2 当前选型

| 类别 | 选定 | 备注 |
| --- | --- | --- |
| 桌面框架 | Electron 45 | 跟随稳定版升级，不长期停在旧版 |
| 构建 / 打包 | electron-vite + Vite 6 / electron-builder | — |
| 界面框架 | React 19 | — |
| 样式 | Tailwind CSS 4 + `cn()` | 不混用 CSS Modules |
| 图标 | lucide-react | 品牌图标在 `BrandIcons.tsx` |
| 组件库 | 无，自己写 | 需要复杂下拉、日期选择时，优先评估 Radix UI |
| 动效 | CSS | 暂不引入动效库 |
| 全局状态 | Zustand 5 | — |
| 路由 | 无，用 store 的 `activeRoute` | — |
| 表单 / 图表 / 日期库 | 无 | 日期用原生 `Intl` / `Date` |
| 代理网络 | undici、https-proxy-agent、socks-proxy-agent | 仅主进程 |
| 代理核心 | mihomo | 打包时下载并校验哈希 |
| YAML | js-yaml | 仅订阅解析 |
| MCP | `@modelcontextprotocol/sdk` | `zod` 是它要求的依赖 |
| 测试 | Vitest 5 | — |

### D.3 成套组合

本项目属于「定制外观的应用」：Tailwind + lucide-react，需要组件库时搭配 Radix UI。不引入 Ant Design、MUI 等自带整套外观的组件库。

### D.4 复制代码来源（配合 §12.1、§14.7）

> 许可证摘自通用模板（2026-11-06 核对），复制时以来源页面当时的声明为准。

| 来源 | 许可证 | 能不能复制 |
| --- | --- | --- |
| Uiverse、Magic UI、Motion Primitives | MIT | 可以，注明来源；会带进新库的先看 §14.5 |
| CodePen 公开作品 | 默认 MIT | 可以，注明来源 |
| React Bits | MIT + Commons Clause | 可以用在产品里，不能转卖组件本身 |
| Aceternity UI | 自有许可 | 可用于成品，不能做成模板转卖 |
| Shadertoy | 默认 CC BY-NC-SA 3.0 | 不复制，只参考思路后重写 |
