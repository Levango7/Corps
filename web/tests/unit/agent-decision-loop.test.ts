import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  runWithWorkspace: vi.fn(),
  runWithAuthOp: vi.fn(),
  runWithAuthOpTx: vi.fn(),
  withUsage: vi.fn(),
  suggest: vi.fn(),
  assertMembers: vi.fn(),
  resolveRecipients: vi.fn(),
  findExecution: vi.fn(),
  createExecution: vi.fn(),
  updateExecution: vi.fn(),
  deleteExecution: vi.fn(),
  findLoop: vi.fn(),
  findManyLoops: vi.fn(),
  updateManyLoops: vi.fn(),
  updateLoop: vi.fn(),
  upsertLoop: vi.fn(),
  findMembers: vi.fn(),
  findMember: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  runWithWorkspace: mocks.runWithWorkspace,
  runWithAuthOp: mocks.runWithAuthOp,
  runWithAuthOpTx: mocks.runWithAuthOpTx,
}));
vi.mock("@/lib/ai/usage-middleware", () => ({ withUsageTracking: mocks.withUsage }));
vi.mock("@/lib/ai/orchestrator", () => ({ suggestOrchestrationWithUsage: mocks.suggest }));
vi.mock("@/lib/ai/execution/plan", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/execution/plan")>()),
  assertExecutionMembers: mocks.assertMembers,
  resolveExecutionRecipients: mocks.resolveRecipients,
}));

import {
  createWeeklyDecisionExecution,
  DecisionLoopError,
  defaultWeeklyRunAt,
  getDecisionLoop,
  runDueDecisionLoops,
  upsertDecisionLoop,
  WEEKLY_DECISION_INPUT,
  weeklyDelegationId,
} from "@/lib/ai/execution/decision-loop";

const now = new Date("2026-12-01T02:00:00.000Z");
const tx = {
  agentExecution: {
    findUnique: mocks.findExecution,
    create: mocks.createExecution,
    updateMany: mocks.updateExecution,
    deleteMany: mocks.deleteExecution,
  },
  agentDecisionLoop: {
    findUnique: mocks.findLoop,
    findMany: mocks.findManyLoops,
    updateMany: mocks.updateManyLoops,
    update: mocks.updateLoop,
    upsert: mocks.upsertLoop,
  },
  member: { findMany: mocks.findMembers, findFirst: mocks.findMember },
};

const plan = {
  summary: "本周运营决策",
  reasoning: "处理逾期任务",
  actions: [
    { type: "createDocument", title: "本周运营决策", markdown: "# 本周运营决策" },
    {
      type: "createTask",
      title: "处理阻塞任务",
      description: "本周内完成",
      priority: "high",
      assigneeId: "member-1",
    },
  ],
};

function setupBaseMocks() {
  mocks.runWithWorkspace.mockImplementation(async (_wid, fn) => fn(tx));
  mocks.runWithAuthOp.mockImplementation(async (_op, fn) => fn(tx));
  mocks.runWithAuthOpTx.mockImplementation(async (_tx, _op, fn) => fn(_tx));
  mocks.withUsage.mockImplementation(async (_params, fn) => (await fn()).result);
  mocks.suggest.mockResolvedValue({
    plan,
    usage: { inputTokens: 120, outputTokens: 60 },
  });
  mocks.assertMembers.mockResolvedValue(undefined);
  mocks.resolveRecipients.mockImplementation(async (_tx, _wid, actions) => actions);
  mocks.findExecution.mockResolvedValue(null);
  mocks.createExecution.mockImplementation(async ({ data }) => ({
    id: "execution-1",
    updatedAt: now,
    ...data,
  }));
  mocks.updateExecution.mockResolvedValue({ count: 1 });
  mocks.deleteExecution.mockResolvedValue({ count: 1 });
  mocks.findMembers.mockResolvedValue([{ userId: "member-1" }]);
  mocks.findMember.mockResolvedValue({ role: "member" });
}

