import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Prisma } from "@prisma/client";

/**
 * 真库验证动作级幂等与回滚的原样校验。
 *
 * 单元测试 mock Prisma，无法证明：
 *  - worker 重放时确定性 UUID 能真正避免第二份文档/任务/通知；
 *  - 回滚的 pristine 条件与数据库默认值（icon/sortOrder/visibility…）真的匹配；
 *  - D3 改期后回滚会 409 且产物仍留在库里。
 */
const DB_URL = process.env.DATABASE_URL ?? process.env.RLS_SMOKE_OWNER_URL;
if (DB_URL && !process.env.DATABASE_URL) process.env.DATABASE_URL = DB_URL;
const describeDb = DB_URL ? describe : describe.skip;

const ACTIONS = [
  { type: "createDocument" as const, title: "幂等决策文档", markdown: "# 幂等决策\n\n- [S1] 依据" },
  {
    type: "createTask" as const,
    title: "幂等跟进任务",
    description: "验证重放不会重复创建",
    priority: "high",
    assigneeId: "",
    dueDate: "2026-12-30T00:00:00.000Z",
  },
  { type: "notify" as const, userId: "", message: "已创建决策与后续任务" },
];

describeDb("决策执行的动作级幂等与回滚（真库）", () => {
  type PrismaModule = typeof import("@/lib/prisma");
  let prisma: PrismaModule["prisma"];

  beforeAll(async () => {
    ({ prisma } = await import("@/lib/prisma"));
  });

  afterAll(async () => {
    await prisma.$disconnect().catch(() => undefined);
  });

  async function createFixture() {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const user = await prisma.user.create({
      data: { email: `exec-idem-${suffix}@corps.test`, name: "幂等执行人" },
    });
    const workspace = await prisma.workspace.create({
      data: {
        name: "幂等验证工作区",
        slug: `exec-idem-${suffix}`.slice(0, 50),
        ownerId: user.id,
      },
    });
    await prisma.member.create({
      data: { userId: user.id, workspaceId: workspace.id, role: "owner" },
    });
    return {
      userId: user.id,
      wid: workspace.id,
      suffix,
      cleanup: async () => {
        await prisma.workspace.deleteMany({ where: { id: workspace.id } });
        await prisma.user.deleteMany({ where: { id: user.id } });
      },
    };
  }

  function actionsFor(userId: string) {
    return ACTIONS.map((action) =>
      action.type === "createTask"
        ? { ...action, assigneeId: userId }
        : action.type === "notify"
          ? { ...action, userId }
          : action,
    );
  }

  async function createClaimedExecution(input: {
    wid: string;
    userId: string;
    suffix: string;
    actions: ReturnType<typeof actionsFor>;
  }) {
    const leaseUntil = new Date(Date.now() + 60_000);
    const execution = await prisma.agentExecution.create({
      data: {
        workspaceId: input.wid,
        delegationId: `idem-${input.suffix}`,
        actorId: input.userId,
        input: "验证动作级幂等",
        plan: { summary: "", reasoning: "", actions: input.actions },
        sources: [],
        status: "processing",
        leaseUntil,
      },
    });
    return { execution, leaseUntil };
  }

  it("worker 重放同一 execution：确定性 UUID 复用已有产物，不产生第二份文档、任务、通知", async () => {
    const fixture = await createFixture();
    try {
      const { executeAiActionsStrict } = await import("@/lib/ai/executor");
      const actions = actionsFor(fixture.userId);
      const { execution, leaseUntil } = await createClaimedExecution({
        ...fixture,
        actions,
      });

      const first = await executeAiActionsStrict(fixture.wid, fixture.userId, actions, {
        executionId: execution.id,
        leaseUntil,
      });
      expect(first.every((item) => item.success)).toBe(true);

      // 模拟终态回写丢失后租约到期、新的 worker 认领同一执行并重放。
      const nextLease = new Date(Date.now() + 120_000);
      await prisma.agentExecution.update({
        where: { id: execution.id },
        data: { leaseUntil: nextLease },
      });
      const second = await executeAiActionsStrict(fixture.wid, fixture.userId, actions, {
        executionId: execution.id,
        leaseUntil: nextLease,
      });

      expect(second.every((item) => item.success)).toBe(true);
      expect(second.map((item) => (item.result as { id: string }).id)).toEqual(
        first.map((item) => (item.result as { id: string }).id),
      );
      await expect(prisma.document.count({ where: { workspaceId: fixture.wid } })).resolves.toBe(1);
      await expect(prisma.task.count({ where: { workspaceId: fixture.wid } })).resolves.toBe(1);
      await expect(
        prisma.notification.count({ where: { workspaceId: fixture.wid } }),
      ).resolves.toBe(1);
    } finally {
      await fixture.cleanup();
    }
  }, 90_000);

  it("任务被改期后整笔回滚 409；恢复原值后可回滚且文档/任务/通知全部删除", async () => {
    const fixture = await createFixture();
    try {
      const { executeAiActionsStrict } = await import("@/lib/ai/executor");
      const { rollbackAgentExecution } = await import("@/lib/ai/execution/rollback");
      const actions = actionsFor(fixture.userId);
      const { execution, leaseUntil } = await createClaimedExecution({
        ...fixture,
        actions,
      });
      const results = await executeAiActionsStrict(fixture.wid, fixture.userId, actions, {
        executionId: execution.id,
        leaseUntil,
      });
      await prisma.agentExecution.update({
        where: { id: execution.id },
        data: {
          status: "done",
          results: { actions: results } as unknown as Prisma.InputJsonValue,
          leaseUntil: null,
          finishedAt: new Date(),
        },
      });

      const task = await prisma.task.findFirstOrThrow({
        where: { workspaceId: fixture.wid },
      });
      const originalDue = task.dueDate?.toISOString();
      const changedDue = new Date("2027-01-15T00:00:00.000Z");
      await prisma.task.update({ where: { id: task.id }, data: { dueDate: changedDue } });

      await expect(
        rollbackAgentExecution(fixture.wid, execution.id, fixture.userId),
      ).rejects.toMatchObject({ status: 409 });
      await expect(prisma.task.count({ where: { workspaceId: fixture.wid } })).resolves.toBe(1);
      await expect(prisma.document.count({ where: { workspaceId: fixture.wid } })).resolves.toBe(1);

      await prisma.task.update({
        where: { id: task.id },
        data: { dueDate: originalDue ? new Date(originalDue) : null },
      });
      const rolledBack = await rollbackAgentExecution(fixture.wid, execution.id, fixture.userId);
      expect(rolledBack.status).toBe("rolled_back");
      await expect(prisma.task.count({ where: { workspaceId: fixture.wid } })).resolves.toBe(0);
      await expect(prisma.document.count({ where: { workspaceId: fixture.wid } })).resolves.toBe(0);
      await expect(
        prisma.notification.count({ where: { workspaceId: fixture.wid } }),
      ).resolves.toBe(0);
    } finally {
      await fixture.cleanup();
    }
  }, 90_000);
});
