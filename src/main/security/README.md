# security — 密钥加密与账号可见性空气墙

## 能力
- 封装 Electron `safeStorage` 与本地回退 AES-256-GCM 密钥加密，保护节点凭据、API Key 与 MCP Token
- 提供全项目唯一的账号可见性判定（`visibilityGuard`），将独立空间及非协作平台账号彻底隔离在协作链路之外

## 对外接口
- `isTeamAccount` / `filterTeamAccounts` / `assertTeamAccount`（`visibilityGuard.ts`）
- `encryptWithSafeStorage` / `decryptWithSafeStorage`（`safeStorageGuard.ts`）与 `LocalKeyCipher`（`localKeyCipher.ts`）

## 依赖
- `electron`（`safeStorage`）、`node:crypto`、`shared/siteProviders`、`shared/types`
