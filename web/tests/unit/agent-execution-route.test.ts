import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getUserId: vi.fn(),
  getWorkspaceContextV2: vi.fn(),
  requirePermission: vi.fn(),
  runWithWorkspace: vi.fn(),
  runWithAuthOpTx: vi.fn(),
  findUnique: vi.fn(),
  create: vi.fn(),
  withUsageTracking: vi.fn(),
  isAiConfigured: vi.fn(),
  checkRateLimit: vi.fn(),
  assertExecutionMembers: vi.fn(),
}));

vi.mock("@/lib/ai/shared", () => ({
  getUserId: mocks.getUserId,
  unauthorizedResponse: vi.fn(),
  aiNotConfiguredResponse: vi.fn(),
  isAiConfigured: mocks.isAiConfigured,
  aiQuotaExceededResponse: vi.fn(),
}));
vi.mock("@/lib/ai/usage-middleware", () => ({ withUsageTracking: mocks.withUsageTracking }));
vi.mock("@/lib/ai/orchestrator", () => ({ suggestOrchestrationWithUsage: vi.fn() }));
vi.mock("@/lib/permissions", () => ({ requirePermission: mocks.requirePermission }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: mocks.checkRateLimit }));
vi.mock("@/lib/auth", () => ({
  getWorkspaceContextV2: mocks.getWorkspaceContextV2,
  runWithWorkspace: mocks.runWithWorkspace,
  runWithAuthOpTx: mocks.runWithAuthOpTx,
}));
vi.mock("@/lib/auth-response", () => ({ authFailure: vi.fn() }));
vi.mock("@/lib/api-messages", () => ({ apiMsg: (_req: unknown, key: string) => key }));
vi.mock("@/lib/red-metrics", () => ({ withRed: (fn: unknown) => fn }));
vi.mock("@/lib/ai/execution/plan", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/execution/plan")>()),
  assertExecutionMembers: mocks.assertExecutionMembers,
  resolveExecutionRecipients: vi.fn(async (_tx, _wid, actions) => actions),
}));

import { POST } from "@/app/api/v1/ai/execution/route";

function request(body: Record<string, unknown>) {
  return new Request("http://localhost/api/v1/ai/execution", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }) as never;
}

const body = {
  wid: "00000000-0000-4000-8000-000000000001",
  delegationId: "delegation-1",
  input: "形成决策并分派任务",
};
const existing = { id: "execution-1", delegationId: "delegation-1", status: "done" };

describe("decision execution API", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getUserId.mockResolvedValue("user-1");
    mocks.getWorkspaceContextV2.mockResolvedValue({
      ok: true,
      payload: { sub: "user-1" },
      member: { role: "owner" },
    });
    mocks.requirePermission.mockResolvedValue(null);
    mocks.isAiConfigured.mockReturnValue(true);
    mocks.checkRateLimit.mockResolvedValue(null);
    mocks.runWithAuthOpTx.mockImplementation(async (_tx, _op, fn) => fn(_tx));
    mocks.assertExecutionMembers.mockResolvedValue(undefined);
    mocks.runWithWorkspace.mockImplementation(async (_wid, fn) =>
      fn({ agentExecution: { findUnique: mocks.findUnique, create: mocks.create } }),
    );
  });

  it("同一 delegationId 直接复用记录，不再调用模型", async () => {
    mocks.findUnique.mockResolvedValue(existing);
    const response = await POST(request(body));
    expect(response.status).toBe(200);
    expect((await response.json()).data.id).toBe("execution-1");
    expect(mocks.withUsageTracking).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.isAiConfigured).not.toHaveBeenCalled();
  });

  it("合法计划写入 token 和待执行记录", async () => {
    mocks.findUnique.mockResolvedValue(null);
    mocks.withUsageTracking.mockResolvedValue({
      plan: {
        summary: "决策执行",
        reasoning: "形成文档并分派",
        actions: [
          { type: "createDocument", title: "决策文档", markdown: "# 决策" },
          {
            type: "createTask",
            title: "跟进",
            description: "完成跟进",
            priority: "high",
            assigneeId: "member-1",
          },
        ],
      },
      usage: { inputTokens: 100, outputTokens: 50 },
    });
    mocks.create.mockImplementation(async ({ data }) => ({ id: "execution-2", ...data }));
    const response = await POST(request(body));
    expect(response.status).toBe(200);
    const data = (await response.json()).data;
    expect(data.id).toBe("execution-2");
    expect(data.inputTokens).toBe(100);
    expect(data.outputTokens).toBe(50);
    expect(data.plan.actions).toHaveLength(3);
    expect(data.plan.actions.at(-1)?.type).toBe("notify");
  });
});
