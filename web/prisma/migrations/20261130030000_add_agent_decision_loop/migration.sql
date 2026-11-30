-- 周运营决策计划：每个工作区一条，cron 到期后生成一次 AgentExecution。
CREATE TABLE "agent_decision_loops" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspace_id" UUID NOT NULL,
    "created_by" UUID NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "cadence" VARCHAR(20) NOT NULL DEFAULT 'weekly',
    "next_run_at" TIMESTAMPTZ(6) NOT NULL,
    "last_run_at" TIMESTAMPTZ(6),
    "last_execution_id" UUID,
    "last_error" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "agent_decision_loops_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "agent_decision_loops_workspace_id_key" UNIQUE ("workspace_id"),
    CONSTRAINT "agent_decision_loops_workspace_id_fkey"
      FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE
);

CREATE INDEX "agent_decision_loops_enabled_next_run_at_idx"
  ON "agent_decision_loops"("enabled", "next_run_at");
