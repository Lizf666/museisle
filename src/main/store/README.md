# store — 本地持久化数据与加密凭据仓储

## 能力
- 以原子写入（`writeJsonAtomic`）与损坏备份（`readJsonFile`）维护账号、代理槽位、代理池、群聊、任务与全局设置
- 兼容旧版数据格式升级，集中合并 `AppSettings` 默认值与设备指纹生成工厂
- 通过 `SecretStore` 加密持久化代理密码、LLM API Key 与 MCP Token，接口层仅暴露脱敏标记

## 对外接口
- `AppStore`（`appStore.ts`）：统一数据读写门面（内部委托给各领域仓储模块）
- `SecretStore`（`secretStore.ts`）：按 key 读写与删除加密密钥

## 依赖
- `security`（加密与可见性规则）、`shared`（`types`、`proxyPool`、`deviceProfiles`、`geoProfiles`、`siteProviders`）
