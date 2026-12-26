# memory — 本地长期记忆与每日日记

## 能力
- 读写本地明文 `MEMORY.md`、按日切分的 `diaries/YYYY-MM-DD.md` 与团队 Muse 滚动档案
- 提供基于分词与加权的全文检索（`memorySearch`）与每日协作摘要生成（`diarySummarizer`）
- 严格仅记录协作团队（`team`）Muse 账号，不采集独立空间及非协作平台数据

## 对外接口
- `MemoryStore`：读写核心记忆、日记、Muse 档案、执行检索与按账号清理历史

## 依赖
- `node:fs/promises`、`shared/types`、`security/visibilityGuard`
- `orchestrator/openaiClient`（仅可选摘要调用接口）
