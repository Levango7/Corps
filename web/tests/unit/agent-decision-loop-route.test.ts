import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getUserId: vi.fn(),
  getWorkspaceContextV2: vi.fn(),
  requirePermission: vi.fn(),
  isAiConfigured: vi.fn(),
  checkRateLimit: vi.fn(),
  getDecisionLoop: vi.fn(),
  upsertDecisionLoop: vi.fn(),
  createWeeklyDecisionExecution: vi.fn(),
}));

vi.mock("@/lib/ai/shared", () => ({
  getUserId: mocks.getUserId,
  unauthorizedResponse: vi.fn(),
  isAiConfigured: mocks.isAiConfigured,
  aiNotConfiguredResponse: vi.fn(),
  aiQuotaExceededResponse: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ getWorkspaceContextV2: mocks.getWorkspaceContextV2 }));
vi.mock("@/lib/auth-response", () => ({ authFailure: vi.fn() }));
vi.mock("@/lib/api-messages", () => ({ apiMsg: (_req: unknown, key: string) => key }));
vi.mock("@/lib/permissions", () => ({ requirePermission: mocks.requirePermission }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: mocks.checkRateLimit }));
vi.mock("@/lib/red-metrics", () => ({ withRed: (fn: unknown) => fn }));
vi.mock("@/lib/ai/execution/decision-loop", () => ({
  getDecisionLoop: mocks.getDecisionLoop,
  upsertDecisionLoop: mocks.upsertDecisionLoop,
  createWeeklyDecisionExecution: mocks.createWeeklyDecisionExecution,
  DecisionLoopError: class DecisionLoopError extends Error {
    constructor(
      readonly status: number,
      message: string,
    ) {
      super(message);
      this.name = "DecisionLoopError";
    }
  },
}));

import { GET, PUT } from "@/app/api/v1/ai/execution/schedule/route";
import { POST } from "@/app/api/v1/ai/execution/schedule/run/route";

const wid = "00000000-0000-4000-8000-000000000001";
const nextRunAt = "2026-12-07T01:00:00.000Z";

function req(path: string, method = "GET", body?: Record<string, unknown>) {
  return new Request(`http://localhost${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }) as never;
}

describe("weekly decision loop API", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getUserId.mockResolvedValue("user-1");
    mocks.getWorkspaceContextV2.mockResolvedValue({
      ok: true,
      payload: { sub: "user-1" },
      member: { role: "member" },
    });
    mocks.requirePermission.mockResolvedValue(null);
    mocks.isAiConfigured.mockReturnValue(true);
    mocks.checkRateLimit.mockResolvedValue(null);
  });

  it("读取工作区周决策计划", async () => {
    const schedule = { id: "loop-1", enabled: true, nextRunAt };
    mocks.getDecisionLoop.mockResolvedValue(schedule);
    const response = await GET(req(`/api/v1/ai/execution/schedule?wid=${wid}`));
    expect(response.status).toBe(200);
    expect((await response.json()).data.schedule).toEqual(schedule);
    expect(mocks.getDecisionLoop).toHaveBeenCalledWith(wid, "user-1");
  });

  it("保存配置时校验未来时间并复用权限门禁", async () => {
    const schedule = { id: "loop-1", enabled: true, nextRunAt };
    mocks.upsertDecisionLoop.mockResolvedValue(schedule);
    const response = await PUT(
      req("/api/v1/ai/execution/schedule", "PUT", {
        wid,
        enabled: true,
        nextRunAt,
      }),
    );
    expect(response.status).toBe(200);
    expect(mocks.requirePermission).toHaveBeenCalledWith(
      expect.objectContaining({ member: { role: "member" } }),
      "documents",
      "create",
      expect.anything(),
    );
    expect(mocks.upsertDecisionLoop).toHaveBeenCalledWith(wid, "user-1", {
      enabled: true,
      nextRunAt,
    });
  });

  it("普通成员不能修改他人的周计划", async () => {
    mocks.getDecisionLoop.mockResolvedValue({ createdBy: "user-2" });
    const response = await PUT(
      req("/api/v1/ai/execution/schedule", "PUT", {
        wid,
        enabled: true,
        nextRunAt,
      }),
    );
    expect(response.status).toBe(403);
    expect(mocks.upsertDecisionLoop).not.toHaveBeenCalled();
  });

  it("立即运行时调用周决策服务和限流", async () => {
    mocks.createWeeklyDecisionExecution.mockResolvedValue({
      id: "execution-1",
      delegationId: "weekly-2026-11-30",
    });
    const response = await POST(req("/api/v1/ai/execution/schedule/run", "POST", { wid }));
    expect(response.status).toBe(200);
    expect(mocks.createWeeklyDecisionExecution).toHaveBeenCalledWith(wid, "user-1");
    expect(mocks.checkRateLimit).toHaveBeenCalled();
  });

  it("同一周由其他成员生成时返回 409", async () => {
    const mod = await import("@/lib/ai/execution/decision-loop");
    mocks.createWeeklyDecisionExecution.mockRejectedValue(
      new mod.DecisionLoopError(409, "already created"),
    );
    const response = await POST(req("/api/v1/ai/execution/schedule/run", "POST", { wid }));
    expect(response.status).toBe(409);
  });
});
