import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getUserId: vi.fn(),
  getWorkspaceContextV2: vi.fn(),
  runWithWorkspace: vi.fn(),
  runWithAuthOpTx: vi.fn(),
  findFirst: vi.fn(),
  updateMany: vi.fn(),
  findTasks: vi.fn(),
  findDocuments: vi.fn(),
  findNotifications: vi.fn(),
  findMembers: vi.fn(),
  requirePermission: vi.fn(),
  checkPermission: vi.fn(),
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
vi.mock("@/lib/permissions", () => ({
  requirePermission: mocks.requirePermission,
  checkPermission: mocks.checkPermission,
}));

import { GET, PATCH } from "@/app/api/v1/ai/execution/[id]/route";

const wid = "00000000-0000-4000-8000-000000000001";
const executionId = "00000000-0000-4000-8000-000000000010";
const docId = "00000000-0000-4000-8000-000000000011";
const taskId = "00000000-0000-4000-8000-000000000012";
const notifId = "00000000-0000-4000-8000-000000000013";

function request(method: string, body?: unknown) {
  return new Request(`http://localhost/api/v1/ai/execution/${executionId}?wid=${wid}`, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }) as never;
}

function ctx() {
  return { params: Promise.resolve({ id: executionId }) } as never;
}

function setRole(role: string) {
  mocks.getWorkspaceContextV2.mockResolvedValue({
    ok: true,
    payload: { sub: "user-1" },
    member: { role },
  });
}

const plan = {
  summary: "预算复核",
  reasoning: "因为逾期",
  actions: [
    { type: "createDocument", title: "预算决策", markdown: "# 预算" },
    { type: "createTask", title: "复核预算", description: "", priority: "high" },
    { type: "notify", userId: "user-1", message: "请复核预算" },
  ],
};
const results = {
  actions: [
    { success: true, result: { id: docId } },
    { success: true, result: { id: taskId } },
    { success: true, result: { id: notifId } },
  ],
};

