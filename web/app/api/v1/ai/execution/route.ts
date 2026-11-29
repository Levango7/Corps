import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import {
  getUserId,
  unauthorizedResponse,
  aiNotConfiguredResponse,
  isAiConfigured,
  aiQuotaExceededResponse,
} from "@/lib/ai/shared";
import { withUsageTracking } from "@/lib/ai/usage-middleware";
import { suggestOrchestrationWithUsage } from "@/lib/ai/orchestrator";
import { requirePermission } from "@/lib/permissions";
import { checkRateLimit } from "@/lib/rate-limit";
import { getWorkspaceContextV2, runWithWorkspace, runWithAuthOpTx } from "@/lib/auth";
import { authFailure } from "@/lib/auth-response";
import { apiMsg } from "@/lib/api-messages";
import { withRed } from "@/lib/red-metrics";
import {
  assertExecutionMembers,
  assertExecutionPlan,
  resolveExecutionRecipients,
  ExecutionPlanError,
  EXECUTION_MAX_INPUT_TOKENS,
  EXECUTION_MAX_OUTPUT_TOKENS,
} from "@/lib/ai/execution/plan";

const postSchema = z.object({
  wid: z.string().uuid(),
  delegationId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  input: z.string().trim().min(1).max(2000),
});

async function postAgentExecution(req: NextRequest) {
  const userId = await getUserId(req);
  if (!userId) return unauthorizedResponse(req);

  let body: z.infer<typeof postSchema>;
  try {
    body = postSchema.parse(await req.json());
  } catch {
    return NextResponse.json(
      { code: 400, message: apiMsg(req, "invalidBody"), data: null },
      { status: 400 },
    );
  }

  const ctx = await getWorkspaceContextV2(req, body.wid);
  if (!ctx) {
    return NextResponse.json(
      { code: 500, message: apiMsg(req, "internalError"), data: null },
      { status: 500 },
    );
  }
  if (!ctx.ok) return authFailure(ctx, req);
  for (const [module, action] of [
    ["documents", "create"],
    ["tasks", "create"],
  ] as const) {
    const denied = await requirePermission(ctx, module, action, req);
    if (denied) return denied;
  }

  // 查重必须先于模型调用：重试不增加费用，也不产生第二份执行记录。
  const existing = await runWithWorkspace(body.wid, async (tx) =>
    tx.agentExecution.findUnique({
      where: {
        workspaceId_delegationId: { workspaceId: body.wid, delegationId: body.delegationId },
      },
    }),
  );
  if (existing) return NextResponse.json({ code: 200, data: existing, message: apiMsg(req, "ok") });
  if (!isAiConfigured()) return aiNotConfiguredResponse(req);

  const limited = await checkRateLimit(req, "ai-decision-execution", {
    windowMs: 60_000,
    max: 3,
  });
  if (limited) return limited;

  try {
    const tracked = await withUsageTracking(
      {
        workspaceId: body.wid,
        userId: ctx.payload.sub,
        capability: "decision_execution",
        model: "deepseek-reasoner",
      },
      async () => {
        const generated = await suggestOrchestrationWithUsage(
          body.wid,
          ctx.payload.sub,
          body.input,
        );
        return { result: generated, usage: generated.usage };
      },
    );
    if (!tracked.plan) {
      return NextResponse.json(
        { code: 502, message: apiMsg(req, "aiOutputFormatError"), data: null },
        { status: 502 },
      );
    }
    const inputTokens = tracked.usage?.inputTokens ?? 0;
    const outputTokens = tracked.usage?.outputTokens ?? 0;
    if (inputTokens > EXECUTION_MAX_INPUT_TOKENS || outputTokens > EXECUTION_MAX_OUTPUT_TOKENS) {
      return NextResponse.json(
        { code: 429, message: apiMsg(req, "aiQuotaExceeded"), data: null },
        { status: 429 },
      );
    }

    const actions = assertExecutionPlan(tracked.plan);
    const created = await runWithWorkspace(body.wid, async (tx) => {
      const resolvedActions = await resolveExecutionRecipients(tx, body.wid, actions);
      await assertExecutionMembers(tx, body.wid, resolvedActions);
      return runWithAuthOpTx(tx, "cron", async (tx2) =>
        tx2.agentExecution.create({
          data: {
            workspaceId: body.wid,
            delegationId: body.delegationId,
            actorId: ctx.payload.sub,
            input: body.input,
            plan: {
              summary: tracked.plan!.summary,
              reasoning: tracked.plan!.reasoning,
              actions: resolvedActions,
            },
            inputTokens,
            outputTokens,
          },
        }),
      );
    });
    return NextResponse.json({ code: 200, data: created, message: apiMsg(req, "ok") });
  } catch (error) {
    if (error instanceof ExecutionPlanError) {
      return NextResponse.json({ code: 422, message: error.message, data: null }, { status: 422 });
    }
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      const duplicate = await runWithWorkspace(body.wid, async (tx) =>
        tx.agentExecution.findUnique({
          where: {
            workspaceId_delegationId: { workspaceId: body.wid, delegationId: body.delegationId },
          },
        }),
      );
      if (duplicate) {
        return NextResponse.json({ code: 200, data: duplicate, message: apiMsg(req, "ok") });
      }
    }
    const quotaGuard = aiQuotaExceededResponse(req, error);
    if (quotaGuard) return quotaGuard;
    console.error("[POST ai/execution] error:", error);
    return NextResponse.json(
      { code: 500, message: apiMsg(req, "internalError"), data: null },
      { status: 500 },
    );
  }
}

async function getAgentExecutions(req: NextRequest) {
  const userId = await getUserId(req);
  if (!userId) return unauthorizedResponse(req);
  const wid = new URL(req.url).searchParams.get("wid");
  if (!wid || !z.string().uuid().safeParse(wid).success) {
    return NextResponse.json(
      { code: 400, message: apiMsg(req, "invalidBody"), data: null },
      { status: 400 },
    );
  }
  const ctx = await getWorkspaceContextV2(req, wid);
  if (!ctx) {
    return NextResponse.json(
      { code: 500, message: apiMsg(req, "internalError"), data: null },
      { status: 500 },
    );
  }
  if (!ctx.ok) return authFailure(ctx, req);
  const items = await runWithWorkspace(wid, async (tx) =>
    tx.agentExecution.findMany({
      where: { workspaceId: wid },
      orderBy: { createdAt: "desc" },
      take: 50,
    }),
  );
  return NextResponse.json({ code: 200, data: { items }, message: apiMsg(req, "ok") });
}

export const POST = withRed(postAgentExecution);
export const GET = withRed(getAgentExecutions);
