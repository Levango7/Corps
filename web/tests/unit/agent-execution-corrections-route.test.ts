import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getUserId: vi.fn(),
  getWorkspaceContextV2: vi.fn(),
  runWithWorkspace: vi.fn(),
  runWithAuthOpTx: vi.fn(),
  requirePermission: vi.fn(),
  checkRateLimit: vi.fn(),
  findExecution: vi.fn(),
  findTask: vi.fn(),
  findMember: vi.fn(),
  createNotification: vi.fn(),
  queryRaw: vi.fn(),
  executeRaw: vi.fn(),
  txRejected: vi.fn(),
  emitWorkspaceEvent: vi.fn(),
  syncTaskToAllCalendars: vi.fn(),
  track: vi.fn(),
}));

vi.mock("@/lib/ai/shared", () => ({
  getUserId: mocks.getUserId,
  unauthorizedResponse: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({
  getWorkspaceContextV2: mocks.getWorkspaceContextV2,
  runWithWorkspace: mocks.runWithWorkspace,
  runWithAuthOpTx: mocks.runWithAuthOpTx,
}));
vi.mock("@/lib/auth-response", () => ({ authFailure: vi.fn() }));
vi.mock("@/lib/api-messages", () => ({ apiMsg: (_req: unknown, key: string) => key }));
vi.mock("@/lib/red-metrics", () => ({ withRed: (fn: unknown) => fn }));
vi.mock("@/lib/permissions", () => ({ requirePermission: mocks.requirePermission }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: mocks.checkRateLimit }));
vi.mock("@/lib/workspace-events", () => ({ emitWorkspaceEvent: mocks.emitWorkspaceEvent }));
vi.mock("@/lib/calendar/sync", () => ({
  syncTaskToAllCalendars: mocks.syncTaskToAllCalendars,
}));
vi.mock("@/lib/analytics-server", () => ({ trackServerEvent: mocks.track }));

import { POST } from "@/app/api/v1/ai/execution/[id]/corrections/route";

const wid = "00000000-0000-4000-8000-000000000001";
const executionId = "00000000-0000-4000-8000-000000000010";
const taskId = "00000000-0000-4000-8000-000000000012";
const assigneeId = "00000000-0000-4000-8000-000000000013";
const updatedAt = "2026-12-01T00:00:00.000Z";

function request(body: Record<string, unknown>) {
  return new Request(`http://localhost/api/v1/ai/execution/${executionId}/corrections`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }) as never;
}

function ctx() {
  return { params: Promise.resolve({ id: executionId }) } as never;
}

function body(overrides: Record<string, unknown> = {}) {
  return {
    wid,
    taskId,
    action: "reschedule",
    reason: "任务指错了人，改派给实际负责预算的同事",
    expectedUpdatedAt: updatedAt,
    dueDate: "2026-12-20T00:00:00.000Z",
    ...overrides,
  };
}

function setRole(role: string) {
  mocks.getWorkspaceContextV2.mockResolvedValue({
    ok: true,
    payload: { sub: "user-1" },
    member: { role, workspaceId: wid },
  });
}

function sqlOf(call: unknown[]): string {
  return Array.from(call[0] as TemplateStringsArray).join("?");
}

