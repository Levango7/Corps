import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";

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
  suggest: vi.fn(),
  loadSources: vi.fn(),
  appendEvidence: vi.fn(),
}));

vi.mock("@/lib/ai/shared", () => ({
  getUserId: mocks.getUserId,
  unauthorizedResponse: vi.fn(),
  aiNotConfiguredResponse: vi.fn(),
  isAiConfigured: mocks.isAiConfigured,
  aiQuotaExceededResponse: vi.fn(),
}));
vi.mock("@/lib/ai/usage-middleware", () => ({ withUsageTracking: mocks.withUsageTracking }));
vi.mock("@/lib/ai/orchestrator", () => ({
  suggestOrchestrationWithUsage: mocks.suggest,
}));
vi.mock("@/lib/ai/execution/sources", () => ({
  EXECUTION_SOURCE_TYPES: ["meeting_minutes", "document"],
  EXECUTION_MAX_SOURCES: 3,
  ExecutionSourceError: class ExecutionSourceError extends Error {
    readonly status = 422;
    constructor(message = "selected material is unavailable") {
      super(message);
      this.name = "ExecutionSourceError";
    }
  },
  loadExecutionSources: mocks.loadSources,
  appendSourceEvidence: mocks.appendEvidence,
  assertSourceCitations: vi.fn(),
  assertCitationRange: vi.fn(),
  stripReservedEvidenceSection: (markdown: string) => markdown,
}));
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
const existing = {
  id: "execution-1",
  delegationId: "delegation-1",
  actorId: "user-1",
  status: "done",
};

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
    mocks.loadSources.mockResolvedValue({ refs: [], prompt: "" });
    mocks.appendEvidence.mockImplementation((markdown: string) => markdown);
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

  it("其他成员猜中 delegationId 时返回 409，不泄露原执行记录", async () => {
    mocks.findUnique.mockResolvedValue({ ...existing, actorId: "user-2" });
    const response = await POST(request(body));
    expect(response.status).toBe(409);
    expect((await response.json()).data).toBeNull();
    expect(mocks.withUsageTracking).not.toHaveBeenCalled();
    expect(mocks.isAiConfigured).not.toHaveBeenCalled();
  });

  it("并发唯一键冲突属于其他成员时同样返回 409", async () => {
    mocks.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...existing, actorId: "user-2" });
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
    mocks.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("unique constraint", {
        code: "P2002",
        clientVersion: "test",
      }),
    );
    const response = await POST(request(body));
    expect(response.status).toBe(409);
    expect((await response.json()).data).toBeNull();
  });

  it("合法计划写入 token 和待执行记录", async () => {
    mocks.findUnique.mockResolvedValue(null);
    mocks.withUsageTracking.mockResolvedValue({
      plan: {
        summary: "决策执行",
        reasoning: "形成文档并分派",
        actions: [
          {
            type: "createDocument",
            title: "决策文档",
            markdown: "# 决策",
            authorId: "member-2",
          },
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
    expect(data.plan.actions[0]?.authorId).toBeUndefined();
    expect(data.plan.actions.at(-1)?.type).toBe("notify");
  });

  it("指定材料时使用执行模式并在计划中保存来源证据", async () => {
    mocks.findUnique.mockResolvedValue(null);
    const ref = {
      type: "meeting_minutes",
      id: "00000000-0000-4000-8000-000000000010",
      title: "季度复盘",
      revision: "meeting_minutes",
      updatedAt: "2026-11-30T08:00:00.000Z",
      contentHash: "a".repeat(64),
      contentChars: 30,
      includedChars: 30,
      truncated: false,
    };
    mocks.loadSources.mockResolvedValue({ refs: [ref], prompt: "## 委托材料\n[S1] 季度复盘" });
    mocks.appendEvidence.mockReturnValue("# 决策\n\nS1 依据");
    mocks.withUsageTracking.mockImplementation(async (_params, fn) => (await fn()).result);
    mocks.suggest.mockResolvedValue({
      plan: {
        summary: "依据复盘形成决策",
        reasoning: "引用 S1",
        actions: [
          { type: "createDocument", title: "季度复盘决策", markdown: "# 决策 [S1]" },
          {
            type: "createTask",
            title: "跟进支付联调",
            description: "完成联调",
            priority: "high",
            assigneeId: "member-1",
          },
        ],
      },
      usage: { inputTokens: 200, outputTokens: 80 },
    });
    mocks.create.mockImplementation(async ({ data }) => ({ id: "execution-3", ...data }));

    const source = { type: "meeting_minutes", id: ref.id };
    const response = await POST(request({ ...body, sources: [source] }));
    expect(response.status).toBe(200);
    expect(mocks.loadSources).toHaveBeenCalledWith(body.wid, "user-1", "owner", [source]);
    expect(mocks.suggest).toHaveBeenCalledWith(body.wid, "user-1", body.input, {
      mode: "execution",
      sourcesMarkdown: "## 委托材料\n[S1] 季度复盘",
    });
    expect(mocks.appendEvidence).toHaveBeenCalledWith("# 决策 [S1]", [ref]);
    const data = (await response.json()).data;
    expect(data.sources).toEqual([ref]);
    expect(data.plan.actions[0].markdown).toContain("S1 依据");
  });

  it("缺少委托指令时 400，不读取材料也不调用模型", async () => {
    const response = await POST(request({ ...body, input: "" }));
    expect(response.status).toBe(400);
    expect(mocks.loadSources).not.toHaveBeenCalled();
    expect(mocks.withUsageTracking).not.toHaveBeenCalled();
  });

  it("材料不可读时 422，不调用模型", async () => {
    mocks.findUnique.mockResolvedValue(null);
    const mod = await import("@/lib/ai/execution/sources");
    mocks.loadSources.mockRejectedValue(new mod.ExecutionSourceError());
    const response = await POST(
      request({
        ...body,
        sources: [{ type: "document", id: "00000000-0000-4000-8000-000000000020" }],
      }),
    );
    expect(response.status).toBe(422);
    expect(mocks.withUsageTracking).not.toHaveBeenCalled();
  });

  it("材料类型或 UUID 非法时 400", async () => {
    const response = await POST(
      request({ ...body, sources: [{ type: "mail", id: "not-a-uuid" }] }),
    );
    expect(response.status).toBe(400);
    expect(mocks.loadSources).not.toHaveBeenCalled();
  });
});
