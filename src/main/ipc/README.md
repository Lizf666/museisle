# ipc — 主进程 IPC 接口层

## 能力
- 注册渲染进程调用的所有 `museisle:*` Electron IPC 处理器
- 按业务域拆分账号/视图、代理/订阅、工作区（协调者/群聊/记忆/MCP/设置）注册入口
- 仅做参数校验与服务转发，不承载核心业务或直接文件读写

## 对外接口
- `registerIpcHandlers`：在主进程启动时一次性绑定全部 IPC 频道
- `IpcHandlerDependencies`：由 `src/main/index.ts` 注入各领域服务实例的上下文接口

## 依赖
- `shared/ipc`、`shared/types`
- `isolation`、`orchestrator`、`rooms`、`memory`、`mcp`、`store`（仅通过 `IpcHandlerDependencies` 注入）
