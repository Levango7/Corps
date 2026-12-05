-- D3：执行台账人工纠偏日志。只追加，与任务更新同事务写入。
ALTER TABLE "agent_executions"
  ADD COLUMN IF NOT EXISTS "corrections" JSONB NOT NULL DEFAULT '[]'::jsonb;