describe("weekly decision loop service", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    setupBaseMocks();
  });

  it("ISO 周幂等键和周调度默认值稳定", () => {
    expect(weeklyDelegationId(now)).toBe("weekly-2026-11-30");
    const next = defaultWeeklyRunAt(now);
    expect(next.getUTCDay()).toBe(1);
    expect(next.getUTCHours()).toBe(1);
    expect(next.getTime()).toBeGreaterThan(now.getTime());
  });

  it("读取和新建周计划，默认使用下一个未来周期", async () => {
    const existing = { id: "loop-1", enabled: true };
    mocks.findLoop.mockResolvedValue(existing);
    await expect(getDecisionLoop("wid-1", "user-1")).resolves.toEqual(existing);
    expect(mocks.findLoop).toHaveBeenCalledWith({ where: { workspaceId: "wid-1" } });

    mocks.findLoop.mockResolvedValue(null);
    mocks.upsertLoop.mockImplementation(async ({ create }) => ({ id: "loop-new", ...create }));
    const created = await upsertDecisionLoop("wid-1", "user-1", { enabled: true });
    expect(created.id).toBe("loop-new");
    expect(mocks.upsertLoop.mock.calls[0]![0].create).toMatchObject({
      workspaceId: "wid-1",
      createdBy: "user-1",
      enabled: true,
      cadence: "weekly",
    });
    expect(mocks.upsertLoop.mock.calls[0]![0].create.nextRunAt.getTime()).toBeGreaterThan(
      Date.now(),
    );
  });

  it("过去时间不能作为下一次运行时间", async () => {
    await expect(
      upsertDecisionLoop("wid-1", "user-1", {
        enabled: true,
        nextRunAt: "2020-01-01T00:00:00.000Z",
      }),
    ).rejects.toMatchObject({ name: "DecisionLoopError", status: 400 });
    expect(mocks.upsertLoop).not.toHaveBeenCalled();
  });

  it("先生成 planning 占位，再写回受限计划与 token", async () => {
    const finalRow = { id: "execution-1", status: "pending", actorId: "user-1" };
    mocks.findExecution.mockResolvedValue(finalRow);

    const result = await createWeeklyDecisionExecution("wid-1", "user-1", now);

    expect(mocks.suggest).toHaveBeenCalledWith("wid-1", "user-1", WEEKLY_DECISION_INPUT, {
      mode: "execution",
    });
    expect(mocks.createExecution).toHaveBeenCalledTimes(1);
    expect(mocks.createExecution.mock.calls[0]![0].data).toMatchObject({
      delegationId: "weekly-2026-11-30",
      actorId: "user-1",
      status: "planning",
      sources: [],
    });
    expect(mocks.createExecution.mock.calls[0]![0].data.plan.actions).toEqual([]);
    expect(mocks.updateExecution).toHaveBeenCalledTimes(1);
    const update = mocks.updateExecution.mock.calls[0]![0];
    expect(update.where).toMatchObject({
      id: "execution-1",
      status: "planning",
      actorId: "user-1",
      updatedAt: { gte: now, lt: new Date(now.getTime() + 1) },
    });
    expect(update.data).toMatchObject({
      inputTokens: 120,
      outputTokens: 60,
      status: "pending",
      sources: [],
    });
    expect(update.data.plan.actions).toHaveLength(3);
    expect(result).toEqual(finalRow);
  });

  it("同一周同一发起人重放直接返回原记录，不再调用模型", async () => {
    mocks.createExecution.mockRejectedValue({ code: "P2002" });
    mocks.findExecution.mockResolvedValue({
      id: "execution-existing",
      actorId: "user-1",
      status: "done",
    });
    const result = await createWeeklyDecisionExecution("wid-1", "user-1", now);
    expect(result.id).toBe("execution-existing");
    expect(mocks.suggest).not.toHaveBeenCalled();
    expect(mocks.updateExecution).not.toHaveBeenCalled();
  });

  it("计划创建者被降级后不能再生成执行", async () => {
    mocks.findMember.mockResolvedValue({ role: "viewer" });
    await expect(createWeeklyDecisionExecution("wid-1", "user-1", now)).rejects.toMatchObject({
      name: "DecisionLoopError",
      status: 403,
    });
    expect(mocks.suggest).not.toHaveBeenCalled();
  });

  it("同周已有生成中的占位时返回 409，不再调用模型", async () => {
    mocks.createExecution.mockRejectedValue({ code: "P2002" });
    mocks.findExecution.mockResolvedValue({
      id: "execution-planning",
      actorId: "user-1",
      status: "planning",
      updatedAt: new Date(now.getTime() - 1000),
    });

    await expect(createWeeklyDecisionExecution("wid-1", "user-1", now)).rejects.toMatchObject({
      name: "DecisionLoopBusyError",
      status: 409,
    });
    expect(mocks.suggest).not.toHaveBeenCalled();
    expect(mocks.updateExecution).not.toHaveBeenCalled();
    expect(mocks.deleteExecution).not.toHaveBeenCalled();
  });

  it("stale planning 占位可由下一次运行接管（含所有权转移）", async () => {
    mocks.createExecution.mockRejectedValue({ code: "P2002" });
    const stale = {
      id: "execution-1",
      actorId: "user-2",
      status: "planning",
      updatedAt: new Date(now.getTime() - 11 * 60 * 1000),
    };
    const claimed = { ...stale, actorId: "user-1", updatedAt: now };
    const final = { id: "execution-1", status: "pending" };
    mocks.findExecution
      .mockResolvedValueOnce(stale)
      .mockResolvedValueOnce(claimed)
      .mockResolvedValueOnce(final);
    mocks.updateExecution.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 1 });

    const result = await createWeeklyDecisionExecution("wid-1", "user-1", now);

    expect(result).toEqual(final);
    expect(mocks.suggest).toHaveBeenCalledTimes(1);
    expect(mocks.updateExecution).toHaveBeenCalledTimes(2);
    expect(mocks.updateExecution.mock.calls[0]![0].where).toMatchObject({
      id: "execution-1",
      status: "planning",
      updatedAt: {
        gte: stale.updatedAt,
        lt: new Date(stale.updatedAt.getTime() + 1),
      },
    });
    expect(mocks.updateExecution.mock.calls[0]![0].data).toMatchObject({ actorId: "user-1" });
    expect(mocks.deleteExecution).not.toHaveBeenCalled();
  });

  it("同一周其他成员不能读取/覆盖已有决策", async () => {
    mocks.createExecution.mockRejectedValue({ code: "P2002" });
    mocks.findExecution.mockResolvedValue({
      id: "execution-existing",
      actorId: "user-2",
      status: "done",
    });
    await expect(createWeeklyDecisionExecution("wid-1", "user-1", now)).rejects.toMatchObject({
      name: "DecisionLoopError",
      status: 409,
    });
    expect(mocks.suggest).not.toHaveBeenCalled();
  });

  it("模型无有效计划时释放占位并留下 dead_letter", async () => {
    mocks.suggest.mockResolvedValue({ plan: null });
    await expect(createWeeklyDecisionExecution("wid-1", "user-1", now)).rejects.toBeInstanceOf(
      DecisionLoopError,
    );
    expect(mocks.createExecution).toHaveBeenCalledTimes(2);
    expect(mocks.createExecution.mock.calls[0]![0].data).toMatchObject({
      status: "planning",
      delegationId: "weekly-2026-11-30",
    });
    expect(mocks.createExecution.mock.calls[1]![0].data).toMatchObject({
      status: "dead_letter",
      delegationId: expect.stringMatching(/^weekly-2026-11-30-failed-\d+$/),
    });
    expect(mocks.deleteExecution).toHaveBeenCalledTimes(1);
    expect(mocks.deleteExecution.mock.calls[0]![0].where).toMatchObject({
      id: "execution-1",
      status: "planning",
      actorId: "user-1",
    });
  });

  it("到期计划只认领一次并推进到下一个未来周期", async () => {
    const dueAt = new Date("2026-11-24T01:00:00.000Z");
    mocks.findManyLoops.mockResolvedValue([
      {
        id: "loop-1",
        workspaceId: "wid-1",
        createdBy: "user-1",
        nextRunAt: dueAt,
      },
    ]);
    mocks.updateManyLoops.mockResolvedValue({ count: 1 });
    mocks.updateLoop.mockResolvedValue({});
    mocks.findExecution.mockResolvedValue({ id: "execution-1", status: "pending" });

    const stats = await runDueDecisionLoops(now);
    expect(stats).toEqual({ due: 1, generated: 1, failed: 0 });
    expect(mocks.updateManyLoops).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "loop-1", nextRunAt: { lte: now } }),
      }),
    );
    const nextRunAt = mocks.updateManyLoops.mock.calls[0]![0].data.nextRunAt as Date;
    expect(nextRunAt.getTime()).toBeGreaterThan(now.getTime());
    expect(mocks.updateLoop).toHaveBeenCalledWith({
      where: { id: "loop-1" },
      data: { lastExecutionId: "execution-1", lastError: null },
    });
  });

  it("计划失败时留 dead_letter、写回错误并推进周期", async () => {
    mocks.findManyLoops.mockResolvedValue([
      {
        id: "loop-1",
        workspaceId: "wid-1",
        createdBy: "user-1",
        nextRunAt: new Date("2026-11-24T01:00:00.000Z"),
      },
    ]);
    mocks.updateManyLoops.mockResolvedValue({ count: 1 });
    mocks.updateLoop.mockResolvedValue({});
    mocks.suggest.mockResolvedValue({ plan: null });

    const stats = await runDueDecisionLoops(now);
    expect(stats).toEqual({ due: 1, generated: 0, failed: 1 });
    expect(mocks.createExecution.mock.calls[0]![0].data).toMatchObject({
      status: "planning",
      delegationId: "weekly-2026-11-30",
    });
    expect(mocks.createExecution.mock.calls[1]![0].data).toMatchObject({
      status: "dead_letter",
      delegationId: expect.stringMatching(/^weekly-2026-11-30-failed-\d+$/),
    });
    expect(mocks.updateLoop).toHaveBeenCalledWith({
      where: { id: "loop-1" },
      data: { lastError: expect.stringContaining("plan") },
    });
    expect(mocks.updateManyLoops.mock.calls[0]![0].data.nextRunAt.getTime()).toBeGreaterThan(
      now.getTime(),
    );
  });

  it("cron 遇到同周生成占位时不计失败、不写 dead_letter", async () => {
    mocks.findManyLoops.mockResolvedValue([
      {
        id: "loop-1",
        workspaceId: "wid-1",
        createdBy: "user-1",
        nextRunAt: new Date("2026-11-24T01:00:00.000Z"),
      },
    ]);
    mocks.updateManyLoops.mockResolvedValue({ count: 1 });
    mocks.createExecution.mockRejectedValue({ code: "P2002" });
    mocks.findExecution.mockResolvedValue({
      id: "execution-planning",
      actorId: "user-1",
      status: "planning",
      updatedAt: new Date(now.getTime() - 1000),
    });

    const stats = await runDueDecisionLoops(now);
    expect(stats).toEqual({ due: 1, generated: 0, failed: 0 });
    expect(mocks.suggest).not.toHaveBeenCalled();
    expect(mocks.createExecution).toHaveBeenCalledTimes(1);
    expect(mocks.updateLoop).not.toHaveBeenCalled();
  });

  it("认领失败或计划解析失败都不会生成第二次执行", async () => {
    mocks.findManyLoops.mockResolvedValue([
      {
        id: "loop-1",
        workspaceId: "wid-1",
        createdBy: "user-1",
        nextRunAt: new Date("2026-11-24T01:00:00.000Z"),
      },
    ]);
    mocks.updateManyLoops.mockResolvedValue({ count: 0 });
    const stats = await runDueDecisionLoops(now);
    expect(stats).toEqual({ due: 1, generated: 0, failed: 0 });
    expect(mocks.suggest).not.toHaveBeenCalled();
  });
});
