import { runWithAuthOp, runWithWorkspace } from "@/lib/auth";
import { isTerminalDeliverableStatus, syncDeliverableFromLoom } from "@/lib/ai/deliverable-sync";
import { LoomUnavailableError } from "@/lib/ai/nexusloom";

export const DELIVERABLE_RECONCILE_DEFAULT_STALE_MS = 5 * 60 * 1000;
export const DELIVERABLE_RECONCILE_MIN_STALE_MS = 60 * 1000;
export const DELIVERABLE_RECONCILE_MAX_STALE_MS = 24 * 60 * 60 * 1000;
export const DELIVERABLE_RECONCILE_LEASE_MS = 2 * 60 * 1000;
export const DELIVERABLE_RECONCILE_MAX_ATTEMPTS = 5;

const ACTIVE_STATUSES = ["running", "queued"] as const;

export interface DeliverableReconcileStats {
  scanned: number;
  claimed: number;
  reconciled: number;
  active: number;
  retried: number;
  exhausted: number;
  skipped: number;
  auditFailed: number;
}

export interface DeliverableReconcileOptions {
  limit?: number;
  staleMs?: number;
  now?: Date;
}

export function normalizeDeliverableReconcileStaleMs(raw?: string): number {
  const parsed = Number.parseInt(raw ?? "", 10);
  if (!Number.isFinite(parsed)) return DELIVERABLE_RECONCILE_DEFAULT_STALE_MS;
  return Math.min(
    DELIVERABLE_RECONCILE_MAX_STALE_MS,
    Math.max(DELIVERABLE_RECONCILE_MIN_STALE_MS, parsed),
  );
}

export function deliverableReconcileBackoffMs(attempts: number): number {
  const n = Math.max(1, Math.min(attempts, DELIVERABLE_RECONCILE_MAX_ATTEMPTS));
  return Math.min(15 * 60 * 1000, 30 * 1000 * 2 ** (n - 1));
}

export function deliverableReconcileErrorCode(error: unknown): string {
  if (error instanceof LoomUnavailableError) {
    if (/HTTP 404\b/.test(error.message)) return "sidecar_task_not_found";
    if (/HTTP 5\d\d\b/.test(error.message)) return "sidecar_http_5xx";
    if (/HTTP 4\d\d\b/.test(error.message)) return "sidecar_http_4xx";
    if (/timeout|abort/i.test(error.message)) return "sidecar_timeout";
    return "sidecar_unavailable";
  }
  return "sync_failed";
}

function normalizeLimit(limit: number | undefined): number {
  if (!limit || !Number.isFinite(limit)) return 20;
  return Math.min(50, Math.max(1, Math.trunc(limit)));
}

