-- 周运营决策循环的模型生成阶段占位：agent_executions.status 允许 planning。
-- 该状态不会被 worker 认领（worker 只处理 pending / 过期 processing）。
ALTER TABLE "agent_executions" DROP CONSTRAINT "agent_executions_status_check";
ALTER TABLE "agent_executions" ADD CONSTRAINT "agent_executions_status_check"
  CHECK ("status" IN ('pending', 'planning', 'processing', 'done', 'dead_letter', 'rolled_back'));
