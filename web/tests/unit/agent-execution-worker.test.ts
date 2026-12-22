import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  claim: vi.fn(),
  complete: vi.fn(),
  fail: vi.fn(),
  execute: vi.fn(),
  track: vi.fn(),
  activate: vi.fn(),
}));

vi.mock("@/lib/ai/execution/store", () => ({
  claimNextAgentExecution: mocks.claim,
  completeAgentExecution: mocks.complete,
  failAgentExecution: mocks.fail,
  AGENT_EXECUTION_MAX_ATTEMPTS: 5,
}));
vi.mock("@/lib/ai/executor", () => ({ executeAiActionsStrict: mocks.execute }));
vi.mock("@/lib/analytics-server", () => ({ trackServerEvent: mocks.track }));
vi.mock("@/lib/analytics-activation", () => ({
  trackFirstExecutionActivation: mocks.activate,
}));

import { processAgentExecutionBatch } from "@/lib/ai/execution/worker";

const row = {
  id: "execution-1",
  delegationId: "delegation-1",
  workspaceId: "wid-1",
  actorId: "user-1",
  status: "processing",
  attempts: 0,
  leaseUntil: new Date("2026-01-01T00:00:00Z"),
  plan: { actions: [{ type: "createTask", title: "跟进" }] },
};

describe("decision execution worker", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.claim.mockResolvedValue(null);
    mocks.complete.mockResolvedValue(1);
    mocks.fail.mockResolvedValue(1);
    mocks.execute.mockResolvedValue([{ success: true, result: { id: "task-1" } }]);
    mocks.track.mockResolvedValue(undefined);
    mocks.activate.mockResolvedValue(false);
  });

  it("原子执行成功后保存真实结果并终态完成", async () => {
    mocks.claim.mockResolvedValueOnce(row).mockResolvedValueOnce(null);
    const stats = await processAgentExecutionBatch(5);
    expect(mocks.execute).toHaveBeenCalledWith("wid-1", "user-1", row.plan.actions, {
      executionId: "execution-1",
      leaseUntil: row.leaseUntil,
    });
    expect(mocks.complete).toHaveBeenCalledWith(
      "execution-1",
      row.leaseUntil,
      expect.objectContaining({ actions: expect.any(Array) }),
    );
    expect(stats).toEqual({ claimed: 1, completed: 1, failed: 0, deadLetter: 0 });
    expect(mocks.track).toHaveBeenCalledWith({
      userId: "user-1",
      workspaceId: "wid-1",
      name: "decision_execution_done",
      props: { executionId: "execution-1", actionCount: 1 },
    });
    expect(mocks.activate).toHaveBeenCalledWith({
      workspaceId: "wid-1",
      userId: "user-1",
      executionId: "execution-1",
      delegationId: "delegation-1",
    });
  });

  it("执行器抛错进入退避，第 5 次连续失败进入 dead letter", async () => {
    mocks.claim.mockResolvedValueOnce({ ...row, attempts: 4 }).mockResolvedValueOnce(null);
    mocks.execute.mockRejectedValue(new Error("database unavailable"));
    const stats = await processAgentExecutionBatch(1);
    expect(mocks.fail).toHaveBeenCalledWith(
      expect.objectContaining({ attempts: 4 }),
      expect.any(Error),
    );
    expect(stats).toEqual({ claimed: 1, completed: 0, failed: 1, deadLetter: 1 });
    expect(mocks.complete).not.toHaveBeenCalled();
    expect(mocks.track).toHaveBeenCalledWith({
      userId: "user-1",
      workspaceId: "wid-1",
      name: "decision_execution_failed",
      props: { executionId: "execution-1", attempts: 5 },
    });
  });

  it("终态条件更新落败（租约被接管）不调用 fail，避免重复执行", async () => {
    mocks.claim.mockResolvedValueOnce(row).mockResolvedValueOnce(null);
    mocks.complete.mockResolvedValue(0);
    const stats = await processAgentExecutionBatch(1);
    expect(mocks.complete).toHaveBeenCalledTimes(1);
    expect(mocks.fail).not.toHaveBeenCalled();
    expect(stats).toEqual({ claimed: 1, completed: 0, failed: 0, deadLetter: 0 });
  });

  it("业务已提交但终态回写抛错：重试一次，仍不退回 pending", async () => {
    mocks.claim.mockResolvedValueOnce(row).mockResolvedValueOnce(null);
    mocks.complete.mockRejectedValueOnce(new Error("db temporarily down")).mockResolvedValueOnce(1);
    const stats = await processAgentExecutionBatch(1);
    expect(mocks.complete).toHaveBeenCalledTimes(2);
    expect(mocks.fail).not.toHaveBeenCalled();
    expect(stats).toEqual({ claimed: 1, completed: 1, failed: 0, deadLetter: 0 });
  });
});
