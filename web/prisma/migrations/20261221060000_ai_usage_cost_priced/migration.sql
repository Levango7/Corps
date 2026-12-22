-- 未知模型不再按 DeepSeek 费率估值：成本归因增加 priced / unpriced 标记。
-- 历史未知模型行的 cost 来自旧回退估值，改为 0 并标记 unpriced。
ALTER TABLE "ai_usage_logs"
  ADD COLUMN IF NOT EXISTS "cost_priced" BOOLEAN NOT NULL DEFAULT true;

UPDATE "ai_usage_logs"
SET "cost_priced" = false, "cost" = 0
WHERE "model" NOT IN ('deepseek-chat', 'deepseek-reasoner');
