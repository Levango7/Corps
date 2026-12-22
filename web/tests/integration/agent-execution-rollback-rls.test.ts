import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";

/**
 * 真库加固模式（NOBYPASSRLS 的 corps_app 角色）验证 owner/admin 代撤销：
 *  - notifications 的 SELECT/DELETE 策略按 app.user_id 过滤（user_id 为空时按 workspace 放行）；
 *  - 以 admin 的 user_id 读取发起人的通知会被 RLS 隐藏 → 未清空 user_id 时 409；
 *  - 路由通过 allowProxy 做权限校验后，rollback 用清空 user_id 的事务撤销成功。
 *
 * 必须同时提供 RLS_SMOKE_APP_URL（应用角色）与 owner/超级用户 URL，且已启用 RLS；
 * 普通单测 / 普通集成 job 无 RLS_SMOKE_APP_URL 时整份文件跳过。
 */
const OWNER_URL = process.env.RLS_SMOKE_OWNER_URL ?? process.env.DATABASE_URL;
const APP_URL = process.env.RLS_SMOKE_APP_URL;
const describeRls = OWNER_URL && APP_URL ? describe : describe.skip;

const appState = vi.hoisted(() => ({
  client: null as null | { $disconnect: () => Promise<void> },
}));

// 让 lib/auth（及其 withGuc 事务）使用 NOBYPASSRLS 的应用连接；测试造数仍走 owner 连接。
vi.mock("@/lib/prisma", async () => {
  const { PrismaClient: AppPrismaClient } = await import("@prisma/client");
  const { PrismaPg: AppPrismaPg } = await import("@prisma/adapter-pg");
  const client = new AppPrismaClient({
    adapter: new AppPrismaPg({ connectionString: process.env.RLS_SMOKE_APP_URL }),
  });
  appState.client = client;
  return {
    prisma: client,
    withDbRetry: async (fn: () => Promise<unknown>) => fn(),
  };
});

