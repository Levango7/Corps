-- AI 原生决策执行委托：幂等、可恢复、可审计的确定性执行记录。
CREATE TABLE "agent_executions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspace_id" UUID NOT NULL,
    "delegation_id" VARCHAR(128) NOT NULL,
    "actor_id" UUID NOT NULL,
    "input" TEXT NOT NULL,
    "plan" JSONB NOT NULL,
    "results" JSONB,
    "status" VARCHAR(20) NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lease_until" TIMESTAMPTZ(6),
    "last_error" TEXT,
    "input_tokens" INTEGER NOT NULL DEFAULT 0,
    "output_tokens" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "finished_at" TIMESTAMPTZ(6),
    CONSTRAINT "agent_executions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "agent_executions_workspace_id_fkey"
      FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE,
    CONSTRAINT "agent_executions_status_check"
      CHECK ("status" IN ('pending', 'processing', 'done', 'dead_letter', 'rolled_back'))
);

CREATE UNIQUE INDEX "agent_executions_workspace_id_delegation_id_key"
  ON "agent_executions"("workspace_id", "delegation_id");
CREATE INDEX "agent_executions_status_next_attempt_at_idx"
  ON "agent_executions"("status", "next_attempt_at");
CREATE INDEX "agent_executions_lease_until_idx"
  ON "agent_executions"("lease_until");
