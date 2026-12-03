ALTER TABLE "deliverables"
    ADD COLUMN "reconcile_attempts" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "next_reconcile_at" TIMESTAMPTZ(6);

CREATE TABLE "deliverable_reconciliation_audit" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "deliverable_id" UUID NOT NULL,
    "task_id" VARCHAR(64) NOT NULL,
    "reason" VARCHAR(20) NOT NULL,
    "attempt" INTEGER NOT NULL,
    "result" VARCHAR(20) NOT NULL,
    "error_code" VARCHAR(50),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "deliverable_reconciliation_audit_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "deliverable_reconciliation_audit_workspace_id_created_at_idx" ON "deliverable_reconciliation_audit" ("workspace_id", "created_at");
CREATE INDEX "deliverable_reconciliation_audit_deliverable_id_created_at_idx" ON "deliverable_reconciliation_audit" ("deliverable_id", "created_at");

ALTER TABLE "deliverable_reconciliation_audit" ADD CONSTRAINT "deliverable_reconciliation_audit_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "deliverable_reconciliation_audit" ADD CONSTRAINT "deliverable_reconciliation_audit_deliverable_id_fkey" FOREIGN KEY ("deliverable_id") REFERENCES "deliverables"("id") ON DELETE CASCADE ON UPDATE CASCADE;
