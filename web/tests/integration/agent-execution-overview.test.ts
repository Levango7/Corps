import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { overviewWindowStart } from "@/lib/ai/execution/overview";
import { BASE, registerUser, type RegisterResult } from "../helpers";

/**
 * 决策驾驶舱真库/真 HTTP：验证 8 周窗口、actor 边界、planning/旧执行排除与敏感字段不泄露。
 *
 * 单元测试 mock Prisma；本文件用真实 PostgreSQL 写执行/任务/成员，再走真实 API 读总览。
 */
const DB_URL = process.env.DATABASE_URL ?? process.env.RLS_SMOKE_OWNER_URL;
if (DB_URL && !process.env.DATABASE_URL) process.env.DATABASE_URL = DB_URL;
const describeDb = DB_URL ? describe : describe.skip;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

function cookieHeader(cookies: string[]) {
  return { Cookie: cookies.map((cookie) => cookie.split(";")[0]).join("; ") };
}

async function workspaceToken(cookies: string[], workspaceId: string): Promise<string> {
  const res = await fetch(`${BASE}/auth/refresh`, {
    method: "POST",
    headers: { ...cookieHeader(cookies), "Content-Type": "application/json" },
    body: JSON.stringify({ workspaceId }),
  });
  const setCookie = res.headers.getSetCookie?.() ?? [];
  return (
    setCookie
      .find((cookie) => cookie.startsWith("access_token="))
      ?.split("=")[1]
      ?.split(";")[0] ?? ""
  );
}

