-- AI 执行方案（服务端持有的"用户确认态"，2026-12-02）
--
-- 存在理由：此前 POST /api/v1/ai/orchestrate 生成方案后只把 actions 回给客户端，
-- PATCH 再由客户端把 actions 传回来执行 ⇒ "用户确认"这一事实只存在于客户端，
-- 服务端既无法验证、也拿不到"这个方案被提议过"的记录。后果：
--   1. 客户端可提交服务端从未提议过的任意 actions（等于开了一个通用写 API）；
--   2. 无法回答"这批 AI 写入依据哪条决策做的"——AI 写入与决策记录之间没有可追溯连接。
--
-- 本表把"提议"变成服务端状态机：
--   proposed → executing（认领执行，条件 UPDATE 保证单次执行）→ executed / rejected
--   超过 expires_at 未确认 → expired
-- decisionId 可空：仅当方案动作全部是 createDecision（决策本身尚未产生）。
--
-- RLS：与 temporary_grants 同一做法——**建表即 ENABLE + FORCE + 策略**，
-- 这样即使全局激活脚本尚未在该库跑过，这张表也已经是引擎层受保护的，
-- 不会出现"新表先裸奔、等激活脚本补上"的时间窗。
-- 策略与 db/rls-activate.sql 的 p_ai_execution_plans_* 保持一致（激活脚本幂等重建）。

CREATE TABLE "ai_execution_plans" (
  "id" UUID PRIMARY KEY,
  "workspace_id" UUID NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "user_id" UUID NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "decision_id" UUID REFERENCES "decisions"("id") ON DELETE SET NULL,
  "status" VARCHAR(20) NOT NULL DEFAULT 'proposed',
  "actions" JSONB NOT NULL,
  "summary" VARCHAR(200),
  "reasoning" VARCHAR(1000),
  "result" JSONB,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "expires_at" TIMESTAMPTZ NOT NULL,
  "executed_at" TIMESTAMPTZ
);

CREATE INDEX "ai_execution_plans_workspace_id_status_idx"
  ON "ai_execution_plans"("workspace_id", "status");
CREATE INDEX "ai_execution_plans_user_id_created_at_idx"
  ON "ai_execution_plans"("user_id", "created_at");
CREATE INDEX "ai_execution_plans_decision_id_idx"
  ON "ai_execution_plans"("decision_id");

-- ─── RLS 策略 ───
ALTER TABLE "ai_execution_plans" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ai_execution_plans" FORCE  ROW LEVEL SECURITY;

DROP POLICY IF EXISTS p_ai_execution_plans_select ON "ai_execution_plans";
DROP POLICY IF EXISTS p_ai_execution_plans_insert ON "ai_execution_plans";
DROP POLICY IF EXISTS p_ai_execution_plans_update ON "ai_execution_plans";
DROP POLICY IF EXISTS p_ai_execution_plans_delete ON "ai_execution_plans";

CREATE POLICY p_ai_execution_plans_select ON "ai_execution_plans" FOR SELECT USING (
  workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid
);

CREATE POLICY p_ai_execution_plans_insert ON "ai_execution_plans" FOR INSERT WITH CHECK (
  workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid
);

CREATE POLICY p_ai_execution_plans_update ON "ai_execution_plans" FOR UPDATE
  USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

CREATE POLICY p_ai_execution_plans_delete ON "ai_execution_plans" FOR DELETE USING (
  workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid
);

-- 运行时角色 corps_app 的授权：与 db/rls-activate.sql 的 GRANT 段同一意图。
-- 这里显式补一次——ALTER DEFAULT PRIVILEGES 只覆盖"激活脚本执行之后"新建的表，
-- 而本表由 migrate deploy 创建，两者时序不保证，缺授权会让应用以 corps_app 连接时
-- 直接报 "permission denied for table ai_execution_plans"。
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'corps_app') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON "ai_execution_plans" TO corps_app';
  END IF;
END $$;