describeRls("决策执行代撤销与通知 RLS（真库加固模式）", () => {
  let owner: PrismaClient;
  let workspaceId = "";
  let actorId = "";
  let adminId = "";
  let executionId = "";

  beforeAll(async () => {
    owner = new PrismaClient({
      adapter: new PrismaPg({ connectionString: OWNER_URL }),
    });

    const rlsRows = await owner.$queryRawUnsafe<
      Array<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>
    >(
      "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'notifications' LIMIT 1",
    );
    expect(rlsRows[0]).toMatchObject({ relrowsecurity: true, relforcerowsecurity: true });

    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const actor = await owner.user.create({
      data: { email: `rollback-rls-actor-${suffix}@corps.test`, name: "执行发起人" },
    });
    const admin = await owner.user.create({
      data: { email: `rollback-rls-admin-${suffix}@corps.test`, name: "工作区管理员" },
    });
    actorId = actor.id;
    adminId = admin.id;
    const workspace = await owner.workspace.create({
      data: {
        name: "代撤销 RLS 验证工作区",
        slug: `rollback-rls-${suffix}`.slice(0, 50),
        ownerId: admin.id,
      },
    });
    workspaceId = workspace.id;
    await owner.member.createMany({
      data: [
        { userId: admin.id, workspaceId: workspace.id, role: "owner" },
        { userId: actor.id, workspaceId: workspace.id, role: "member" },
      ],
    });

    const message = "请查看本次决策与后续任务";
    const document = await owner.document.create({
      data: {
        workspaceId: workspace.id,
        title: "代撤销 RLS 决策文档",
        markdown: "# 代撤销 RLS 决策文档",
        authorId: actor.id,
      },
    });
    const task = await owner.task.create({
      data: {
        workspaceId: workspace.id,
        title: "代撤销 RLS 跟进任务",
        description: "验证 owner/admin 代撤销",
        priority: "high",
        status: "todo",
        assigneeId: actor.id,
        createdBy: actor.id,
      },
    });
    const notification = await owner.notification.create({
      data: {
        workspaceId: workspace.id,
        userId: actor.id,
        type: "ai_notify",
        entityId: actor.id,
        entityTitle: message,
      },
    });
    const execution = await owner.agentExecution.create({
      data: {
        workspaceId: workspace.id,
        delegationId: `rollback-rls-${suffix}`,
        actorId: actor.id,
        input: "验证 owner/admin 代撤销",
        plan: {
          summary: "",
          reasoning: "",
          actions: [
            {
              type: "createDocument",
              title: "代撤销 RLS 决策文档",
              markdown: "# 代撤销 RLS 决策文档",
            },
            {
              type: "createTask",
              title: "代撤销 RLS 跟进任务",
              description: "验证 owner/admin 代撤销",
              priority: "high",
              assigneeId: actor.id,
            },
            { type: "notify", userId: actor.id, message },
          ],
        },
        results: {
          actions: [
            { success: true, result: { id: document.id } },
            { success: true, result: { id: task.id } },
            { success: true, result: { id: notification.id } },
          ],
        },
        status: "done",
        finishedAt: new Date(),
      },
    });
    executionId = execution.id;
  });

  afterAll(async () => {
    if (owner) {
      if (workspaceId) await owner.workspace.deleteMany({ where: { id: workspaceId } });
      if (actorId || adminId) {
        await owner.user.deleteMany({ where: { id: { in: [actorId, adminId].filter(Boolean) } } });
      }
      await owner.$disconnect().catch(() => undefined);
    }
    await appState.client?.$disconnect().catch(() => undefined);
  });

  it("admin 的 user_id 看不到他人通知；allowProxy 清空 user_id 后整笔回滚成功", async () => {
    const { runWithWorkspace } = await import("@/lib/auth");
    const { rollbackAgentExecution } = await import("@/lib/ai/execution/rollback");

    // 证明 RLS 生效：admin 在正常用户上下文读不到发给发起人的通知。
    const visibleAsAdmin = await runWithWorkspace(
      workspaceId,
      (tx) => tx.notification.findMany({ where: { workspaceId } }),
      adminId,
    );
    expect(visibleAsAdmin).toHaveLength(0);

    // 未声明代理权限时拒绝（路由只在 owner/admin + delete 权限校验通过后传 allowProxy）。
    await expect(rollbackAgentExecution(workspaceId, executionId, adminId)).rejects.toMatchObject({
      status: 403,
    });

    const result = await rollbackAgentExecution(workspaceId, executionId, adminId, {
      allowProxy: true,
    });
    expect(result.status).toBe("rolled_back");
    await expect(owner.document.count({ where: { workspaceId } })).resolves.toBe(0);
    await expect(owner.task.count({ where: { workspaceId } })).resolves.toBe(0);
    await expect(owner.notification.count({ where: { workspaceId } })).resolves.toBe(0);
  });

  it("应用角色下首条决策完成可在 RLS 内读取事件并补 activation_completed", async () => {
    const { trackFirstExecutionActivation } = await import("@/lib/analytics-activation");
    await owner.analyticsEvent.create({
      data: {
        workspaceId,
        userId: actorId,
        name: "decision_execution_done",
        props: { executionId },
      },
    });

    await expect(
      trackFirstExecutionActivation({
        workspaceId,
        userId: actorId,
        executionId,
        delegationId: "rls-activation-probe",
      }),
    ).resolves.toBe(true);
    await expect(
      owner.analyticsEvent.count({ where: { workspaceId, name: "activation_completed" } }),
    ).resolves.toBe(1);

    // 再调用一次必须被已有 activation_completed 幂等拦住。
    await expect(
      trackFirstExecutionActivation({
        workspaceId,
        userId: actorId,
        executionId,
        delegationId: "rls-activation-probe",
      }),
    ).resolves.toBe(false);
    await expect(
      owner.analyticsEvent.count({ where: { workspaceId, name: "activation_completed" } }),
    ).resolves.toBe(1);
  });
});
