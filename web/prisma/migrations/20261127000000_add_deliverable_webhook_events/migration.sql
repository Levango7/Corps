CREATE TABLE "deliverable_webhook_events" (
    "workspace_id" UUID NOT NULL,
    "event_key" VARCHAR(200) NOT NULL,
    "deliverable_id" UUID NOT NULL,
    "task_id" VARCHAR(64) NOT NULL,
    "fingerprint" VARCHAR(64) NOT NULL,
    "status" VARCHAR(20) NOT NULL,
    "received_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "deliverable_webhook_events_pkey" PRIMARY KEY ("workspace_id", "event_key")
);

CREATE INDEX "deliverable_webhook_events_workspace_id_task_id_idx" ON "deliverable_webhook_events" ("workspace_id", "task_id");

ALTER TABLE "deliverable_webhook_events" ADD CONSTRAINT "deliverable_webhook_events_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "deliverable_webhook_events" ADD CONSTRAINT "deliverable_webhook_events_deliverable_id_fkey" FOREIGN KEY ("deliverable_id") REFERENCES "deliverables"("id") ON DELETE CASCADE ON UPDATE CASCADE;
