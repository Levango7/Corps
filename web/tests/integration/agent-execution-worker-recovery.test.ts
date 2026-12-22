import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * 完整 worker 故障注入（真库）：
 * 业务事务已提交 → 终态回写连续失败 → 留 processing → 租约过期 → worker 重新认领 →
 * 同一 plan 重放（动作级幂等）→ 终态 done，产物仍然只有一份。
 *
 * 只注入 `completeAgentExecution` 的第一次尝试（初始 + 立即重试），其余 claim / fail / executor
 * 都走真实实现，避免只测到 mock。
 */
const DB_URL = process.env.DATABASE_URL ?? process.env.RLS_SMOKE_OWNER_URL;
if (DB_URL && !process.env.DATABASE_URL) process.env.DATABASE_URL = DB_URL;
const describeDb = DB_URL ? describe : describe.skip;

const fault = vi.hoisted(() => ({
  failExecutionId: null as string | null,
  failuresLeft: 0,
  failedCalls: 0,
}));

vi.mock("@/lib/ai/execution/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai/execution/store")>();
  return {
    ...actual,
    completeAgentExecution: async (
      id: string,
      leaseUntil: Date,
      results: Parameters<typeof actual.completeAgentExecution>[2],
    ) => {
      if (id === fault.failExecutionId && fault.failuresLeft > 0) {
        fault.failuresLeft -= 1;
        fault.failedCalls += 1;
        throw new Error("injected terminal write failure");
      }
      return actual.completeAgentExecution(id, leaseUntil, results);
    },
  };
});

describeDb("决策执行 worker 终态回写失败恢复（真库）", () => {
  type PrismaModule = typeof import("@/lib/prisma");
  let prisma: PrismaModule["prisma"];

  beforeAll(async () => {
    ({ prisma } = await import("@/lib/prisma"));
  });

  afterAll(async () => {
    await prisma.$disconnect().catch(() => undefined);
  });

  it("终态回写两次失败后留 processing；租约过期重新认领，重放不重复产物并最终 done", async () => {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const user = await prisma.user.create({
      data: { email: `exec-recovery-${suffix}@corps.test`, name: "故障恢复执行人" },
    });
    const workspace = await prisma.workspace.create({
      data: {
        name: "故障恢复验证工作区",
        slug: `exec-recovery-${suffix}`.slice(0, 50),
        ownerId: user.id,
      },
    });
    await prisma.member.create({
      data: { userId: user.id, workspaceId: workspace.id, role: "owner" },
    });
    const actions = [
      { type: "createDocument" as const, title: "故障恢复决策文档", markdown: "# 决策" },
      {
        type: "createTask" as const,
        title: "故障恢复跟进任务",
        description: "重放不能重复创建",
        priority: "high",
        assigneeId: user.id,
      },
      { type: "notify" as const, userId: user.id, message: "故障恢复通知" },
    ];
    // 比测试库里其它可能的 pending 更早，确保 claimNextAgentExecution 优先选中本行。
    const execution = await prisma.agentExecution.create({
      data: {
        workspaceId: workspace.id,
        delegationId: `recovery-${suffix}`,
        actorId: user.id,
        input: "worker 故障恢复验证",
        plan: { summary: "", reasoning: "", actions },
        sources: [],
        status: "pending",
        nextAttemptAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
      },
    });

    try {
      const { processAgentExecutionBatch } = await import("@/lib/ai/execution/worker");
      fault.failExecutionId = execution.id;
      fault.failuresLeft = 2;

      const first = await processAgentExecutionBatch(1);
      expect(first).toEqual({ claimed: 1, completed: 0, failed: 0, deadLetter: 0 });
      expect(fault.failedCalls).toBe(2); // 初始终态写入 + worker 的立即重试都失败

      const afterFailure = await prisma.agentExecution.findUniqueOrThrow({
        where: { id: execution.id },
      });
      expect(afterFailure.status).toBe("processing");
      expect(afterFailure.results).toBeNull();
      await expect(prisma.document.count({ where: { workspaceId: workspace.id } })).resolves.toBe(
        1,
      );
      await expect(prisma.task.count({ where: { workspaceId: workspace.id } })).resolves.toBe(1);
      await expect(
        prisma.notification.count({ where: { workspaceId: workspace.id } }),
      ).resolves.toBe(1);
      await expect(
        prisma.analyticsEvent.count({
          where: { workspaceId: workspace.id, name: "decision_execution_done" },
        }),
      ).resolves.toBe(0);
      await expect(
        prisma.analyticsEvent.count({
          where: { workspaceId: workspace.id, name: "activation_completed" },
        }),
      ).resolves.toBe(0);

      // 模拟租约到期（生产里等 60 秒）；重新认领必须走真实 claimNextAgentExecution。
      await prisma.agentExecution.update({
        where: { id: execution.id },
        data: { leaseUntil: new Date(Date.now() - 1_000) },
      });
      fault.failuresLeft = 0;
      const second = await processAgentExecutionBatch(1);
      expect(second).toEqual({ claimed: 1, completed: 1, failed: 0, deadLetter: 0 });

      const afterRecovery = await prisma.agentExecution.findUniqueOrThrow({
        where: { id: execution.id },
      });
      expect(afterRecovery.status).toBe("done");
      expect(afterRecovery.leaseUntil).toBeNull();
      expect(afterRecovery.lastError).toBeNull();
      const resultActions = (
        afterRecovery.results as { actions?: Array<{ result?: { id?: string } }> } | null
      )?.actions;
      expect(resultActions?.map((item) => item.result?.id)).toHaveLength(3);

      // 重放没有产生第二份文档 / 任务 / 通知。
      await expect(prisma.document.count({ where: { workspaceId: workspace.id } })).resolves.toBe(
        1,
      );
      await expect(prisma.task.count({ where: { workspaceId: workspace.id } })).resolves.toBe(1);
      await expect(
        prisma.notification.count({ where: { workspaceId: workspace.id } }),
      ).resolves.toBe(1);
      // 首条 done 落库后由 worker 补 activation_completed（新用户注册 15 分钟内）。
      await expect(
        prisma.analyticsEvent.count({
          where: { workspaceId: workspace.id, name: "decision_execution_done" },
        }),
      ).resolves.toBe(1);
      await expect(
        prisma.analyticsEvent.count({
          where: { workspaceId: workspace.id, name: "activation_completed" },
        }),
      ).resolves.toBe(1);
    } finally {
      fault.failuresLeft = 0;
      fault.failExecutionId = null;
      await prisma.workspace.deleteMany({ where: { id: workspace.id } }).catch(() => undefined);
      await prisma.user.deleteMany({ where: { id: user.id } }).catch(() => undefined);
    }
  }, 120_000);
});
