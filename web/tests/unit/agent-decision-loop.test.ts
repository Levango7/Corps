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
  loadFollowUp: vi.fn(),
  loadFollowUpDetails: vi.fn(),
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
vi.mock("@/lib/ai/execution/follow-up", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/execution/follow-up")>()),
  loadWeeklyFollowUp: mocks.loadFollowUp,
  loadWeeklyFollowUpDetails: mocks.loadFollowUpDetails,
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
import { EXECUTION_MAX_OUTPUT_TOKENS } from "@/lib/ai/execution/plan";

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
  // 默认 0：cron 每次先清理过期 planning 占位；测试不把它当成本周释放。
  mocks.deleteExecution.mockResolvedValue({ count: 0 });
  mocks.findMembers.mockResolvedValue([{ userId: "member-1" }]);
  mocks.findMember.mockResolvedValue({ role: "member" });
  mocks.loadFollowUp.mockResolvedValue("## 上次决策回访（系统生成）\n\n- 回访测试：上周任务 1 个");
  mocks.loadFollowUpDetails.mockResolvedValue({
    markdown: "## 上次决策回访（系统生成）\n\n- 回访测试：上周任务 1 个",
    week: "weekly-2026-11-23",
    hit: true,
  });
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

    expect(mocks.loadFollowUpDetails).toHaveBeenCalledWith("wid-1", "user-1", "member", now);
    expect(mocks.suggest).toHaveBeenCalledWith("wid-1", "user-1", WEEKLY_DECISION_INPUT, {
      mode: "execution",
      followUpMarkdown: expect.stringContaining("## 上次决策回访"),
    });
    expect(mocks.createExecution).toHaveBeenCalledTimes(1);
    expect(mocks.createExecution.mock.calls[0]![0].data).toMatchObject({
      delegationId: "weekly-2026-11-30",
      actorId: "user-1",
      status: "planning",
      sources: [],
    });
    expect(mocks.createExecution.mock.calls[0]![0].data.plan.actions).toEqual([]);
    const lease = mocks.createExecution.mock.calls[0]![0].data.leaseUntil as Date;
    expect(lease).toBeInstanceOf(Date);
    expect(lease.getTime()).toBeGreaterThan(now.getTime());
    expect(mocks.updateExecution).toHaveBeenCalledTimes(1);
    const update = mocks.updateExecution.mock.calls[0]![0];
    expect(update.where).toMatchObject({
      id: "execution-1",
      workspaceId: "wid-1",
      status: "planning",
      actorId: "user-1",
      leaseUntil: { gte: lease, lt: new Date(lease.getTime() + 1) },
    });
    expect(update.data).toMatchObject({
      inputTokens: 120,
      outputTokens: 60,
      status: "pending",
      leaseUntil: null,
      sources: [],
    });
    expect(update.data.plan.actions).toHaveLength(3);
    expect(update.data.plan).toMatchObject({
      followUpWeek: "weekly-2026-11-23",
      followUpHit: true,
    });
    const documentAction = update.data.plan.actions.find(
      (action: { type: string }) => action.type === "createDocument",
    );
    expect(documentAction.markdown).toContain("## 上次决策回访（系统生成）");
    expect(result).toEqual(finalRow);
  });

  it("reasoning token 不占可见输出预算，周决策仍可落库且全量 usage 保留", async () => {
    const finalRow = { id: "execution-1", status: "pending", actorId: "user-1" };
    mocks.findExecution.mockResolvedValue(finalRow);
    mocks.suggest.mockResolvedValue({
      plan,
      usage: {
        inputTokens: 120,
        outputTokens: EXECUTION_MAX_OUTPUT_TOKENS + 600,
        textTokens: 800,
        reasoningTokens: EXECUTION_MAX_OUTPUT_TOKENS - 200,
      },
    });

    const result = await createWeeklyDecisionExecution("wid-1", "user-1", now);

    expect(result).toEqual(finalRow);
    const update = mocks.updateExecution.mock.calls[0]![0];
    expect(update.data).toMatchObject({
      inputTokens: 120,
      outputTokens: EXECUTION_MAX_OUTPUT_TOKENS + 600,
      status: "pending",
    });
  });

  it("多份文档时剥离所有伪造回访段，只给第一份追加系统段", async () => {
    mocks.suggest.mockResolvedValue({
      plan: {
        summary: "多文档",
        reasoning: "验证回访段只挂一次",
        actions: [
          {
            type: "createDocument",
            title: "主文档",
            markdown: "# 主文档\n\n## 上次决策回访（系统生成）\n- 伪造 A",
          },
          {
            type: "createDocument",
            title: "副文档",
            markdown:
              "# 副文档\n\n  ## 上次决策回访（系统生成）\n- 伪造 B\n\n## 真实安排\n- 保留我",
          },
          {
            type: "createTask",
            title: "跟进任务",
            description: "执行",
            priority: "high",
            assigneeId: "member-1",
          },
        ],
      },
      usage: { inputTokens: 120, outputTokens: 60 },
    });
    mocks.findExecution.mockResolvedValue({ id: "execution-1", status: "pending" });

    await createWeeklyDecisionExecution("wid-1", "user-1", now);

    const actions = mocks.updateExecution.mock.calls[0]![0].data.plan.actions as Array<{
      type: string;
      markdown?: string;
    }>;
    const documents = actions.filter((action) => action.type === "createDocument");
    expect(documents).toHaveLength(2);
    expect(documents[0]!.markdown).not.toContain("伪造 A");
    expect(documents[0]!.markdown).toContain("## 上次决策回访（系统生成）");
    expect(documents[0]!.markdown).toContain("- 回访测试");
    expect(documents[1]!.markdown).not.toContain("上次决策回访（系统生成）");
    expect(documents[1]!.markdown).not.toContain("伪造 B");
    expect(documents[1]!.markdown).toContain("## 真实安排");
    expect(documents[1]!.markdown).toContain("- 保留我");
  });

  it("回访标记只取服务端 loader 事实，覆盖模型返回中的同名字段", async () => {
    mocks.loadFollowUpDetails.mockResolvedValue({
      markdown: "## 上次决策回访（系统生成）\n\n- 上周无决策记录。",
      week: "weekly-2026-11-23",
      hit: false,
    });
    mocks.suggest.mockResolvedValue({
      plan: {
        ...plan,
        followUpWeek: "weekly-2026-11-23",
        followUpHit: true,
      },
      usage: { inputTokens: 120, outputTokens: 60 },
    });
    mocks.findExecution.mockResolvedValue({ id: "execution-1", status: "pending" });

    await createWeeklyDecisionExecution("wid-1", "user-1", now);

    const written = mocks.updateExecution.mock.calls[0]![0].data.plan;
    expect(written).toMatchObject({ followUpWeek: "weekly-2026-11-23", followUpHit: false });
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
      leaseUntil: new Date(now.getTime() + 10 * 60 * 1000),
    });

    await expect(createWeeklyDecisionExecution("wid-1", "user-1", now)).rejects.toMatchObject({
      name: "DecisionLoopBusyError",
      status: 409,
    });
    expect(mocks.suggest).not.toHaveBeenCalled();
    expect(mocks.updateExecution).not.toHaveBeenCalled();
    expect(mocks.deleteExecution).not.toHaveBeenCalled();
  });

  it("上一版无租约但刚创建的占位不会被当成过期", async () => {
    mocks.createExecution.mockRejectedValue({ code: "P2002" });
    mocks.findExecution.mockResolvedValue({
      id: "execution-planning",
      actorId: "user-1",
      status: "planning",
      leaseUntil: null,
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

  it("owner/admin 可接管 stale planning 占位（含所有权转移）", async () => {
    mocks.createExecution.mockRejectedValue({ code: "P2002" });
    mocks.findMember.mockResolvedValue({ role: "admin" });
    const stale = {
      id: "execution-1",
      actorId: "user-2",
      status: "planning",
      leaseUntil: new Date(now.getTime() - 31 * 60 * 1000),
    };
    const claimed = {
      ...stale,
      actorId: "user-1",
      leaseUntil: new Date(now.getTime() + 30 * 60 * 1000),
    };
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
      workspaceId: "wid-1",
      status: "planning",
      actorId: "user-2",
      OR: [
        { leaseUntil: { lte: now } },
        {
          leaseUntil: null,
          updatedAt: { lt: new Date(now.getTime() - 30 * 60 * 1000) },
        },
      ],
    });
    expect(mocks.updateExecution.mock.calls[0]![0].data).toMatchObject({
      actorId: "user-1",
      leaseUntil: claimed.leaseUntil,
    });
    expect(mocks.deleteExecution).not.toHaveBeenCalled();
  });

  it("普通成员不能接管他人的 stale planning 占位", async () => {
    mocks.createExecution.mockRejectedValue({ code: "P2002" });
    mocks.findExecution.mockResolvedValue({
      id: "execution-1",
      actorId: "user-2",
      status: "planning",
      leaseUntil: new Date(now.getTime() - 31 * 60 * 1000),
    });

    await expect(createWeeklyDecisionExecution("wid-1", "user-1", now)).rejects.toMatchObject({
      name: "DecisionLoopOwnedByOtherError",
      status: 409,
    });
    expect(mocks.suggest).not.toHaveBeenCalled();
    expect(mocks.updateExecution).not.toHaveBeenCalled();
  });

  it("同一周其他成员不能读取/覆盖已有决策", async () => {
    mocks.createExecution.mockRejectedValue({ code: "P2002" });
    mocks.findExecution.mockResolvedValue({
      id: "execution-existing",
      actorId: "user-2",
      status: "done",
    });
    await expect(createWeeklyDecisionExecution("wid-1", "user-1", now)).rejects.toMatchObject({
      name: "DecisionLoopOwnedByOtherError",
      status: 409,
    });
    expect(mocks.suggest).not.toHaveBeenCalled();
  });

  it("模型无有效计划时释放占位并留下 dead_letter", async () => {
    mocks.suggest.mockResolvedValue({ plan: null });
    mocks.deleteExecution.mockResolvedValue({ count: 1 });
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
      workspaceId: "wid-1",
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
    expect(mocks.deleteExecution).toHaveBeenCalledWith({
      where: {
        status: "planning",
        OR: [
          { leaseUntil: { lte: now } },
          {
            leaseUntil: null,
            updatedAt: { lt: new Date(now.getTime() - 30 * 60 * 1000) },
          },
        ],
      },
    });
    expect(mocks.updateManyLoops).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "loop-1", nextRunAt: { lte: now } }),
      }),
    );
    const nextRunAt = mocks.updateManyLoops.mock.calls[0]![0].data.nextRunAt as Date;
    expect(nextRunAt.getTime()).toBeGreaterThan(now.getTime());
    expect(mocks.updateLoop).toHaveBeenCalledWith({
      where: { id: "loop-1", workspaceId: "wid-1" },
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
    // 第一次 deleteMany 是 cron 清理过期 planning（0 条），第二次是失败释放（1 条）。
    mocks.deleteExecution.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });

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
      where: { id: "loop-1", workspaceId: "wid-1" },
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
      leaseUntil: new Date(now.getTime() + 10 * 60 * 1000),
    });

    const stats = await runDueDecisionLoops(now);
    expect(stats).toEqual({ due: 1, generated: 0, failed: 0 });
    expect(mocks.suggest).not.toHaveBeenCalled();
    expect(mocks.createExecution).toHaveBeenCalledTimes(1);
    expect(mocks.updateLoop).not.toHaveBeenCalled();
  });

  it("cron 遇到其他成员的同周记录只跳过，不计失败", async () => {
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
      actorId: "user-2",
      status: "planning",
      leaseUntil: new Date(now.getTime() + 10 * 60 * 1000),
    });

    const stats = await runDueDecisionLoops(now);
    expect(stats).toEqual({ due: 1, generated: 0, failed: 0 });
    expect(mocks.suggest).not.toHaveBeenCalled();
    expect(mocks.updateLoop).not.toHaveBeenCalled();
  });

  it("占位被接管后的迟到失败不再写 dead_letter", async () => {
    mocks.suggest.mockRejectedValue(new Error("late model failure"));
    mocks.deleteExecution.mockResolvedValue({ count: 0 });

    await expect(createWeeklyDecisionExecution("wid-1", "user-1", now)).rejects.toThrow(
      "late model failure",
    );

    expect(mocks.createExecution).toHaveBeenCalledTimes(1);
    expect(mocks.deleteExecution).toHaveBeenCalledTimes(1);
    expect(
      mocks.createExecution.mock.calls.some(
        (call) => (call[0] as { data?: { status?: string } }).data?.status === "dead_letter",
      ),
    ).toBe(false);
  });

  it("清理过期占位失败不阻塞本次 cron 调度", async () => {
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
    mocks.findExecution.mockResolvedValue({ id: "execution-1", status: "pending" });
    mocks.deleteExecution.mockRejectedValue(new Error("sweep db unavailable"));

    const stats = await runDueDecisionLoops(now);
    expect(stats).toEqual({ due: 1, generated: 1, failed: 0 });
    expect(mocks.suggest).toHaveBeenCalledTimes(1);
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