describe("execution correction API", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getUserId.mockResolvedValue("user-1");
    mocks.requirePermission.mockResolvedValue(null);
    mocks.checkRateLimit.mockResolvedValue(null);
    mocks.track.mockResolvedValue(undefined);
    setRole("owner");
    mocks.findExecution.mockResolvedValue({
      id: executionId,
      actorId: "user-1",
      status: "done",
      plan: {
        summary: "",
        reasoning: "",
        actions: [{ type: "createTask", title: "复核预算" }],
      },
      results: { actions: [{ success: true, result: { id: taskId } }] },
    });
    mocks.findTask.mockResolvedValue({
      id: taskId,
      title: "复核预算",
      status: "todo",
      assigneeId: "user-1",
      dueDate: new Date("2026-12-10T00:00:00.000Z"),
      deletedAt: null,
    });
    mocks.findMember.mockResolvedValue({ userId: assigneeId, user: { name: "李四" } });
    mocks.createNotification.mockResolvedValue({ count: 1 });
    mocks.queryRaw.mockImplementation(async (strings: TemplateStringsArray) => {
      const sql = strings.join("?");
      if (sql.includes("SELECT corrections")) return [{ corrections: [] }];
      if (sql.includes("UPDATE tasks")) return [{ id: taskId }];
      return [];
    });
    mocks.executeRaw.mockResolvedValue(1);
    mocks.syncTaskToAllCalendars.mockResolvedValue(undefined);
    mocks.runWithWorkspace.mockImplementation(async (_wid, fn) => {
      const tx = {
        agentExecution: { findFirst: mocks.findExecution },
        task: { findFirst: mocks.findTask },
        member: { findUnique: mocks.findMember },
        notification: { createMany: mocks.createNotification },
        $queryRaw: mocks.queryRaw,
        $executeRaw: mocks.executeRaw,
      };
      try {
        return await fn(tx);
      } catch (error) {
        // 真实 Prisma 在回调 reject 时回滚；记录回调确实抛错，用来区分“回滚”与“正常返回 404”。
        mocks.txRejected(error);
        throw error;
      }
    });
    mocks.runWithAuthOpTx.mockImplementation(
      async (tx: unknown, _op: string, fn: (tx: unknown) => unknown) => fn(tx),
    );
  });

  it("改期成功：任务更新与审计日志同事务提交", async () => {
    const response = await POST(request(body()), ctx());
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.data.correction).toMatchObject({
      taskId,
      action: "reschedule",
      reason: "任务指错了人，改派给实际负责预算的同事",
      to: { dueDate: "2026-12-20T00:00:00.000Z" },
    });
    const taskSql = sqlOf(mocks.queryRaw.mock.calls[0] as unknown[]);
    expect(taskSql).toContain("UPDATE tasks");
    expect(taskSql).toContain("updated_at >=");
    const auditSql = sqlOf(mocks.executeRaw.mock.calls[0] as unknown[]);
    expect(auditSql).toContain("UPDATE agent_executions");
    expect(String(mocks.executeRaw.mock.calls[0]![1])).toContain("实际负责预算");
    const lockSql = sqlOf(mocks.queryRaw.mock.calls[1] as unknown[]);
    expect(lockSql).toContain("SELECT corrections");
    expect(lockSql).toContain("status = 'done'");
    expect(mocks.runWithAuthOpTx).toHaveBeenCalledWith(
      expect.anything(),
      "cron",
      expect.any(Function),
    );
    expect(mocks.emitWorkspaceEvent).toHaveBeenCalled();
    expect(mocks.syncTaskToAllCalendars).toHaveBeenCalledWith(taskId, "user-1");
    expect(mocks.track).toHaveBeenCalledWith({
      userId: "user-1",
      workspaceId: wid,
      name: "decision_execution_corrected",
      props: { executionId, taskId, action: "reschedule" },
    });
  });

  it("成员不能改派；owner 改派会创建站内通知并写入姓名快照", async () => {
    setRole("member");
    const denied = await POST(request(body({ action: "reassign", assigneeId })), ctx());
    expect(denied.status).toBe(403);
    expect(mocks.runWithWorkspace).not.toHaveBeenCalled();

    setRole("owner");
    const response = await POST(request(body({ action: "reassign", assigneeId })), ctx());
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.data.correction.to).toMatchObject({
      assigneeId,
      assigneeName: "李四",
    });
    expect(mocks.createNotification).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          userId: assigneeId,
          type: "task_assigned",
          entityId: taskId,
        }),
      ],
    });
  });

  it("改派到同一负责人只记审计，不重复发站内通知", async () => {
    mocks.findTask.mockResolvedValue({
      id: taskId,
      title: "复核预算",
      status: "todo",
      assigneeId,
      dueDate: new Date("2026-12-10T00:00:00.000Z"),
      deletedAt: null,
    });
    const response = await POST(request(body({ action: "reassign", assigneeId })), ctx());
    expect(response.status).toBe(200);
    expect(mocks.createNotification).not.toHaveBeenCalled();
  });

  it("owner/admin 可纠正他人执行，普通成员跨 actor 按不可见处理", async () => {
    setRole("admin");
    mocks.findExecution.mockResolvedValueOnce({
      id: executionId,
      actorId: "user-2",
      status: "done",
      plan: { actions: [{ type: "createTask" }] },
      results: { actions: [{ success: true, result: { id: taskId } }] },
    });
    const admin = await POST(request(body()), ctx());
    expect(admin.status).toBe(200);
    expect(mocks.findExecution.mock.calls[0]![0].where).not.toHaveProperty("actorId");

    setRole("member");
    mocks.findExecution.mockResolvedValueOnce(null);
    const member = await POST(request(body()), ctx());
    expect(member.status).toBe(404);
    // 普通成员分支必须显式带 actorId，不能只靠执行行 RLS / 返回 null 的 mock。
    expect(mocks.findExecution.mock.calls[1]![0].where).toMatchObject({
      id: executionId,
      workspaceId: wid,
      actorId: "user-1",
    });
  });

  it("无 tasks:update 时返回 403，不进入事务", async () => {
    mocks.requirePermission.mockResolvedValue(
      new Response(JSON.stringify({ code: 403 }), { status: 403 }),
    );
    const response = await POST(request(body()), ctx());
    expect(response.status).toBe(403);
    expect(mocks.runWithWorkspace).not.toHaveBeenCalled();
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
  });

  it("被指派人不是成员返回 400；任务已删除返回 404", async () => {
    mocks.findMember.mockResolvedValueOnce(null);
    const invalidAssignee = await POST(request(body({ action: "reassign", assigneeId })), ctx());
    expect(invalidAssignee.status).toBe(400);
    expect(mocks.runWithAuthOpTx).not.toHaveBeenCalled();

    mocks.findTask.mockResolvedValueOnce({
      id: taskId,
      title: "复核预算",
      status: "todo",
      assigneeId: "user-1",
      dueDate: null,
      deletedAt: new Date("2026-12-02T00:00:00.000Z"),
    });
    const deletedTask = await POST(request(body()), ctx());
    expect(deletedTask.status).toBe(404);
  });

  it("执行未完成或任务不属于本次执行时拒绝写入", async () => {
    mocks.findExecution.mockResolvedValueOnce({
      id: executionId,
      actorId: "user-1",
      status: "processing",
      plan: { actions: [{ type: "createTask" }] },
      results: { actions: [{ success: true, result: { id: taskId } }] },
    });
    const notDone = await POST(request(body()), ctx());
    expect(notDone.status).toBe(409);

    mocks.findExecution.mockResolvedValueOnce({
      id: executionId,
      actorId: "user-1",
      status: "done",
      plan: { actions: [{ type: "createTask" }] },
      results: { actions: [{ success: true, result: { id: assigneeId } }] },
    });
    const invalidTarget = await POST(request(body()), ctx());
    expect(invalidTarget.status).toBe(400);
  });

  it("并发令牌失效返回 409，且不写审计", async () => {
    mocks.queryRaw.mockImplementation(async (strings: TemplateStringsArray) => {
      const sql = strings.join("?");
      if (sql.includes("UPDATE tasks")) return [];
      return [{ corrections: [] }];
    });
    const response = await POST(request(body()), ctx());
    expect(response.status).toBe(409);
    expect(mocks.executeRaw).not.toHaveBeenCalled();
  });

  it("审计行写入失败时抛错回滚，不以 404 掩盖部分提交", async () => {
    mocks.executeRaw.mockResolvedValue(0);
    const response = await POST(request(body()), ctx());
    expect(response.status).toBe(404);
    expect(mocks.txRejected).toHaveBeenCalledTimes(1);
  });

  it("空白/超长原因拒绝，折叠空白后不超长接受", async () => {
    const empty = await POST(request(body({ reason: "   " })), ctx());
    expect(empty.status).toBe(400);
    const long = await POST(request(body({ reason: "纠".repeat(301) })), ctx());
    expect(long.status).toBe(400);
    // 预检与写入使用同一套空白折叠语义：400 个空格 + 1 个字应通过。
    const spaced = await POST(request(body({ reason: `x${" ".repeat(400)}` })), ctx());
    expect(spaced.status).toBe(200);
    expect(mocks.runWithWorkspace).toHaveBeenCalledTimes(1);
  });

  it("限流命中时直接返回 429，不进入写事务", async () => {
    mocks.checkRateLimit.mockResolvedValue(
      new Response(JSON.stringify({ code: 429 }), { status: 429 }),
    );
    const response = await POST(request(body()), ctx());
    expect(response.status).toBe(429);
    expect(mocks.runWithWorkspace).not.toHaveBeenCalled();
  });
});
