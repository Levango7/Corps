import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * 决策执行的 stub-provider E2E（真库，无真实模型/无外网）。
 *
 * 本地 HTTP 桩按 OpenAI Chat Completions 协议返回固定 JSON 计划，随后走真实的：
 *   route 校验 → withUsageTracking → claim/finalize → worker 认领 → executor 写产物
 *   → 人工纠偏路由改派 → 回滚 409（已改派任务）→ 新执行未被改派、回滚成功。
 *
 * 默认 CI 有 DATABASE_URL；本机没有 DATABASE_URL 时与其它真库用例一样 skip。
 */

const mocks = vi.hoisted(() => ({
  getUserId: vi.fn(),
  getWorkspaceContextV2: vi.fn(),
  requirePermission: vi.fn(),
  checkRateLimit: vi.fn(),
  trackServerEvent: vi.fn(),
  trackFirstExecutionActivation: vi.fn(),
}));

vi.mock("@/lib/ai/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai/shared")>();
  return { ...actual, getUserId: mocks.getUserId };
});
vi.mock("@/lib/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth")>();
  return { ...actual, getWorkspaceContextV2: mocks.getWorkspaceContextV2 };
});
vi.mock("@/lib/permissions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/permissions")>();
  return { ...actual, requirePermission: mocks.requirePermission };
});
vi.mock("@/lib/rate-limit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/rate-limit")>();
  return { ...actual, checkRateLimit: mocks.checkRateLimit };
});
vi.mock("@/lib/analytics-server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/analytics-server")>();
  return { ...actual, trackServerEvent: mocks.trackServerEvent };
});
vi.mock("@/lib/analytics-activation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/analytics-activation")>();
  return { ...actual, trackFirstExecutionActivation: mocks.trackFirstExecutionActivation };
});

const DB_URL = process.env.DATABASE_URL ?? process.env.RLS_SMOKE_OWNER_URL;
if (DB_URL && !process.env.DATABASE_URL) process.env.DATABASE_URL = DB_URL;
const describeDb = DB_URL ? describe : describe.skip;

type StubPlan = {
  summary: string;
  reasoning: string;
  actions: Array<Record<string, unknown>>;
};

type ExecutionResponseBody = {
  code?: number;
  message?: string;
  data?: { id: string; status: string } | null;
};

