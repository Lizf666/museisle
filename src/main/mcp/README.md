# mcp — 本地 MCP 服务器与审批门禁

## 能力
- 在本机 `127.0.0.1` 回环地址提供 Streamable HTTP 的 MCP 工具服务
- 外部客户端敏感派发操作先经用户审批（`ApprovalGate`），独立空间账号彻底不可见
- 提供 `stdioBridge` 供仅支持 stdio 的外部 AI 客户端连接

## 对外接口
- `MuseIsleMcpServer`：启动、停止、重建配置与查询服务状态
- `ApprovalGate`：创建审批请求、等待并提交用户决定

## 依赖
- `@modelcontextprotocol/sdk`、`security/visibilityGuard`
- `orchestrator`、`memory`、`isolation`、`store`（仅类型，由 `index.ts` 注入实例）