describe("execution runbook API", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getUserId.mockResolvedValue("user-1");
    mocks.requirePermission.mockResolvedValue(null);
    mocks.checkPermission.mockResolvedValue(true);
    setRole("member");
    mocks.runWithWorkspace.mockImplementation(async (_wid, fn) =>
      fn({
        agentExecution: { findFirst: mocks.findFirst, updateMany: mocks.updateMany },
        task: { findMany: mocks.findTasks },
        document: { findMany: mocks.findDocuments },
        notification: { findMany: mocks.findNotifications },
        member: { findMany: mocks.findMembers },
      }),
    );
    mocks.runWithAuthOpTx.mockImplementation(
      async (tx: unknown, _op: string, fn: (tx: unknown) => unknown) => fn(tx),
    );
    mocks.findFirst.mockResolvedValue(null);
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.findTasks.mockResolvedValue([]);
    mocks.findDocuments.mockResolvedValue([]);
    mocks.findNotifications.mockResolvedValue([]);
    mocks.findMembers.mockResolvedValue([]);
  });

  it("详情返回真实产物追踪、KPI 与备注编辑权", async () => {
    mocks.findFirst.mockResolvedValue({
      id: executionId,
      workspaceId: wid,
      actorId: "user-1",
      delegationId: "weekly-2026-11-30",
      input: "复核预算",
      plan,
      results,
      status: "done",
      humanNote: "采购任务指派错了人",
      lastError: null,
      inputTokens: 10,
      outputTokens: 20,
      createdAt: new Date("2026-12-01T00:00:00.000Z"),
      finishedAt: new Date("2026-12-01T00:01:00.000Z"),
    });
    mocks.findTasks.mockResolvedValue([
      {
        id: taskId,
        title: "复核预算",
        status: "todo",
        priority: "high",
        assigneeId: "user-1",
        dueDate: new Date("2026-12-03T00:00:00.000Z"),
        blocked: false,
        blockedReason: null,
        deletedAt: null,
        updatedAt: new Date("2026-12-01T00:01:00.000Z"),
      },
    ]);
    mocks.findDocuments.mockResolvedValue([
      { id: docId, title: "预算决策", updatedAt: new Date("2026-12-01T00:01:00.000Z") },
    ]);
    mocks.findNotifications.mockResolvedValue([
      {
        id: notifId,
        userId: "user-1",
        entityTitle: "请复核预算",
        read: false,
        createdAt: new Date("2026-12-01T00:01:00.000Z"),
      },
    ]);
    mocks.findMembers.mockResolvedValue([{ userId: "user-1", user: { name: "张三" } }]);

    const response = await GET(request("GET"), ctx());
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data.canEditNote).toBe(true);
    expect(body.data.canCorrectTasks).toBe(true);
    expect(body.data.canReassignTasks).toBe(false);
    expect(body.data.corrections).toEqual([]);
    expect(body.data.humanNote).toBe("采购任务指派错了人");
    expect(body.data.trace.actions).toHaveLength(3);
    expect(body.data.trace.actions[1].task.assigneeName).toBe("张三");
    expect(body.data.trace.actions[2].notification.read).toBe(false);
    expect(body.data.trace.kpi.tasks).toBe(1);
    // 台账只读任务字段，不读取描述。
    const select = mocks.findTasks.mock.calls[0]![0].select as Record<string, unknown>;
    expect(select).not.toHaveProperty("description");
    // 普通成员的详情查询必须带 actorId 与 planning 过滤，不能只靠 RLS。
    expect(mocks.findFirst.mock.calls[0]![0].where).toMatchObject({
      id: executionId,
      workspaceId: wid,
      status: { not: "planning" },
      actorId: "user-1",
    });
  });

  it("owner/admin 可审计他人执行，但 canEditNote 为 false", async () => {
    setRole("admin");
    mocks.findFirst.mockResolvedValue({
      id: executionId,
      workspaceId: wid,
      actorId: "user-2",
      delegationId: "other-exec",
      input: "x",
      plan: { summary: "", reasoning: "", actions: [] },
      results: null,
      status: "done",
      humanNote: "他人备注",
      lastError: null,
      inputTokens: 0,
      outputTokens: 0,
      createdAt: new Date("2026-12-01T00:00:00.000Z"),
      finishedAt: null,
    });
    mocks.findMembers.mockResolvedValue([{ userId: "user-1", user: { name: "张三" } }]);

    const response = await GET(request("GET"), ctx());
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data.humanNote).toBe("他人备注");
    expect(body.data.canEditNote).toBe(false);
    expect(body.data.canReassignTasks).toBe(true);
    expect(body.data.correctionAssignees).toEqual([{ id: "user-1", name: "张三" }]);
    expect(mocks.findFirst.mock.calls[0]![0].where).not.toHaveProperty("actorId");
  });

  it("畸形产物 ID 不触发 uuid 列查询，详情不 500", async () => {
    mocks.findFirst.mockResolvedValue({
      id: executionId,
      workspaceId: wid,
      actorId: "user-1",
      delegationId: "bad-artifact",
      input: "x",
      plan: { summary: "", reasoning: "", actions: [{ type: "createTask", title: "任务" }] },
      results: { actions: [{ success: true, result: { id: "not-a-uuid" } }] },
      status: "done",
      humanNote: null,
      lastError: null,
      inputTokens: 0,
      outputTokens: 0,
      createdAt: new Date("2026-12-01T00:00:00.000Z"),
      finishedAt: null,
    });

    const response = await GET(request("GET"), ctx());
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data.trace.actions[0].state).toBe("missing");
    expect(mocks.findTasks).not.toHaveBeenCalled();
    expect(mocks.findDocuments).not.toHaveBeenCalled();
    expect(mocks.findNotifications).not.toHaveBeenCalled();
  });

  it("畸形 plan 项保留索引，后续动作仍能查到真实产物", async () => {
    mocks.findFirst.mockResolvedValue({
      id: executionId,
      workspaceId: wid,
      actorId: "user-1",
      delegationId: "index-alignment",
      input: "x",
      plan: {
        summary: "",
        reasoning: "",
        actions: [null, { type: "createTask", title: "复核预算" }],
      },
      results: {
        actions: [
          { success: true, result: { id: docId } },
          { success: true, result: { id: taskId } },
        ],
      },
      status: "done",
      humanNote: null,
      lastError: null,
      inputTokens: 0,
      outputTokens: 0,
      createdAt: new Date("2026-12-01T00:00:00.000Z"),
      finishedAt: null,
    });
    mocks.findTasks.mockResolvedValue([
      {
        id: taskId,
        title: "复核预算",
        status: "todo",
        priority: "high",
        assigneeId: null,
        dueDate: null,
        blocked: false,
        blockedReason: null,
        deletedAt: null,
        updatedAt: new Date("2026-12-01T00:01:00.000Z"),
      },
    ]);

    const response = await GET(request("GET"), ctx());
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data.trace.actions[1].task.title).toBe("复核预算");
    expect(mocks.findTasks).toHaveBeenCalledWith(
      expect.objectContaining({ where: { workspaceId: wid, id: { in: [taskId] } } }),
    );
    expect(mocks.findDocuments).not.toHaveBeenCalled();
  });

  it("plan/sources 为畸形 JSON 时返回稳定空形状，前端不崩", async () => {
    mocks.findFirst.mockResolvedValue({
      id: executionId,
      workspaceId: wid,
      actorId: "user-1",
      delegationId: "malformed-plan",
      input: "x",
      plan: null,
      sources: { not: "an-array" },
      results: null,
      status: "done",
      humanNote: null,
      lastError: null,
      inputTokens: 0,
      outputTokens: 0,
      createdAt: new Date("2026-12-01T00:00:00.000Z"),
      finishedAt: null,
    });

    const response = await GET(request("GET"), ctx());
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data.plan).toEqual({ summary: "", reasoning: "", actions: [] });
    expect(body.data.sources).toEqual([]);
    expect(body.data.trace.actions).toEqual([]);
  });

  it("发起人可以写入人工备注", async () => {
    mocks.findFirst.mockResolvedValue({ actorId: "user-1" });
    const response = await PATCH(
      request("PATCH", { wid, humanNote: "  下周复核预算口径  " }),
      ctx(),
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data).toEqual({ id: executionId, humanNote: "下周复核预算口径" });
    // agent_executions 的写策略只对 cron op 开放；备注写入必须走 auth-op 事务。
    expect(mocks.runWithAuthOpTx).toHaveBeenCalledWith(
      expect.anything(),
      "cron",
      expect.any(Function),
    );
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: {
        id: executionId,
        workspaceId: wid,
        actorId: "user-1",
        status: { not: "planning" },
      },
      data: { humanNote: "下周复核预算口径" },
    });
  });

  it("空白备注等价于清空", async () => {
    mocks.findFirst.mockResolvedValue({ actorId: "user-1" });
    const response = await PATCH(request("PATCH", { wid, humanNote: "   \n\t  " }), ctx());
    expect(response.status).toBe(200);
    expect(mocks.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { humanNote: null } }),
    );
  });

  it("viewer 查看自己的执行时备注为只读", async () => {
    setRole("viewer");
    mocks.checkPermission.mockResolvedValue(false);
    mocks.findFirst.mockResolvedValue({
      id: executionId,
      workspaceId: wid,
      actorId: "user-1",
      delegationId: "viewer-exec",
      input: "x",
      plan: { summary: "", reasoning: "", actions: [] },
      results: null,
      status: "done",
      humanNote: "历史备注",
      lastError: null,
      inputTokens: 0,
      outputTokens: 0,
      createdAt: new Date("2026-12-01T00:00:00.000Z"),
      finishedAt: null,
    });

    const response = await GET(request("GET"), ctx());
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data.canEditNote).toBe(false);
    expect(body.data.humanNote).toBe("历史备注");
  });

  it("viewer 即使曾是发起人也不能写备注", async () => {
    setRole("viewer");
    mocks.requirePermission.mockResolvedValue({ status: 403 });
    const response = await PATCH(request("PATCH", { wid, humanNote: "只读" }), ctx());
    expect(response.status).toBe(403);
    expect(mocks.requirePermission).toHaveBeenCalledWith(
      expect.objectContaining({ member: { role: "viewer" } }),
      "ai",
      "update",
      expect.anything(),
    );
    expect(mocks.findFirst).not.toHaveBeenCalled();
  });

  it("owner/admin 不能代写他人的备注", async () => {
    setRole("admin");
    mocks.findFirst.mockResolvedValue({ actorId: "user-2" });
    const response = await PATCH(request("PATCH", { wid, humanNote: "代写" }), ctx());
    expect(response.status).toBe(403);
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it("普通成员对他人执行保持 404", async () => {
    mocks.findFirst.mockResolvedValue({ actorId: "user-2" });
    const response = await PATCH(request("PATCH", { wid, humanNote: "试探" }), ctx());
    expect(response.status).toBe(404);
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it("超过 500 码点拒绝写入", async () => {
    const response = await PATCH(request("PATCH", { wid, humanNote: "x".repeat(501) }), ctx());
    expect(response.status).toBe(400);
    expect(mocks.findFirst).not.toHaveBeenCalled();
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it("planning 占位不暴露给详情与备注", async () => {
    mocks.findFirst.mockResolvedValue(null);
    const detail = await GET(request("GET"), ctx());
    expect(detail.status).toBe(404);
    const patch = await PATCH(request("PATCH", { wid, humanNote: "备注" }), ctx());
    expect(patch.status).toBe(404);
    expect(mocks.findFirst.mock.calls[0]![0].where).toMatchObject({
      id: executionId,
      workspaceId: wid,
      status: { not: "planning" },
    });
  });

  it("非 uuid 执行 ID 直接 400", async () => {
    const response = await GET(
      new Request(`http://localhost/api/v1/ai/execution/not-a-uuid?wid=${wid}`) as never,
      { params: Promise.resolve({ id: "not-a-uuid" }) } as never,
    );
    expect(response.status).toBe(400);
  });
});
