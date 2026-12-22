import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getUserId: vi.fn(),
  getWorkspaceContextV2: vi.fn(),
  requirePermission: vi.fn(),
  runWithWorkspace: vi.fn(),
  findMany: vi.fn(),
  findFirst: vi.fn(),
  rollback: vi.fn(),
  track: vi.fn(),
}));

vi.mock("@/lib/ai/shared", () => ({
  getUserId: mocks.getUserId,
  unauthorizedResponse: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({
  getWorkspaceContextV2: mocks.getWorkspaceContextV2,
  runWithWorkspace: mocks.runWithWorkspace,
}));
vi.mock("@/lib/auth-response", () => ({ authFailure: vi.fn() }));
vi.mock("@/lib/api-messages", () => ({ apiMsg: (_req: unknown, key: string) => key }));
vi.mock("@/lib/red-metrics", () => ({ withRed: (fn: unknown) => fn }));
vi.mock("@/lib/permissions", () => ({ requirePermission: mocks.requirePermission }));
vi.mock("@/lib/ai/execution/rollback", () => ({
  rollbackAgentExecution: mocks.rollback,
  ExecutionRollbackError: class ExecutionRollbackError extends Error {},
}));
vi.mock("@/lib/analytics-server", () => ({ trackServerEvent: mocks.track }));

import { GET as listExecutions } from "@/app/api/v1/ai/execution/route";
import { GET as getExecution } from "@/app/api/v1/ai/execution/[id]/route";
import { POST as rollbackExecution } from "@/app/api/v1/ai/execution/[id]/rollback/route";

const wid = "00000000-0000-4000-8000-000000000001";
const executionId = "00000000-0000-4000-8000-000000000010";

function getRequest(path: string) {
  return new Request(path, { method: "GET" }) as never;
}

function rollbackRequest() {
  return new Request(`http://localhost/api/v1/ai/execution/${executionId}/rollback`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ wid }),
  }) as never;
}

function setRole(role: string) {
  mocks.getWorkspaceContextV2.mockResolvedValue({
    ok: true,
    payload: { sub: "user-1" },
    member: { role },
  });
}

describe("decision execution record access", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getUserId.mockResolvedValue("user-1");
    mocks.requirePermission.mockResolvedValue(null);
    mocks.findMany.mockResolvedValue([]);
    mocks.findFirst.mockResolvedValue(null);
    mocks.track.mockResolvedValue(undefined);
    mocks.runWithWorkspace.mockImplementation(async (_wid, fn) =>
      fn({ agentExecution: { findMany: mocks.findMany, findFirst: mocks.findFirst } }),
    );
  });

  it("普通成员只能列出自己发起的执行记录", async () => {
    setRole("member");
    const response = await listExecutions(
      getRequest(`http://localhost/api/v1/ai/execution?wid=${wid}`),
    );
    expect(response.status).toBe(200);
    expect(mocks.findMany).toHaveBeenCalledWith({
      where: { workspaceId: wid, status: { not: "planning" }, actorId: "user-1" },
      orderBy: { createdAt: "desc" },
      take: 50,
    });
  });

  it("owner/admin 保留全工作区审计视角", async () => {
    setRole("admin");
    const response = await listExecutions(
      getRequest(`http://localhost/api/v1/ai/execution?wid=${wid}`),
    );
    expect(response.status).toBe(200);
    expect(mocks.findMany).toHaveBeenCalledWith({
      where: { workspaceId: wid, status: { not: "planning" } },
      orderBy: { createdAt: "desc" },
      take: 50,
    });
  });

  it("普通成员读取他人的执行详情按不存在处理", async () => {
    setRole("member");
    const response = await getExecution(
      getRequest(`http://localhost/api/v1/ai/execution/${executionId}?wid=${wid}`),
      { params: Promise.resolve({ id: executionId }) } as never,
    );
    expect(response.status).toBe(404);
    expect(mocks.findFirst).toHaveBeenCalledWith({
      where: {
        id: executionId,
        workspaceId: wid,
        status: { not: "planning" },
        actorId: "user-1",
      },
    });
  });

  it("普通成员不能撤销他人的执行记录", async () => {
    setRole("member");
    mocks.findFirst.mockResolvedValue({ actorId: "user-2" });
    const response = await rollbackExecution(rollbackRequest(), {
      params: Promise.resolve({ id: executionId }),
    } as never);
    expect(response.status).toBe(404);
    expect(mocks.rollback).not.toHaveBeenCalled();
  });

  it("发起人撤销自己的执行不受日常删除权限限制", async () => {
    setRole("member");
    mocks.findFirst.mockResolvedValue({ actorId: "user-1" });
    mocks.requirePermission.mockResolvedValue({ status: 403 });
    mocks.rollback.mockResolvedValue({ id: executionId, status: "rolled_back" });
    const response = await rollbackExecution(rollbackRequest(), {
      params: Promise.resolve({ id: executionId }),
    } as never);
    expect(response.status).toBe(200);
    expect(mocks.requirePermission).not.toHaveBeenCalled();
    expect(mocks.rollback).toHaveBeenCalledWith(wid, executionId, "user-1");
    expect(mocks.track).toHaveBeenCalledWith({
      userId: "user-1",
      workspaceId: wid,
      name: "decision_execution_rolled_back",
      props: { executionId },
    });
  });

  it("owner/admin 代他人撤销时显式走 allowProxy，并先校验文档/任务删除权限", async () => {
    setRole("admin");
    mocks.findFirst.mockResolvedValue({ actorId: "user-2" });
    mocks.rollback.mockResolvedValue({ id: executionId, status: "rolled_back" });
    const response = await rollbackExecution(rollbackRequest(), {
      params: Promise.resolve({ id: executionId }),
    } as never);
    expect(response.status).toBe(200);
    expect(mocks.requirePermission).toHaveBeenCalledTimes(2);
    expect(mocks.rollback).toHaveBeenCalledWith(wid, executionId, "user-1", {
      allowProxy: true,
    });
  });
});
