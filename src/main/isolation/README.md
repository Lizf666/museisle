# isolation — 账号隔离、代理核心与订阅管理

## 能力
- `views/`：独立 `persist:muse-*` 分区视图生命周期、设备指纹脚本注入、OAuth/权限守卫与 Fail-Closed 门禁
- `proxy/`：本地代理桥接、内置 Mihomo 核心生命周期、物理网卡 TUN 绕过、出口验真与送中检测
- `subscription/`：Clash YAML / 节点 URI / `.ovpn` 解析、批量探活导入与代理池一键刷新同步

## 对外接口
- `ElectronIsolatedRuntime`（`views/accountRuntime.ts`）：视图激活、排布、网络体检、故障切换与账号隔离恢复
- `MihomoCore` / `LocalProxyBridge`（`proxy/`）：代理隧道与本地桥接生命周期
- `SubscriptionService`（`subscription/subscriptionService.ts`）：订阅预览、批量检测、导入与池刷新

## 依赖
- `shared`（`siteProviders`、`proxyPool`、`deviceProfiles`、`geoProfiles`、`nodeError`）
- `store`、`security`（经 `index.ts` 注入；严禁回退本机直连破坏断网保护）
