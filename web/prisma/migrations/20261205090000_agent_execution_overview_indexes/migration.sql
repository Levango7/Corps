-- 驾驶舱 8 周窗口索引（2026-12-05）
--
-- 背景：D2.1 把 overview 查询从「最近 N 条」改为
--   WHERE workspace_id = ? [AND actor_id = ?] AND created_at >= ?
--   ORDER BY created_at DESC LIMIT 500
-- 现有索引只有 (workspace_id, delegation_id) 唯一键、status/next_attempt_at 与
-- lease_until；窗口查询会按工作区扫描全部历史再排序。为 owner/admin 与普通成员
-- 两条访问路径各补一个覆盖索引：
--   · (workspace_id, created_at)          → owner/admin 全工作区窗口
--   · (workspace_id, actor_id, created_at) → 普通成员仅自己
-- CREATE INDEX（非 CONCURRENTLY）：Prisma 迁移在事务内执行，CONCURRENTLY 不可用；
-- agent_executions 是低写入审计表，短时写锁可接受。

CREATE INDEX IF NOT EXISTS "agent_executions_workspace_id_created_at_idx"
  ON "agent_executions" ("workspace_id", "created_at" DESC);

CREATE INDEX IF NOT EXISTS "agent_executions_workspace_id_actor_id_created_at_idx"
  ON "agent_executions" ("workspace_id", "actor_id", "created_at" DESC);