describeDb("决策执行 stub-provider E2E（真库）", () => {
  let prisma: (typeof import("@/lib/prisma"))["prisma"];
  let server: Server;
  let stubPlan: StubPlan;
  let ownerId = "";
  let memberId = "";
  let wid = "";
  let suffix = "";
  let stubModelCalls = 0;
  let postExecution: typeof import("@/app/api/v1/ai/execution/route").POST;
  let postCorrection: typeof import("@/app/api/v1/ai/execution/[id]/corrections/route").POST;
  let processAgentExecutionBatch: typeof import("@/lib/ai/execution/worker").processAgentExecutionBatch;
  let rollbackAgentExecution: typeof import("@/lib/ai/execution/rollback").rollbackAgentExecution;

  beforeAll(async () => {
    // 启动本地 OpenAI 兼容桩。只处理 chat/completions，generateText 走非流式请求。
    server = createServer(async (req, res) => {
      try {
        if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
          res.writeHead(404);
          res.end("not found");
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const requestBody = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
          model?: string;
        };
        stubModelCalls += 1;
        const content = JSON.stringify(stubPlan);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl-stub",
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model: requestBody.model ?? "stub-reasoner",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content },
                finish_reason: "stop",
              },
            ],
            usage: {
              prompt_tokens: 120,
              completion_tokens: 80,
              total_tokens: 200,
              completion_tokens_details: { reasoning_tokens: 0 },
            },
          }),
        );
      } catch (error) {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end(error instanceof Error ? error.message : String(error));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("stub server address unavailable");

    // 必须在 import 任何会加载 @/lib/ai/deepseek 的模块之前设置；模型客户端在模块加载时读 env。
    process.env.DEEPSEEK_API_KEY = "stub-e2e-key";
    process.env.DEEPSEEK_BASE_URL = `http://127.0.0.1:${address.port}/v1`;
    process.env.DEEPSEEK_REASONER_MODEL = "stub-reasoner";
    process.env.DEEPSEEK_CHAT_MODEL = "stub-chat";
    // G3 allowlist（fail-closed）：stub 的 host/模型必须显式放行，否则 isAiConfigured=false。
    process.env.AI_PROVIDER_ALLOWLIST = JSON.stringify([
      { name: "stub-e2e", host: "127.0.0.1", models: ["stub-chat", "stub-reasoner"] },
    ]);
    process.env.OPENAI_API_KEY = "";
    process.env.OPENAI_BASE_URL ||= "http://127.0.0.1:9/v1";
    process.env.BETTER_AUTH_SECRET ||= "stub-e2e-better-auth-secret-32chars";
    process.env.JWT_ACCESS_SECRET ||= "stub-e2e-access-secret-32chars-long";
    process.env.NEXT_PUBLIC_APP_URL ||= "http://localhost:3000";

    ({ prisma } = await import("@/lib/prisma"));
    ({ POST: postExecution } = await import("@/app/api/v1/ai/execution/route"));
    ({ POST: postCorrection } = await import("@/app/api/v1/ai/execution/[id]/corrections/route"));
    ({ processAgentExecutionBatch } = await import("@/lib/ai/execution/worker"));
    ({ rollbackAgentExecution } = await import("@/lib/ai/execution/rollback"));

    suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const owner = await prisma.user.create({
      data: { email: `exec-stub-owner-${suffix}@corps.test`, name: "张三" },
    });
    const member = await prisma.user.create({
      data: { email: `exec-stub-member-${suffix}@corps.test`, name: "李四" },
    });
    const workspace = await prisma.workspace.create({
      data: {
        name: "stub provider E2E 工作区",
        slug: `exec-stub-${suffix}`.slice(0, 50),
        ownerId: owner.id,
      },
    });
    await prisma.member.createMany({
      data: [
        { userId: owner.id, workspaceId: workspace.id, role: "owner" },
        { userId: member.id, workspaceId: workspace.id, role: "member" },
      ],
    });
    ownerId = owner.id;
    memberId = member.id;
    wid = workspace.id;

    stubPlan = {
      summary: "上线准备决策",
      reasoning: "根据委托形成上线准备决策，并把两项准备工作分派给成员。",
      actions: [
        {
          type: "createDocument",
          title: "上线准备决策",
          markdown:
            "# 上线准备决策\n\n## 结论\n完成上线前检查与回归验证后再安排上线。\n\n## 执行安排\n- 张三负责检查支付回调。\n- 李四负责执行上线前回归验证。\n\n## 待确认\n上线日期尚未确定，待负责人确认。",
        },
        {
          type: "createTask",
          title: "检查支付回调",
          description: "检查支付回调配置并确认无异常。",
          priority: "high",
          assigneeId: ownerId,
        },
        {
          type: "createTask",
          title: "执行上线前回归验证",
          description: "完成上线前回归验证并反馈结果。",
          priority: "medium",
          assigneeId: memberId,
        },
        {
          type: "notify",
          userId: memberId,
          message: "已为你分派上线前回归验证任务，请查收。",
        },
      ],
    };

    mocks.getUserId.mockResolvedValue(ownerId);
    mocks.getWorkspaceContextV2.mockResolvedValue({
      ok: true,
      payload: { sub: ownerId },
      member: { role: "owner" },
    });
    mocks.requirePermission.mockResolvedValue(null);
    mocks.checkRateLimit.mockResolvedValue(null);
    mocks.trackServerEvent.mockResolvedValue(undefined);
    mocks.trackFirstExecutionActivation.mockResolvedValue(undefined);
  }, 120_000);

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prisma && wid) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      await prisma.aiUsageLog.deleteMany({ where: { workspaceId: wid } }).catch(() => undefined);
      await prisma.workspace.deleteMany({ where: { id: wid } });
      await prisma.user.deleteMany({ where: { id: { in: [ownerId, memberId].filter(Boolean) } } });
    }
    await prisma?.$disconnect().catch(() => undefined);
  });

  async function counts() {
    const [documents, tasks, notifications] = await Promise.all([
      prisma.document.count({ where: { workspaceId: wid } }),
      prisma.task.count({ where: { workspaceId: wid } }),
      prisma.notification.count({ where: { workspaceId: wid } }),
    ]);
    return { documents, tasks, notifications };
  }

  async function startExecution(round: number) {
    const response = await postExecution(
      new NextRequest("http://localhost/api/v1/ai/execution", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          wid,
          delegationId: `stub-e2e-${suffix}-${round}`,
          input:
            "请根据工作区上下文形成上线准备决策，创建一份决策文档，为张三和李四各指派一项任务，并通知李四。",
          sources: [],
        }),
      }),
    );
    const body = (await response.json()) as ExecutionResponseBody;
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body.data?.status).toBe("pending");
    if (!body.data) throw new Error("execution id missing");
    return body.data.id;
  }

  it("固定 JSON 计划经真实 worker 落产物；改派后回滚 409，未改派执行回滚成功", async () => {
    const firstId = await startExecution(1);
    const stats = await processAgentExecutionBatch(10);
    expect(stats.claimed).toBeGreaterThanOrEqual(1);
    expect(stats.completed).toBeGreaterThanOrEqual(1);

    const first = await prisma.agentExecution.findUniqueOrThrow({ where: { id: firstId } });
    expect(first.status).toBe("done");

    const tasks = await prisma.task.findMany({
      where: { workspaceId: wid },
      orderBy: { createdAt: "asc" },
    });
    expect(await counts()).toEqual({ documents: 1, tasks: 2, notifications: 1 });
    expect(tasks).toHaveLength(2);
    const target = tasks.find((task) => task.title === "检查支付回调");
    expect(target).toBeDefined();
    if (!target) throw new Error("target task missing");
    expect(target.assigneeId).toBe(ownerId);
    expect(tasks.find((task) => task.title === "执行上线前回归验证")?.assigneeId).toBe(memberId);

    // 通过真实的纠偏路由把任务改派给李四（认证/权限 mock 为已登录 owner；其余走真实现）。
    const correction = await postCorrection(
      new NextRequest(`http://localhost/api/v1/ai/execution/${firstId}/corrections`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          wid,
          taskId: target.id,
          action: "reassign",
          assigneeId: memberId,
          reason: "stub E2E 改派验证",
          expectedUpdatedAt: target.updatedAt.toISOString(),
        }),
      }),
      { params: Promise.resolve({ id: firstId }) },
    );
    expect(correction.status, JSON.stringify(await correction.clone().json())).toBe(200);
    const changed = await prisma.task.findUniqueOrThrow({ where: { id: target.id } });
    expect(changed.assigneeId).toBe(memberId);
    const corrected = await prisma.agentExecution.findUniqueOrThrow({ where: { id: firstId } });
    expect(Array.isArray(corrected.corrections)).toBe(true);
    expect((corrected.corrections as unknown[]).length).toBe(1);

    const beforeBlocked = await counts();
    await expect(rollbackAgentExecution(wid, firstId, ownerId)).rejects.toMatchObject({
      status: 409,
      reason: "task_changed",
    });
    expect(await counts()).toEqual(beforeBlocked);

    // 新执行没有被改派：真 worker 完成、真回滚成功，仓库回到新执行之前的状态。
    const secondId = await startExecution(2);
    await processAgentExecutionBatch(10);
    const second = await prisma.agentExecution.findUniqueOrThrow({ where: { id: secondId } });
    expect(second.status).toBe("done");
    const beforeRollback = await counts();
    expect(beforeRollback).toEqual({ documents: 2, tasks: 4, notifications: 3 });

    const rolledBack = await rollbackAgentExecution(wid, secondId, ownerId);
    expect(rolledBack.status).toBe("rolled_back");
    expect(await counts()).toEqual(beforeBlocked);
    expect((await prisma.agentExecution.findUniqueOrThrow({ where: { id: firstId } })).status).toBe(
      "done",
    );
    // 两次执行各调用一次模型桩；没有真实网络/真实 API。
    expect(stubModelCalls).toBe(2);
  }, 120_000);
});
