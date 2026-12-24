import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getUserId: vi.fn(),
  getWorkspaceContextV2: vi.fn(),
  runWithWorkspace: vi.fn(),
  requirePermission: vi.fn(),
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
vi.mock("@/lib/permissions", () => ({ requirePermission: mocks.requirePermission }));
vi.mock("@/lib/red-metrics", () => ({ withRed: (fn: unknown) => fn }));
vi.mock("@/lib/analytics-server", () => ({ trackServerEvent: mocks.track }));
vi.mock("@/lib/api-messages", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-messages")>();
  return { ...actual, apiMsg: (_req: unknown, key: string) => `msg:${key}` };
});
vi.mock("@/lib/ai/execution/rollback", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai/execution/rollback")>();
  return { ...actual, rollbackAgentExecution: mocks.rollback };
});

import { POST } from "@/app/api/v1/ai/execution/[id]/rollback/route";
import { ExecutionRollbackError } from "@/lib/ai/execution/rollback";

const wid = "00000000-0000-4000-8000-000000000001";
const executionId = "00000000-0000-4000-8000-000000000010";

function request() {
  return new Request(`http://localhost/api/v1/ai/execution/${executionId}/rollback`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ wid }),
  }) as never;
}

const ctx = { params: Promise.resolve({ id: executionId }) } as never;

describe("execution rollback API", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getUserId.mockResolvedValue("user-1");
    mocks.getWorkspaceContextV2.mockResolvedValue({
      ok: true,
      payload: { sub: "user-1" },
      member: { role: "owner", workspaceId: wid },
    });
    mocks.runWithWorkspace.mockResolvedValue({ actorId: "user-1" });
    mocks.requirePermission.mockResolvedValue(null);
  });

  it("把撤销冲突原因翻译成双语文案（409 + 对应文案键）", async () => {
    const cases = [
      ["document_changed", "rollbackDocumentChanged"],
      ["task_changed", "rollbackTaskChanged"],
      ["notification_changed", "rollbackNotificationChanged"],
      ["artifact_changed", "rollbackArtifactChanged"],
      ["not_reversible", "rollbackNotReversible"],
    ] as const;
    for (const [reason, key] of cases) {
      mocks.rollback.mockRejectedValueOnce(new ExecutionRollbackError(409, "raw conflict", reason));
      const res = await POST(request(), ctx);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ code: 409, message: `msg:${key}`, data: null });
    }
    expect(mocks.track).not.toHaveBeenCalled();
  });

  it("未映射的内部错误回退到原始 message（不误导为业务冲突）", async () => {
    mocks.rollback.mockRejectedValueOnce(
      new ExecutionRollbackError(500, "execution result has no artifact id", "missing_artifact"),
    );
    const res = await POST(request(), ctx);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      code: 500,
      message: "execution result has no artifact id",
      data: null,
    });
  });

  it("撤销成功返回 200 并记录回滚事件", async () => {
    mocks.rollback.mockResolvedValueOnce({ id: executionId, status: "rolled_back" });
    const res = await POST(request(), ctx);
    expect(res.status).toBe(200);
    expect(mocks.track).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "decision_execution_rolled_back",
        workspaceId: wid,
        props: { executionId },
      }),
    );
  });

  it("非发起人代撤销需要 documents/tasks 删除权限", async () => {
    mocks.runWithWorkspace.mockResolvedValue({ actorId: "other-user" });
    mocks.requirePermission.mockResolvedValueOnce(new Response("denied", { status: 403 }) as never);
    const res = await POST(request(), ctx);
    expect(res.status).toBe(403);
    expect(mocks.rollback).not.toHaveBeenCalled();
  });
});
