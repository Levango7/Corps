import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BASE, registerUser, type RegisterResult } from "../helpers";

/**
 * D3 真库/真 HTTP：验证 corrections 迁移、任务更新与审计日志同事务、
 * 乐观锁冲突、改派通知与关闭幂等。
 */
const DB_URL = process.env.DATABASE_URL ?? process.env.RLS_SMOKE_OWNER_URL;
if (DB_URL && !process.env.DATABASE_URL) process.env.DATABASE_URL = DB_URL;
const describeDb = DB_URL ? describe : describe.skip;

describeDb("执行台账人工纠偏（真库 + 真 HTTP）", () => {
  let owner: RegisterResult;
  let outsider: RegisterResult;
  let executionId = "";
  let taskId = "";
  let assigneeId = "";
  let notificationId = "";
  let taskUpdatedAt = "";

  function authHeader() {
    return { Authorization: `Bearer ${owner.accessToken}` };
  }

  async function postCorrection(body: Record<string, unknown>) {
    return fetch(`${BASE}/ai/execution/${executionId}/corrections`, {
      method: "POST",
      headers: { ...authHeader(), "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  async function currentTask() {
    const { prisma } = await import("@/lib/prisma");
    return prisma.task.findUniqueOrThrow({
      where: { id: taskId },
      select: {
        assigneeId: true,
        dueDate: true,
        status: true,
        updatedAt: true,
        deletedAt: true,
      },
    });
  }

  beforeAll(async () => {
    owner = await registerUser({ prefix: "correction", workspaceName: "纠偏工作区" });
    outsider = await registerUser({ prefix: "correction-outside", workspaceName: "外部工作区" });
    const { prisma } = await import("@/lib/prisma");
    const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const assignee = await prisma.user.create({
      data: { email: `correction-assignee-${suffix}@example.com`, name: "李四" },
    });
    assigneeId = assignee.id;
    await prisma.member.create({
      data: { userId: assignee.id, workspaceId: owner.workspace.id, role: "member" },
    });

    const task = await prisma.task.create({
      data: {
        workspaceId: owner.workspace.id,
        title: "复核预算",
        description: "不该进入纠偏日志的任务描述",
        status: "todo",
        priority: "high",
        assigneeId: owner.user.id,
        dueDate: new Date("2026-12-10T00:00:00.000Z"),
        createdBy: owner.user.id,
      },
    });
    taskId = task.id;
    taskUpdatedAt = task.updatedAt.toISOString();

    const execution = await prisma.agentExecution.create({
      data: {
        workspaceId: owner.workspace.id,
        delegationId: `correction-${Date.now()}`,
        actorId: owner.user.id,
        input: "复核预算并分配任务",
        plan: {
          summary: "复核预算",
          reasoning: "预算逾期",
          actions: [
            {
              type: "createTask",
              title: "复核预算",
              description: "不该进入纠偏日志的任务描述",
              priority: "high",
            },
          ],
        },
        results: { actions: [{ success: true, result: { id: task.id } }] },
        status: "done",
        finishedAt: new Date(),
      },
    });
    executionId = execution.id;
  });

  afterAll(async () => {
    const { prisma } = await import("@/lib/prisma");
    await prisma.notification.deleteMany({ where: { workspaceId: owner.workspace.id } });
    if (executionId) await prisma.agentExecution.deleteMany({ where: { id: executionId } });
    if (taskId) await prisma.task.deleteMany({ where: { id: taskId } });
    if (assigneeId) {
      await prisma.member.deleteMany({
        where: { userId: assigneeId, workspaceId: owner.workspace.id },
      });
      await prisma.user.deleteMany({ where: { id: assigneeId } });
    }
  });

  it("改期写任务并在同一执行行追加审计", async () => {
    const response = await postCorrection({
      wid: owner.workspace.id,
      taskId,
      action: "reschedule",
      dueDate: "2026-12-20T00:00:00.000Z",
      reason: "预算复核需要延后一周",
      expectedUpdatedAt: taskUpdatedAt,
    });
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.data.correction).toMatchObject({
      taskId,
      taskTitle: "复核预算",
      action: "reschedule",
      reason: "预算复核需要延后一周",
      to: { dueDate: "2026-12-20T00:00:00.000Z" },
    });

    const task = await currentTask();
    expect(task.dueDate?.toISOString()).toBe("2026-12-20T00:00:00.000Z");

    // 改期也支持清空截止日（dueDate: null）。
    const cleared = await postCorrection({
      wid: owner.workspace.id,
      taskId,
      action: "reschedule",
      dueDate: null,
      reason: "本轮不再设截止日",
      expectedUpdatedAt: task.updatedAt.toISOString(),
    });
    expect(cleared.status).toBe(200);
    expect((await currentTask()).dueDate).toBeNull();

    const { prisma } = await import("@/lib/prisma");
    const execution = await prisma.agentExecution.findUniqueOrThrow({
      where: { id: executionId },
      select: { corrections: true },
    });
    const corrections = execution.corrections as Array<Record<string, unknown>>;
    expect(corrections).toHaveLength(2);
    expect(corrections[0].reason).toBe("预算复核需要延后一周");
    expect(corrections[1].to).toMatchObject({ dueDate: null });
    expect(JSON.stringify(corrections)).not.toContain("不该进入纠偏日志的任务描述");
  });

  it("使用旧并发令牌再次提交返回 409，任务与日志都不变", async () => {
    const before = await currentTask();
    const response = await postCorrection({
      wid: owner.workspace.id,
      taskId,
      action: "reschedule",
      dueDate: "2026-12-25T00:00:00.000Z",
      reason: "旧页面重复提交",
      expectedUpdatedAt: taskUpdatedAt,
    });
    expect(response.status).toBe(409);
    const after = await currentTask();
    expect(after.dueDate?.toISOString()).toBe(before.dueDate?.toISOString());
    const { prisma } = await import("@/lib/prisma");
    const execution = await prisma.agentExecution.findUniqueOrThrow({
      where: { id: executionId },
      select: { corrections: true },
    });
    expect((execution.corrections as unknown[]).length).toBe(2);
  });

  it("详情回读纠偏权限、成员候选与历史", async () => {
    const response = await fetch(`${BASE}/ai/execution/${executionId}?wid=${owner.workspace.id}`, {
      headers: authHeader(),
    });
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.data.canCorrectTasks).toBe(true);
    expect(json.data.canReassignTasks).toBe(true);
    expect(json.data.correctionAssignees).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: assigneeId, name: "李四" })]),
    );
    expect(json.data.corrections).toHaveLength(2);
    expect(json.data.corrections[0].action).toBe("reschedule");
  });

  it("改派写负责人并创建站内通知", async () => {
    const before = await currentTask();
    const response = await postCorrection({
      wid: owner.workspace.id,
      taskId,
      action: "reassign",
      assigneeId,
      reason: "预算由李四实际负责",
      expectedUpdatedAt: before.updatedAt.toISOString(),
    });
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.data.correction.to).toMatchObject({
      assigneeId,
      assigneeName: "李四",
    });
    const after = await currentTask();
    expect(after.assigneeId).toBe(assigneeId);
    const { prisma } = await import("@/lib/prisma");
    const notification = await prisma.notification.findFirst({
      where: {
        workspaceId: owner.workspace.id,
        userId: assigneeId,
        type: "task_assigned",
        entityId: taskId,
      },
    });
    expect(notification).not.toBeNull();
    notificationId = notification?.id ?? "";
  });

  it("关闭任务后再次关闭返回 409；审计日志累计", async () => {
    const before = await currentTask();
    const closed = await postCorrection({
      wid: owner.workspace.id,
      taskId,
      action: "close",
      reason: "预算口径已确认",
      expectedUpdatedAt: before.updatedAt.toISOString(),
    });
    expect(closed.status).toBe(200);
    expect((await currentTask()).status).toBe("done");

    const again = await postCorrection({
      wid: owner.workspace.id,
      taskId,
      action: "close",
      reason: "重复关闭",
      expectedUpdatedAt: (await currentTask()).updatedAt.toISOString(),
    });
    expect(again.status).toBe(409);

    const { prisma } = await import("@/lib/prisma");
    const execution = await prisma.agentExecution.findUniqueOrThrow({
      where: { id: executionId },
      select: { corrections: true },
    });
    expect((execution.corrections as unknown[]).length).toBe(4);
  });

  it("不属于本次执行的任务与空白原因被拒绝", async () => {
    const notInExecution = await postCorrection({
      wid: owner.workspace.id,
      taskId: "00000000-0000-4000-8000-000000000099",
      action: "close",
      reason: "x",
      expectedUpdatedAt: new Date().toISOString(),
    });
    expect(notInExecution.status).toBe(400);

    const emptyReason = await postCorrection({
      wid: owner.workspace.id,
      taskId,
      action: "close",
      reason: "   ",
      expectedUpdatedAt: new Date().toISOString(),
    });
    expect(emptyReason.status).toBe(400);
    expect(notificationId).toBeTruthy();
  });

  it("其他工作区的 token 不能纠偏本工作区任务", async () => {
    const response = await fetch(`${BASE}/ai/execution/${executionId}/corrections`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${outsider.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        wid: owner.workspace.id,
        taskId,
        action: "reschedule",
        dueDate: null,
        reason: "跨租户尝试",
        expectedUpdatedAt: new Date().toISOString(),
      }),
    });
    expect(response.status).toBe(403);
  });
});
