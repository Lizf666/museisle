# rooms — 多 Muse 协作群聊引擎

## 能力
- 支持「协调者领衔」与「手动 `@` 点名」两种多 Muse 协作群聊模式
- 解析群聊消息中的 `@成员` 并通过错峰调度器并发派发，自动汇总结果并写入群聊流与日记
- 仅允许协作团队（`team`）Muse 加入，切换为独立空间时自动移出成员列表

## 对外接口
- `RoomEngine`：发送群聊消息、处理 `@` 路由与广播群聊消息更新

## 依赖
- `security/visibilityGuard`、`shared/types`
- `store`、`orchestrator`、`muse`、`memory`（仅接口类型，由 `index.ts` 注入）