describeDb("决策驾驶舱（真库 + 真 HTTP）", () => {
  let owner: RegisterResult;
  let member: RegisterResult;
  let memberToken = "";
  let ownerExecutionId = "";
  let memberExecutionId = "";
  let planningExecutionId = "";
  let oldExecutionId = "";
  let boundaryExecutionId = "";
  let beforeWindowExecutionId = "";
  const taskIds: string[] = [];

  beforeAll(async () => {
    owner = await registerUser({ prefix: "cockpit", workspaceName: "决策驾驶舱工作区" });
    member = await registerUser({ prefix: "cockpit-member", workspaceName: "成员自有工作区" });
    const { prisma } = await import("@/lib/prisma");

    await prisma.member.create({
      data: { workspaceId: owner.workspace.id, userId: member.user.id, role: "member" },
    });
    memberToken = await workspaceToken(member.cookies, owner.workspace.id);
    expect(memberToken).toBeTruthy();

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

    const ownerExecution = await prisma.agentExecution.create({
      data: {
        workspaceId: owner.workspace.id,
        delegationId: `weekly-${new Date().toISOString().slice(0, 10)}`,
        actorId: owner.user.id,
        input: "驾驶舱集成探针",
        humanNote: "这条备注不应出现在总览响应",
        plan: {
          summary: "驾驶舱聚合",
          reasoning: "REASONING_SENTINEL",
          actions: [
            { type: "createTask", title: "已完成任务", description: "", priority: "medium" },
            { type: "createTask", title: "逾期任务", description: "", priority: "high" },
          ],
        },
        results: {
          actions: [
            { success: true, result: { id: doneTask.id, extra: "RESULTS_SENTINEL" } },
            { success: true, result: { id: overdueTask.id } },
          ],
        },
        sources: [{ title: "SOURCE_SENTINEL" }],
        status: "done",
        finishedAt: new Date(),
      },
    });
    ownerExecutionId = ownerExecution.id;

    const memberExecution = await prisma.agentExecution.create({
      data: {
        workspaceId: owner.workspace.id,
        delegationId: `member-${Date.now()}`,
        actorId: member.user.id,
        input: "成员驾驶舱探针",
        plan: { summary: "MEMBER_SUMMARY", reasoning: "", actions: [] },
        status: "done",
        finishedAt: new Date(),
      },
    });
    memberExecutionId = memberExecution.id;

    const planningExecution = await prisma.agentExecution.create({
      data: {
        workspaceId: owner.workspace.id,
        delegationId: `planning-${Date.now()}`,
        actorId: owner.user.id,
        input: "planning probe",
        plan: { summary: "PLANNING_SENTINEL", reasoning: "", actions: [] },
        status: "planning",
        leaseUntil: new Date(Date.now() + 30 * 60 * 1000),
      },
    });
    planningExecutionId = planningExecution.id;

    const oldExecution = await prisma.agentExecution.create({
      data: {
        workspaceId: owner.workspace.id,
        delegationId: `old-${Date.now()}`,
        actorId: owner.user.id,
        input: "old probe",
        plan: { summary: "OLD_SENTINEL", reasoning: "", actions: [] },
        status: "done",
        createdAt: new Date(Date.now() - 10 * WEEK_MS),
        finishedAt: new Date(Date.now() - 10 * WEEK_MS),
      },
    });
    oldExecutionId = oldExecution.id;

    // 窗口边界：起点后 1 小时应进入窗口；起点前 1 小时应被 created_at 过滤拒掉。
    const windowStart = overviewWindowStart(new Date());
    const boundaryExecution = await prisma.agentExecution.create({
      data: {
        workspaceId: owner.workspace.id,
        delegationId: `boundary-${Date.now()}`,
        actorId: owner.user.id,
        input: "boundary probe",
        plan: { summary: "BOUNDARY_SUMMARY", reasoning: "", actions: [] },
        status: "done",
        createdAt: new Date(windowStart.getTime() + 60 * 60 * 1000),
        finishedAt: new Date(windowStart.getTime() + 60 * 60 * 1000),
      },
    });
    boundaryExecutionId = boundaryExecution.id;

    const beforeWindowExecution = await prisma.agentExecution.create({
      data: {
        workspaceId: owner.workspace.id,
        delegationId: `before-window-${Date.now()}`,
        actorId: owner.user.id,
        input: "before window probe",
        plan: { summary: "BEFORE_WINDOW_SENTINEL", reasoning: "", actions: [] },
        status: "done",
        createdAt: new Date(windowStart.getTime() - 60 * 60 * 1000),
        finishedAt: new Date(windowStart.getTime() - 60 * 60 * 1000),
      },
    });
    beforeWindowExecutionId = beforeWindowExecution.id;
  });

  afterAll(async () => {
    const { prisma } = await import("@/lib/prisma");
    const ids = [
      ownerExecutionId,
      memberExecutionId,
      planningExecutionId,
      oldExecutionId,
      boundaryExecutionId,
      beforeWindowExecutionId,
    ].filter(Boolean);
    if (ids.length > 0) {
      await prisma.agentExecution.deleteMany({ where: { id: { in: ids } } });
    }
    if (taskIds.length > 0) await prisma.task.deleteMany({ where: { id: { in: taskIds } } });
    if (owner && member) {
      await prisma.member.deleteMany({
        where: { workspaceId: owner.workspace.id, userId: member.user.id },
      });
    }
  });

  it("owner 聚合 8 周窗口：排除 planning/旧执行，且不泄露备注/正文", async () => {
    const res = await fetch(`${BASE}/ai/execution/overview?wid=${owner.workspace.id}`, {
      headers: { Authorization: `Bearer ${owner.accessToken}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.totals.executions).toBe(3);
    expect(body.data.totals.done).toBe(3);
    expect(body.data.totals.weekly).toBe(1);
    expect(body.data.totals.truncated).toBe(false);
    expect(body.data.tasks).toMatchObject({ tasks: 2, completed: 1, overdue: 1 });
    expect(body.data.tasks.completionRate).toBe(50);
    expect(body.data.attention[0]).toMatchObject({
      taskId: taskIds[1],
      reason: "overdue",
    });

    const recentIds = body.data.recent.map((item: { id: string }) => item.id);
    expect(recentIds).toContain(ownerExecutionId);
    expect(recentIds).toContain(memberExecutionId);
    expect(recentIds).toContain(boundaryExecutionId);
    expect(recentIds).not.toContain(beforeWindowExecutionId);
    expect(recentIds).not.toContain(planningExecutionId);
    expect(recentIds).not.toContain(oldExecutionId);
    expect(
      body.data.recent.some((item: { summary: string }) => item.summary === "MEMBER_SUMMARY"),
    ).toBe(true);
    expect(
      body.data.recent.some((item: { summary: string }) => item.summary === "BOUNDARY_SUMMARY"),
    ).toBe(true);

    const blob = JSON.stringify(body);
    for (const sentinel of [
      "这条备注不应出现在总览响应",
      "REASONING_SENTINEL",
      "RESULTS_SENTINEL",
      "SOURCE_SENTINEL",
      "PLANNING_SENTINEL",
      "OLD_SENTINEL",
      "BEFORE_WINDOW_SENTINEL",
    ]) {
      expect(blob).not.toContain(sentinel);
    }
  });

  it("普通成员只聚合自己发起的执行，看不到 owner 的摘要", async () => {
    const res = await fetch(`${BASE}/ai/execution/overview?wid=${owner.workspace.id}`, {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.totals.executions).toBe(1);
    expect(body.data.totals.done).toBe(1);
    expect(body.data.tasks.tasks).toBe(0);
    expect(body.data.recent).toHaveLength(1);
    expect(body.data.recent[0].id).toBe(memberExecutionId);
    expect(JSON.stringify(body)).not.toContain("驾驶舱聚合");
    expect(JSON.stringify(body)).not.toContain("这条备注不应出现在总览响应");
  });

  it("跨工作区 token 被拒（成员资格授权由路由单测覆盖）", async () => {
    // 这里的 outsider token 绑定在自己的工作区，先被 token.wid 守卫拒绝；
    // “已绑定本工作区 token 但不是成员”的分支由路由单测 mock ctx.ok=false 覆盖。
    const outsider = await registerUser({ prefix: "cockpit-out", workspaceName: "外部工作区" });
    const res = await fetch(`${BASE}/ai/execution/overview?wid=${owner.workspace.id}`, {
      headers: { Authorization: `Bearer ${outsider.accessToken}` },
    });
    expect([401, 403, 404]).toContain(res.status);
  });
});
