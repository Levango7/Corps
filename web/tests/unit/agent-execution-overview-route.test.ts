import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getUserId: vi.fn(),
  getWorkspaceContextV2: vi.fn(),
  runWithWorkspace: vi.fn(),
  findExecutions: vi.fn(),
  findTasks: vi.fn(),
  findMembers: vi.fn(),
  authFailure: vi.fn(),
}));

vi.mock("@/lib/ai/shared", () => ({
  getUserId: mocks.getUserId,
  unauthorizedResponse: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({
  getWorkspaceContextV2: mocks.getWorkspaceContextV2,
  runWithWorkspace: mocks.runWithWorkspace,
}));
vi.mock("@/lib/auth-response", () => ({ authFailure: mocks.authFailure }));
vi.mock("@/lib/api-messages", () => ({ apiMsg: (_req: unknown, key: string) => key }));
vi.mock("@/lib/red-metrics", () => ({ withRed: (fn: unknown) => fn }));

import { GET } from "@/app/api/v1/ai/execution/overview/route";
import { OVERVIEW_MAX_EXECUTIONS } from "@/lib/ai/execution/overview";

const wid = "00000000-0000-4000-8000-000000000001";
const taskId = "00000000-0000-4000-8000-000000000012";

function request(query = `?wid=${wid}`) {
  return new Request(`http://localhost/api/v1/ai/execution/overview${query}`) as never;
}

function setRole(role: string) {
  mocks.getWorkspaceContextV2.mockResolvedValue({
    ok: true,
    payload: { sub: "user-1" },
    member: { role },
  });
}

const execution = {
  id: "00000000-0000-4000-8000-000000000010",
  delegationId: "weekly-2026-11-30",
  status: "done",
  plan: {
    summary: "预算决策",
    reasoning: "",
    actions: [{ type: "createTask", title: "复核预算" }],
  },
  results: { actions: [{ success: true, result: { id: taskId } }] },
  humanNote: "备注原文不应出现在总览",
  corrections: [],
  createdAt: new Date("2026-12-01T08:00:00.000Z"),
  finishedAt: new Date("2026-12-01T09:00:00.000Z"),
};

describe("decision cockpit overview route", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getUserId.mockResolvedValue("user-1");
    mocks.authFailure.mockReturnValue({ status: 403 });
    setRole("member");
    mocks.runWithWorkspace.mockImplementation(async (_wid, fn) =>
      fn({
        agentExecution: { findMany: mocks.findExecutions },
        task: { findMany: mocks.findTasks },
        member: { findMany: mocks.findMembers },
      }),
    );
    mocks.findExecutions.mockResolvedValue([execution]);
    mocks.findTasks.mockResolvedValue([
      {
        id: taskId,
        title: "复核预算",
        status: "todo",
        priority: "high",
        assigneeId: "user-1",
        dueDate: new Date("2026-11-30T00:00:00.000Z"),
        blocked: false,
        blockedReason: null,
        deletedAt: null,
        updatedAt: new Date("2026-12-01T09:00:00.000Z"),
      },
    ]);
    mocks.findMembers.mockResolvedValue([{ userId: "user-1", user: { name: "张三" } }]);
  });

  it("普通成员只聚合自己的执行，且不返回备注原文", async () => {
    const response = await GET(request());
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data.totals.executions).toBe(1);
    expect(body.data.tasks).toMatchObject({ tasks: 1, overdue: 1, completionRate: 0 });
    expect(body.data.attention[0]).toMatchObject({
      taskId,
      assigneeName: "张三",
      reason: "overdue",
    });
    expect(JSON.stringify(body)).not.toContain("备注原文不应出现在总览");
    expect(mocks.findExecutions).toHaveBeenCalledWith({
      where: {
        workspaceId: wid,
        status: { not: "planning" },
        createdAt: { gte: expect.any(Date) },
        actorId: "user-1",
      },
      orderBy: { createdAt: "desc" },
      take: OVERVIEW_MAX_EXECUTIONS + 1,
      select: {
        id: true,
        delegationId: true,
        status: true,
        plan: true,
        results: true,
        humanNote: true,
        corrections: true,
        createdAt: true,
        finishedAt: true,
      },
    });
  });

  it("owner/admin 保留全工作区聚合视角", async () => {
    setRole("admin");
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(mocks.findExecutions).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          workspaceId: wid,
          status: { not: "planning" },
          createdAt: { gte: expect.any(Date) },
        }),
      }),
    );
  });

  it("总览透传周回访覆盖率，但不返回 plan 里的原始回访标记", async () => {
    mocks.findExecutions.mockResolvedValue([
      {
        ...execution,
        plan: {
          ...execution.plan,
          followUpWeek: "weekly-2026-11-23",
          followUpHit: true,
        },
      },
    ]);
    const response = await GET(request());
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data.totals).toMatchObject({
      followUpAttempts: 1,
      followUpHits: 1,
      followUpRate: 100,
    });
    expect(JSON.stringify(body)).not.toContain("followUpWeek");
  });

  it("超过窗口上限时标记 truncated 并只聚合前 500 条", async () => {
    mocks.findExecutions.mockResolvedValue(
      Array.from({ length: OVERVIEW_MAX_EXECUTIONS + 1 }, (_, index) => ({
        ...execution,
        id: `exec-${index}`,
        delegationId: `deleg-${index}`,
        plan: { summary: `摘要${index}`, reasoning: "", actions: [] },
        results: null,
        humanNote: null,
        createdAt: new Date(Date.now() - index * 1000),
      })),
    );
    const response = await GET(request());
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data.totals.executions).toBe(OVERVIEW_MAX_EXECUTIONS);
    expect(body.data.totals.truncated).toBe(true);
    expect(body.data.recent).toHaveLength(10);
    expect(mocks.findTasks).not.toHaveBeenCalled();
  });

  it("畸形产物 ID 不触发 uuid 列查询", async () => {
    mocks.findExecutions.mockResolvedValue([
      {
        ...execution,
        plan: { summary: "", reasoning: "", actions: [{ type: "createTask" }] },
        results: { actions: [{ success: true, result: { id: "not-a-uuid" } }] },
      },
    ]);
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(mocks.findTasks).not.toHaveBeenCalled();
  });

  it("非成员在单测无 DB 环境下也被 403 拦截", async () => {
    mocks.getWorkspaceContextV2.mockResolvedValue({
      ok: false,
      status: 403,
      reason: "not_a_member",
    });
    const response = await GET(request());
    expect(response.status).toBe(403);
    expect(mocks.runWithWorkspace).not.toHaveBeenCalled();
  });

  it("查询层排除 planning：mock 只有按 where 过滤才返回非占位行", async () => {
    mocks.findExecutions.mockImplementation(
      async (args: { where: { status?: { not?: string } } }) =>
        args.where.status?.not === "planning"
          ? [execution]
          : [{ ...execution, id: "planning-exec", status: "planning" }],
    );
    const response = await GET(request());
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data.totals.executions).toBe(1);
    expect(body.data.recent[0].id).toBe(execution.id);
  });

  it("总览响应不泄露 plan/reasoning/results/sources 正文", async () => {
    mocks.findExecutions.mockResolvedValue([
      {
        ...execution,
        plan: {
          summary: "摘要",
          reasoning: "REASONING_SENTINEL",
          actions: [{ type: "createDocument", title: "文档", markdown: "DOC_SENTINEL" }],
        },
        results: {
          actions: [{ success: true, result: { id: taskId, extra: "RESULTS_SENTINEL" } }],
        },
        sources: [{ title: "SOURCE_SENTINEL" }],
      },
    ]);
    const response = await GET(request());
    expect(response.status).toBe(200);
    const blob = JSON.stringify(await response.json());
    expect(blob).not.toContain("REASONING_SENTINEL");
    expect(blob).not.toContain("DOC_SENTINEL");
    expect(blob).not.toContain("RESULTS_SENTINEL");
    expect(blob).not.toContain("SOURCE_SENTINEL");
  });

  it("非 UUID wid 返回 400", async () => {
    const response = await GET(request("?wid=not-a-uuid"));
    expect(response.status).toBe(400);
    expect(mocks.runWithWorkspace).not.toHaveBeenCalled();
  });
});
