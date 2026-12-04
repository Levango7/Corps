import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BASE, registerUser, type RegisterResult } from "../helpers";

/**
 * 决策驾驶舱真库/真 HTTP：验证跨执行聚合、任务 KPI、需关注项与备注不泄露。
 *
 * 单元测试 mock Prisma；本文件用真实 PostgreSQL 写执行/任务，再走真实 API 读总览。
 */
const DB_URL = process.env.DATABASE_URL ?? process.env.RLS_SMOKE_OWNER_URL;
if (DB_URL && !process.env.DATABASE_URL) process.env.DATABASE_URL = DB_URL;
const describeDb = DB_URL ? describe : describe.skip;

describeDb("决策驾驶舱（真库 + 真 HTTP）", () => {
  let owner: RegisterResult;
  let executionId = "";
  const taskIds: string[] = [];

  function authHeader() {
    return { Authorization: `Bearer ${owner.accessToken}` };
  }

  beforeAll(async () => {
    owner = await registerUser({ prefix: "cockpit", workspaceName: "决策驾驶舱工作区" });
    const { prisma } = await import("@/lib/prisma");
    const [doneTask, overdueTask] = await Promise.all([
      prisma.task.create({
        data: {
          workspaceId: owner.workspace.id,
          title: "已完成任务",
          status: "done",
          priority: "medium",
          assigneeId: owner.user.id,
          createdBy: owner.user.id,
        },
      }),
      prisma.task.create({
        data: {
          workspaceId: owner.workspace.id,
          title: "逾期任务",
          status: "todo",
          priority: "high",
          dueDate: new Date("2026-12-01T00:00:00.000Z"),
          createdBy: owner.user.id,
        },
      }),
    ]);
    taskIds.push(doneTask.id, overdueTask.id);

    const execution = await prisma.agentExecution.create({
      data: {
        workspaceId: owner.workspace.id,
        delegationId: `weekly-${new Date().toISOString().slice(0, 10)}`,
        actorId: owner.user.id,
        input: "驾驶舱集成探针",
        humanNote: "这条备注不应出现在总览响应",
        plan: {
          summary: "驾驶舱聚合",
          reasoning: "",
          actions: [
            { type: "createTask", title: "已完成任务", description: "", priority: "medium" },
            { type: "createTask", title: "逾期任务", description: "", priority: "high" },
          ],
        },
        results: {
          actions: [
            { success: true, result: { id: doneTask.id } },
            { success: true, result: { id: overdueTask.id } },
          ],
        },
        status: "done",
        finishedAt: new Date(),
      },
    });
    executionId = execution.id;
  });

  afterAll(async () => {
    const { prisma } = await import("@/lib/prisma");
    if (executionId) await prisma.agentExecution.deleteMany({ where: { id: executionId } });
    if (taskIds.length > 0) await prisma.task.deleteMany({ where: { id: { in: taskIds } } });
  });

  it("聚合执行状态与任务 KPI，并把逾期任务列入需关注", async () => {
    const res = await fetch(`${BASE}/ai/execution/overview?wid=${owner.workspace.id}`, {
      headers: authHeader(),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.totals.executions).toBeGreaterThanOrEqual(1);
    expect(body.data.totals.done).toBeGreaterThanOrEqual(1);
    expect(body.data.totals.weekly).toBeGreaterThanOrEqual(1);
    expect(body.data.tasks).toMatchObject({ tasks: 2, completed: 1, overdue: 1 });
    expect(body.data.tasks.completionRate).toBe(50);
    expect(body.data.attention[0]).toMatchObject({
      taskId: taskIds[1],
      reason: "overdue",
    });
    expect(body.data.recent[0]).toMatchObject({
      id: executionId,
      summary: "驾驶舱聚合",
      hasHumanNote: true,
    });
    expect(JSON.stringify(body)).not.toContain("这条备注不应出现在总览响应");
  });

  it("非成员读取总览被拒", async () => {
    const outsider = await registerUser({ prefix: "cockpit-out", workspaceName: "外部工作区" });
    const res = await fetch(`${BASE}/ai/execution/overview?wid=${owner.workspace.id}`, {
      headers: { Authorization: `Bearer ${outsider.accessToken}` },
    });
    expect([401, 403, 404]).toContain(res.status);
  });
});
