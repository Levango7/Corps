import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  runWithWorkspace: vi.fn(),
  runWithAuthOpTx: vi.fn(),
  findExecution: vi.fn(),
  createExecution: vi.fn(),
  updateExecution: vi.fn(),
  deleteExecution: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  runWithWorkspace: mocks.runWithWorkspace,
  runWithAuthOpTx: mocks.runWithAuthOpTx,
}));

import {
  acquireExecutionClaim,
  ExecutionClaimBusyError,
  ExecutionClaimOwnedByOtherError,
  finalizeExecutionClaim,
  releaseExecutionClaim,
} from "@/lib/ai/execution/claim";

const now = new Date("2026-12-02T02:00:00.000Z");
const tx = {
  agentExecution: {
    findUnique: mocks.findExecution,
    findFirst: mocks.findExecution,
    create: mocks.createExecution,
    updateMany: mocks.updateExecution,
    deleteMany: mocks.deleteExecution,
  },
};

const baseInput = {
  wid: "wid-1",
  userId: "user-1",
  delegationId: "delegation-1",
  input: "决策委托",
  sources: [] as never,
  now,
};

function planningRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "execution-1",
    workspaceId: "wid-1",
    delegationId: "delegation-1",
    actorId: "user-1",
    status: "planning",
    leaseUntil: new Date(now.getTime() + 60_000),
    updatedAt: now,
    plan: { summary: "", reasoning: "", actions: [] },
    sources: [],
    ...overrides,
  };
}

