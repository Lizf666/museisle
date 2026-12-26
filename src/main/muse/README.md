# muse — Muse 站点适配层与错峰任务调度

## 能力
- 仅针对协作团队模式（`team`）Muse 页面挂载轻量化 DOM 适配脚本与 IPC 桥接
- 以随机错峰抖动（stagger）队列向指定 Muse 账号派发子任务并等待回复完成
- 独立空间（`standalone`）、Hark 与 Hey Momo 账号绝不经过本模块

## 对外接口
- `buildMuseSiteAdapterScript` / `parseMuseSessionState` / `parseMuseReplyResult`（`museSiteAdapter.ts`）：生成并解析站点适配脚本、页面健康状态与流式回复
- `StaggeredTaskScheduler`：排队错峰派发、取消与查询任务状态
- `MuseBridge`：主进程与 `museTeamPreload` 间的轻量协作桥

## 依赖
- `isolation/views/runtimeProvider`、`security/visibilityGuard`、`store`（均经构造参数注入）
