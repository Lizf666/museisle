# orchestrator — 内置协调者与 LLM 客户端

## 能力
- 对接 OpenAI 兼容 `/chat/completions` 接口（支持流式输出、自定义 UA 与独立代理通道）
- 基于长期记忆、近期日记和团队 Muse 身份备注拆解需求，并通过工具调用错峰委派任务
- 所有工具返回结果均经主进程可见性空气墙过滤，仅暴露协作团队 Muse

## 对外接口
- `OrchestratorEngine`：处理用户高层目标、管理工具循环、流式事件推送与取消运行
- `OpenAICompatibleClient`：测试连接与执行流式/非流式模型推理
- `MuseTaskDispatcherPort`：任务派发器抽象接口

## 依赖
- `security/visibilityGuard`、`https-proxy-agent`、`socks-proxy-agent`
- `memory`、`store`、`muse`（仅接口类型，由 `index.ts` 注入实例）
