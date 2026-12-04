import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BASE, registerUser, type RegisterResult } from "../helpers";

/**
 * 决策台账真库/真 HTTP 集成：验证 human_note 迁移、详情追踪查询与 PATCH 归属校验。
 *
 * 单元测试 mock Prisma，无法发现「迁移没跑」「JSONB 形状对不上」「RLS 把产物查空」。
 * 本文件用真实 PostgreSQL 写入计划/产物，再走真实 API 读取与回写。
 */
const DB_URL = process.env.DATABASE_URL ?? process.env.RLS_SMOKE_OWNER_URL;
if (DB_URL && !process.env.DATABASE_URL) process.env.DATABASE_URL = DB_URL;
const describeDb = DB_URL ? describe : describe.skip;

describeDb("决策台账（真库 + 真 HTTP）", () => {
  let owner: RegisterResult;
  let executionId = "";
  let taskId = "";
  let documentId = "";
  let notificationId = "";

  function authHeader() {
    return { Authorization: `Bearer ${owner.accessToken}` };
  }

  beforeAll(async () => {
    owner = await registerUser({ prefix: "runbook", workspaceName: "决策台账工作区" });
    const { prisma } = await import("@/lib/prisma");
    const now = new Date();
    const [task, document, notification] = await Promise.all([
      prisma.task.create({
        data: {
          workspaceId: owner.workspace.id,
          title: "复核预算",
          description: "这段描述不应进入台账响应",
          status: "todo",
          priority: "high",
          assigneeId: owner.user.id,
          dueDate: new Date("2026-12-01T00:00:00.000Z"),
          createdBy: owner.user.id,
        },
      }),
      prisma.document.create({
        data: {
          workspaceId: owner.workspace.id,
          title: "预算决策",
          markdown: "# 预算决策",
          authorId: owner.user.id,
        },
      }),
      prisma.notification.create({
        data: {
          userId: owner.user.id,
          workspaceId: owner.workspace.id,
          type: "ai_notify",
          entityId: owner.user.id,
          entityTitle: "请复核预算",
        },
      }),
    ]);
    taskId = task.id;
    documentId = document.id;
    notificationId = notification.id;

    const execution = await prisma.agentExecution.create({
      data: {
        workspaceId: owner.workspace.id,
        delegationId: `runbook-${Date.now()}`,
        actorId: owner.user.id,
        input: "复核预算并分配任务",
        humanNote: "采购任务指派错了人",
        plan: {
          summary: "复核预算",
          reasoning: "预算逾期",
          actions: [
            { type: "createDocument", title: "预算决策", markdown: "# 预算决策" },
            {
              type: "createTask",
              title: "复核预算",
              description: "这段描述不应进入台账响应",
              priority: "high",
            },
            { type: "notify", userId: owner.user.id, message: "请复核预算" },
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
        finishedAt: now,
      },
    });
    executionId = execution.id;
  });

  afterAll(async () => {
    const { prisma } = await import("@/lib/prisma");
    if (executionId) await prisma.agentExecution.deleteMany({ where: { id: executionId } });
    if (taskId) await prisma.task.deleteMany({ where: { id: taskId } });
    if (documentId) await prisma.document.deleteMany({ where: { id: documentId } });
    if (notificationId) await prisma.notification.deleteMany({ where: { id: notificationId } });
  });

  it("详情返回真实产物状态与 KPI；追踪查询不读任务描述", async () => {
    const res = await fetch(`${BASE}/ai/execution/${executionId}?wid=${owner.workspace.id}`, {
      headers: authHeader(),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.canEditNote).toBe(true);
    expect(body.data.humanNote).toBe("采购任务指派错了人");
    expect(body.data.trace.actions).toHaveLength(3);
    expect(body.data.trace.actions[1].task.title).toBe("复核预算");
    expect(body.data.trace.actions[1].task.assigneeName).toBeTruthy();
    expect(body.data.trace.actions[2].notification.message).toBe("请复核预算");
    expect(body.data.trace.kpi).toMatchObject({
      tasks: 1,
      completed: 0,
      overdue: 1,
    });
    // 追踪查询本身不读任务描述；执行行既有的 plan 审计字段按 A1 设计保留（页面不渲染）。
    expect(JSON.stringify(body.data.trace)).not.toContain("这段描述不应进入台账响应");
    expect(body.data.plan.actions[1].description).toBe("这段描述不应进入台账响应");
  });

  it("PATCH 写入人工备注并真实落库", async () => {
    const res = await fetch(`${BASE}/ai/execution/${executionId}`, {
      method: "PATCH",
      headers: { ...authHeader(), "Content-Type": "application/json" },
      body: JSON.stringify({ wid: owner.workspace.id, humanNote: "下周复核预算口径" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.humanNote).toBe("下周复核预算口径");

    const { prisma } = await import("@/lib/prisma");
    const row = await prisma.agentExecution.findUnique({
      where: { id: executionId },
      select: { humanNote: true },
    });
    expect(row?.humanNote).toBe("下周复核预算口径");
  });

  it("清空备注写入 NULL", async () => {
    const res = await fetch(`${BASE}/ai/execution/${executionId}`, {
      method: "PATCH",
      headers: { ...authHeader(), "Content-Type": "application/json" },
      body: JSON.stringify({ wid: owner.workspace.id, humanNote: "   " }),
    });
    expect(res.status).toBe(200);
    const { prisma } = await import("@/lib/prisma");
    const row = await prisma.agentExecution.findUnique({
      where: { id: executionId },
      select: { humanNote: true },
    });
    expect(row?.humanNote).toBeNull();
  });
});
