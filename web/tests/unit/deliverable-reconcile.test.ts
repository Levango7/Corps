// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  updateMany: vi.fn(),
  auditCreate: vi.fn(),
  runWithAuthOp: vi.fn(),
  runWithWorkspace: vi.fn(),
  sync: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  runWithAuthOp: mocks.runWithAuthOp,
  runWithWorkspace: mocks.runWithWorkspace,
}));

vi.mock("@/lib/ai/deliverable-sync", () => ({
  syncDeliverableFromLoom: mocks.sync,
  isTerminalDeliverableStatus: (status: string) =>
    ["done", "completed", "failed", "error", "cancelled"].includes(status.toLowerCase()),
}));

import { LoomUnavailableError } from "@/lib/ai/nexusloom";
import {
  DELIVERABLE_RECONCILE_MAX_ATTEMPTS,
  deliverableReconcileBackoffMs,
  deliverableReconcileErrorCode,
  normalizeDeliverableReconcileStaleMs,
  reconcileDeliverables,
} from "@/lib/delivery/reconcile";

const now = new Date("2026-11-27T12:00:00.000Z");

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: "deliverable-1",
    workspaceId: "wid-1",
    taskId: "task-1",
    title: "测试交付",
    pipeline: "docgen",
    status: "running",
    outputPath: null,
    outputSummary: null,
    approvalInstanceId: null,
    createdBy: "user-1",
    reconcileAttempts: 0,
    ...overrides,
  };
}

describe("deliverable reconciliation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findMany.mockResolvedValue([row()]);
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.auditCreate.mockResolvedValue({});
    mocks.runWithAuthOp.mockImplementation(async (_op: string, fn: (tx: unknown) => unknown) =>
      fn({ deliverable: { findMany: mocks.findMany } }),
    );
    mocks.runWithWorkspace.mockImplementation(async (_wid: string, fn: (tx: unknown) => unknown) =>
      fn({
        deliverable: { updateMany: mocks.updateMany },
        deliverableReconciliationAudit: { create: mocks.auditCreate },
      }),
    );
    mocks.sync.mockResolvedValue({ status: "done" });
  });

  it("Webhook 丢失后由对账补偿为终态，并写完整审计", async () => {
    const stats = await reconcileDeliverables({ now, limit: 7, staleMs: 300_000 });

    expect(stats).toEqual({
      scanned: 1,
      claimed: 1,
      reconciled: 1,
      active: 0,
      retried: 0,
      exhausted: 0,
      skipped: 0,
      auditFailed: 0,
    });
    expect(mocks.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        take: 7,
        where: expect.objectContaining({ status: { in: ["running", "queued"] } }),
      }),
    );
    expect(mocks.sync).toHaveBeenCalledWith(
      expect.objectContaining({ wid: "wid-1", userId: "user-1", source: "reconcile" }),
    );
    expect(mocks.auditCreate).toHaveBeenCalledWith({
      data: {
        workspaceId: "wid-1",
        deliverableId: "deliverable-1",
        taskId: "task-1",
        reason: "stale_running",
        attempt: 1,
        result: "reconciled",
      },
    });
    expect(mocks.updateMany).toHaveBeenLastCalledWith({
      where: { id: "deliverable-1", workspaceId: "wid-1" },
      data: { reconcileAttempts: 0, nextReconcileAt: null },
    });
  });

  it("sidecar 连续 500 时按尝试次数退避，达到上限标记 exhausted", async () => {
    mocks.sync.mockRejectedValue(new LoomUnavailableError("HTTP 500 secret=do-not-persist"));

    const first = await reconcileDeliverables({ now });
    expect(first.retried).toBe(1);
    expect(mocks.auditCreate).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        attempt: 1,
        result: "retry",
        errorCode: "sidecar_http_5xx",
      }),
    });
    expect(mocks.updateMany).toHaveBeenLastCalledWith({
      where: { id: "deliverable-1", workspaceId: "wid-1" },
      data: {
        reconcileAttempts: 1,
        nextReconcileAt: new Date(now.getTime() + deliverableReconcileBackoffMs(1)),
      },
    });

    mocks.findMany.mockResolvedValue([
      row({ reconcileAttempts: DELIVERABLE_RECONCILE_MAX_ATTEMPTS - 1 }),
    ]);
    const last = await reconcileDeliverables({ now });
    expect(last.exhausted).toBe(1);
    expect(mocks.auditCreate).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        attempt: DELIVERABLE_RECONCILE_MAX_ATTEMPTS,
        result: "exhausted",
        errorCode: "sidecar_http_5xx",
      }),
    });
    expect(JSON.stringify(mocks.auditCreate.mock.calls)).not.toContain("do-not-persist");
  });

  it("sidecar 恢复后保留累计尝试数审计，并重置退避状态", async () => {
    mocks.findMany.mockResolvedValue([row({ status: "queued", reconcileAttempts: 2 })]);

    const stats = await reconcileDeliverables({ now });

    expect(stats.reconciled).toBe(1);
    expect(mocks.auditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        reason: "stale_queued",
        attempt: 3,
        result: "reconciled",
      }),
    });
    expect(mocks.updateMany).toHaveBeenLastCalledWith({
      where: { id: "deliverable-1", workspaceId: "wid-1" },
      data: { reconcileAttempts: 0, nextReconcileAt: null },
    });
  });

  it("重复扫描未抢到租约时不调用 sidecar，避免并发重复补偿", async () => {
    mocks.updateMany.mockResolvedValueOnce({ count: 0 });

    const stats = await reconcileDeliverables({ now });

    expect(stats.skipped).toBe(1);
    expect(mocks.sync).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it("两个工作区分别在自己的 RLS 上下文内认领和写审计", async () => {
    mocks.findMany.mockResolvedValue([
      row(),
      row({ id: "deliverable-2", workspaceId: "wid-2", taskId: "task-2", createdBy: "user-2" }),
    ]);

    const stats = await reconcileDeliverables({ now });

    expect(stats.reconciled).toBe(2);
    expect(mocks.runWithWorkspace.mock.calls.map(([wid]) => wid)).toEqual([
      "wid-1",
      "wid-1",
      "wid-2",
      "wid-2",
    ]);
    expect(mocks.auditCreate.mock.calls.map(([arg]) => arg.data.workspaceId)).toEqual([
      "wid-1",
      "wid-2",
    ]);
  });

  it("审计写入失败只记失败计数，不中断其余批次", async () => {
    mocks.auditCreate.mockRejectedValue(new Error("db unavailable"));

    const stats = await reconcileDeliverables({ now });

    expect(stats.auditFailed).toBe(1);
    expect(stats.reconciled).toBe(0);
  });

  it("阈值配置有上下界，错误码不泄露 sidecar 原文", () => {
    expect(normalizeDeliverableReconcileStaleMs(undefined)).toBe(300_000);
    expect(normalizeDeliverableReconcileStaleMs("1")).toBe(60_000);
    expect(normalizeDeliverableReconcileStaleMs(String(99_000_000))).toBe(24 * 60 * 60 * 1000);
    expect(deliverableReconcileBackoffMs(1)).toBe(30_000);
    expect(deliverableReconcileBackoffMs(99)).toBe(480_000);
    expect(deliverableReconcileErrorCode(new LoomUnavailableError("HTTP 404 token=secret"))).toBe(
      "sidecar_task_not_found",
    );
  });
});