export async function reconcileDeliverables(
  options: DeliverableReconcileOptions = {},
): Promise<DeliverableReconcileStats> {
  const now = options.now ?? new Date();
  const staleMs = Math.min(
    DELIVERABLE_RECONCILE_MAX_STALE_MS,
    Math.max(
      DELIVERABLE_RECONCILE_MIN_STALE_MS,
      options.staleMs ??
        normalizeDeliverableReconcileStaleMs(process.env.DELIVERABLE_RECONCILE_STALE_MS),
    ),
  );
  const limit = normalizeLimit(options.limit);
  const staleBefore = new Date(now.getTime() - staleMs);
  const stats: DeliverableReconcileStats = {
    scanned: 0,
    claimed: 0,
    reconciled: 0,
    active: 0,
    retried: 0,
    exhausted: 0,
    skipped: 0,
    auditFailed: 0,
  };

  const rows = await runWithAuthOp("cron", (tx) =>
    tx.deliverable.findMany({
      where: {
        status: { in: [...ACTIVE_STATUSES] },
        OR: [
          { nextReconcileAt: { lte: now } },
          { nextReconcileAt: null, updatedAt: { lt: staleBefore } },
        ],
      },
      orderBy: [{ updatedAt: "asc" }, { createdAt: "asc" }],
      take: limit,
      select: {
        id: true,
        workspaceId: true,
        taskId: true,
        title: true,
        pipeline: true,
        status: true,
        outputPath: true,
        outputSummary: true,
        approvalInstanceId: true,
        createdBy: true,
        reconcileAttempts: true,
      },
    }),
  );
  stats.scanned = rows.length;

  for (const row of rows) {
    const leaseUntil = new Date(now.getTime() + DELIVERABLE_RECONCILE_LEASE_MS);
    try {
      const claimed = await runWithWorkspace(
        row.workspaceId,
        (tx) =>
          tx.deliverable.updateMany({
            where: {
              id: row.id,
              workspaceId: row.workspaceId,
              status: { in: [...ACTIVE_STATUSES] },
              OR: [
                { nextReconcileAt: { lte: now } },
                { nextReconcileAt: null, updatedAt: { lt: staleBefore } },
              ],
            },
            data: { nextReconcileAt: leaseUntil },
          }),
        row.createdBy,
      );
      if (claimed.count !== 1) {
        stats.skipped += 1;
        continue;
      }
      stats.claimed += 1;
    } catch {
      stats.skipped += 1;
      console.error(`[deliverable-reconcile] claim failed id=${row.id} wid=${row.workspaceId}`);
      continue;
    }

    const reason = `stale_${row.status}`;
    try {
      const synced = await syncDeliverableFromLoom({
        wid: row.workspaceId,
        userId: row.createdBy,
        row,
        source: "reconcile",
      });
      const terminal = isTerminalDeliverableStatus(synced.status);
      const attempt = row.reconcileAttempts + 1;
      await runWithWorkspace(
        row.workspaceId,
        async (tx) => {
          await tx.deliverableReconciliationAudit.create({
            data: {
              workspaceId: row.workspaceId,
              deliverableId: row.id,
              taskId: row.taskId,
              reason,
              attempt,
              result: terminal ? "reconciled" : "active",
            },
          });
          await tx.deliverable.updateMany({
            where: { id: row.id, workspaceId: row.workspaceId },
            data: {
              reconcileAttempts: 0,
              nextReconcileAt: terminal ? null : new Date(now.getTime() + staleMs),
            },
          });
        },
        row.createdBy,
      );
      if (terminal) stats.reconciled += 1;
      else stats.active += 1;
    } catch (error) {
      const attempt = row.reconcileAttempts + 1;
      const exhausted = attempt >= DELIVERABLE_RECONCILE_MAX_ATTEMPTS;
      const errorCode = deliverableReconcileErrorCode(error);
      try {
        await runWithWorkspace(
          row.workspaceId,
          async (tx) => {
            await tx.deliverableReconciliationAudit.create({
              data: {
                workspaceId: row.workspaceId,
                deliverableId: row.id,
                taskId: row.taskId,
                reason,
                attempt,
                result: exhausted ? "exhausted" : "retry",
                errorCode,
              },
            });
            await tx.deliverable.updateMany({
              where: { id: row.id, workspaceId: row.workspaceId },
              data: {
                reconcileAttempts: attempt,
                nextReconcileAt: new Date(now.getTime() + deliverableReconcileBackoffMs(attempt)),
              },
            });
          },
          row.createdBy,
        );
        if (exhausted) stats.exhausted += 1;
        else stats.retried += 1;
        console.warn(
          `[deliverable-reconcile] ${exhausted ? "exhausted" : "retry"} ` +
            `id=${row.id} wid=${row.workspaceId} task=${row.taskId} ` +
            `attempt=${attempt} code=${errorCode}`,
        );
      } catch {
        stats.auditFailed += 1;
        console.error(
          `[deliverable-reconcile] audit failed id=${row.id} wid=${row.workspaceId} ` +
            `task=${row.taskId} attempt=${attempt} code=${errorCode}`,
        );
      }
    }
  }

  return stats;
}