describe("generic execution claim", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.runWithWorkspace.mockImplementation(async (_wid, fn) => fn(tx));
    mocks.runWithAuthOpTx.mockImplementation(async (_tx, _op, fn) => fn(_tx));
    mocks.findExecution.mockResolvedValue(null);
    mocks.createExecution.mockImplementation(async ({ data }) => ({ id: "execution-1", ...data }));
    mocks.updateExecution.mockResolvedValue({ count: 1 });
    mocks.deleteExecution.mockResolvedValue({ count: 1 });
  });

  it("模型调用前创建 planning 占位并返回租约", async () => {
    const acquired = await acquireExecutionClaim(baseInput);
    expect(acquired.kind).toBe("claimed");
    if (acquired.kind === "claimed") {
      expect(acquired.claim.id).toBe("execution-1");
      expect(acquired.claim.leaseUntil.getTime()).toBeGreaterThan(now.getTime());
    }
    expect(mocks.createExecution.mock.calls[0]![0].data).toMatchObject({
      status: "planning",
      actorId: "user-1",
      delegationId: "delegation-1",
    });
  });

  it("同 actor 的已完成记录直接返回，不进入模型", async () => {
    mocks.createExecution.mockRejectedValue({ code: "P2002" });
    mocks.findExecution.mockResolvedValue(planningRow({ status: "done" }));
    await expect(acquireExecutionClaim(baseInput)).resolves.toMatchObject({ kind: "existing" });
  });

  it("其他成员持有 delegation 时拒绝", async () => {
    mocks.createExecution.mockRejectedValue({ code: "P2002" });
    mocks.findExecution.mockResolvedValue(planningRow({ actorId: "user-2", status: "done" }));
    await expect(acquireExecutionClaim(baseInput)).rejects.toBeInstanceOf(
      ExecutionClaimOwnedByOtherError,
    );
  });

  it("同 actor 的 fresh planning 占位返回忙碌", async () => {
    mocks.createExecution.mockRejectedValue({ code: "P2002" });
    mocks.findExecution.mockResolvedValue(planningRow());
    await expect(acquireExecutionClaim(baseInput)).rejects.toBeInstanceOf(ExecutionClaimBusyError);
  });

  it("stale planning 占位由同 actor 接管", async () => {
    const stale = planningRow({
      leaseUntil: new Date(now.getTime() - 31 * 60_000),
      updatedAt: new Date(now.getTime() - 31 * 60_000),
    });
    const claimed = planningRow({ leaseUntil: new Date(now.getTime() + 30 * 60_000) });
    mocks.createExecution.mockRejectedValue({ code: "P2002" });
    mocks.findExecution.mockResolvedValueOnce(stale).mockResolvedValueOnce(claimed);

    const acquired = await acquireExecutionClaim(baseInput);
    expect(acquired.kind).toBe("claimed");
    expect(mocks.updateExecution).toHaveBeenCalledWith({
      where: {
        id: "execution-1",
        workspaceId: "wid-1",
        status: "planning",
        actorId: "user-1",
        OR: [
          { leaseUntil: { lte: now } },
          {
            leaseUntil: null,
            updatedAt: { lt: new Date(now.getTime() - 30 * 60_000) },
          },
        ],
      },
      data: {
        lastError: null,
        input: "决策委托",
        sources: [],
        leaseUntil: new Date(now.getTime() + 30 * 60_000),
      },
    });
  });

  it("其他成员持有过期占位时拒绝接管", async () => {
    mocks.createExecution.mockRejectedValue({ code: "P2002" });
    mocks.findExecution.mockResolvedValue(
      planningRow({
        actorId: "user-2",
        leaseUntil: new Date(now.getTime() - 31 * 60_000),
        updatedAt: new Date(now.getTime() - 31 * 60_000),
      }),
    );

    await expect(acquireExecutionClaim(baseInput)).rejects.toBeInstanceOf(
      ExecutionClaimOwnedByOtherError,
    );
    expect(mocks.updateExecution).not.toHaveBeenCalled();
  });

  it("接管竞争失败时返回忙碌，不进入模型", async () => {
    const stale = planningRow({
      leaseUntil: new Date(now.getTime() - 31 * 60_000),
      updatedAt: new Date(now.getTime() - 31 * 60_000),
    });
    mocks.createExecution.mockRejectedValue({ code: "P2002" });
    mocks.findExecution.mockResolvedValue(stale);
    mocks.updateExecution.mockResolvedValue({ count: 0 });

    await expect(acquireExecutionClaim(baseInput)).rejects.toBeInstanceOf(ExecutionClaimBusyError);
  });

  it("无租约旧占位按 updatedAt 年龄接管", async () => {
    const stale = planningRow({
      leaseUntil: null,
      updatedAt: new Date(now.getTime() - 31 * 60_000),
    });
    const claimed = planningRow({ leaseUntil: new Date(now.getTime() + 30 * 60_000) });
    mocks.createExecution.mockRejectedValue({ code: "P2002" });
    mocks.findExecution.mockResolvedValueOnce(stale).mockResolvedValueOnce(claimed);

    const acquired = await acquireExecutionClaim(baseInput);
    expect(acquired.kind).toBe("claimed");
    expect(mocks.updateExecution.mock.calls[0]![0].where).toMatchObject({
      OR: expect.arrayContaining([{ leaseUntil: null, updatedAt: expect.any(Object) }]),
    });
  });

  it("P2002 后重读为空时重新抛出唯一键错误", async () => {
    const conflict = { code: "P2002" };
    mocks.createExecution.mockRejectedValue(conflict);
    mocks.findExecution.mockResolvedValue(null);

    await expect(acquireExecutionClaim(baseInput)).rejects.toBe(conflict);
  });

  it("finalize 只在租约仍有效时推进到 pending", async () => {
    const claim = { id: "execution-1", leaseUntil: new Date(now.getTime() + 60_000) };
    const finalRow = planningRow({ status: "pending" });
    mocks.findExecution.mockResolvedValue(finalRow);

    const row = await finalizeExecutionClaim({
      ...baseInput,
      claim,
      plan: { summary: "s", reasoning: "r", actions: [] },
      sources: [],
      inputTokens: 10,
      outputTokens: 5,
    });
    expect(row).toEqual(finalRow);
    expect(mocks.updateExecution).toHaveBeenCalledWith({
      where: {
        id: "execution-1",
        workspaceId: "wid-1",
        status: "planning",
        actorId: "user-1",
        leaseUntil: {
          gte: claim.leaseUntil,
          lt: new Date(claim.leaseUntil.getTime() + 1),
        },
      },
      data: {
        plan: { summary: "s", reasoning: "r", actions: [] },
        sources: [],
        inputTokens: 10,
        outputTokens: 5,
        status: "pending",
        nextAttemptAt: expect.any(Date),
        leaseUntil: null,
        lastError: null,
        attempts: 0,
      },
    });
    expect(mocks.findExecution).toHaveBeenCalledWith({
      where: { id: "execution-1", workspaceId: "wid-1" },
    });
  });

  it("finalize 遇到占位丢失时返回忙碌，不覆盖他人", async () => {
    mocks.updateExecution.mockResolvedValue({ count: 0 });
    await expect(
      finalizeExecutionClaim({
        ...baseInput,
        claim: { id: "execution-1", leaseUntil: new Date(now.getTime() + 60_000) },
        plan: { summary: "s", reasoning: "r", actions: [] },
        sources: [],
        inputTokens: 0,
        outputTokens: 0,
      }),
    ).rejects.toBeInstanceOf(ExecutionClaimBusyError);
  });

  it("release 只删除自己仍持有的占位", async () => {
    const claim = { id: "execution-1", leaseUntil: new Date(now.getTime() + 60_000) };
    await expect(releaseExecutionClaim({ ...baseInput, claim })).resolves.toBe(true);
    expect(mocks.deleteExecution).toHaveBeenCalledWith({
      where: {
        id: "execution-1",
        workspaceId: "wid-1",
        status: "planning",
        actorId: "user-1",
        leaseUntil: {
          gte: claim.leaseUntil,
          lt: new Date(claim.leaseUntil.getTime() + 1),
        },
      },
    });
    mocks.deleteExecution.mockResolvedValue({ count: 0 });
    await expect(releaseExecutionClaim({ ...baseInput, claim })).resolves.toBe(false);
  });
});
