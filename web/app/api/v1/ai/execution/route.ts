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
import { getWorkspaceContextV2, runWithWorkspace } from "@/lib/auth";
import { authFailure } from "@/lib/auth-response";
import { apiMsg } from "@/lib/api-messages";
import { withRed } from "@/lib/red-metrics";
import {
  assertExecutionMembers,
  assertExecutionPlan,
  resolveExecutionRecipients,
  executionAnswerTokens,
  ExecutionPlanError,
  EXECUTION_MAX_INPUT_TOKENS,
  EXECUTION_MAX_OUTPUT_TOKENS,
} from "@/lib/ai/execution/plan";
import {
  appendSourceEvidence,
  assertCitationRange,
  assertSourceCitations,
  stripReservedEvidenceSection,
  ExecutionSourceError,
  EXECUTION_MAX_SOURCES,
  EXECUTION_SOURCE_TYPES,
  loadExecutionSources,
} from "@/lib/ai/execution/sources";
import { assertNoPrivateCopy, PrivateCopyError } from "@/lib/ai/execution/private-copy";
import {
  acquireExecutionClaim,
  EXECUTION_CLAIM_STATUS,
  ExecutionClaimBusyError,
  ExecutionClaimOwnedByOtherError,
  failExecutionClaim,
  finalizeExecutionClaim,
  releaseExecutionClaim,
  type ExecutionClaim,
} from "@/lib/ai/execution/claim";

const executionSourceSchema = z.object({
  type: z.enum(EXECUTION_SOURCE_TYPES),
  id: z.string().uuid(),
});

const postSchema = z
  .object({
    wid: z.string().uuid(),
    delegationId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
    input: z.string().trim().min(1).max(2000),
    sources: z.array(executionSourceSchema).max(EXECUTION_MAX_SOURCES).default([]),
  })
  .refine((value) => !value.delegationId.startsWith("weekly-"), {
    message: "weekly delegation IDs are reserved for the decision loop",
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
    ["ai", "create"],
    ["documents", "create"],
    ["tasks", "create"],
  ] as const) {
    const denied = await requirePermission(ctx, module, action, req);
    if (denied) return denied;
  }

  // 查重必须先于模型调用：重试不增加费用，也不产生第二份执行记录。
  const existing = await runWithWorkspace(
    body.wid,
    async (tx) =>
      tx.agentExecution.findUnique({
        where: {
          workspaceId_delegationId: { workspaceId: body.wid, delegationId: body.delegationId },
        },
      }),
    ctx.payload.sub,
  );
  if (existing) {
    // delegationId 是客户端生成的，但幂等记录可能含决策文档正文与材料元数据。
    // 只允许原发起人重放；其他成员即使猜到 ID 也不能借此读取记录。
    if (existing.actorId !== ctx.payload.sub) {
      return NextResponse.json(
        { code: 409, message: apiMsg(req, "delegationConflict"), data: null },
        { status: 409 },
      );
    }
    // planning 是模型调用前的内部占位，不能当作成功结果重放；交给占位判定，
    // 新占位返回 409，租约过期的占位由同一发起人接管。
    if (existing.status !== EXECUTION_CLAIM_STATUS) {
      return NextResponse.json({ code: 200, data: existing, message: apiMsg(req, "ok") });
    }
  }
  if (!isAiConfigured()) return aiNotConfiguredResponse(req);

  const limited = await checkRateLimit(req, "ai-decision-execution", {
    windowMs: 60_000,
    max: 3,
  });
  if (limited) return limited;

  let claim: ExecutionClaim | null = null;
  try {
    // 材料在模型调用前读取；越权、跨工作区或已删除材料直接 422，不产生模型费用。
    const sourceBundle = await loadExecutionSources(
      body.wid,
      ctx.payload.sub,
      ctx.member.role,
      body.sources,
    );

    // 模型调用前先占住唯一键；并发重放只有一条能进入模型。
    const acquired = await acquireExecutionClaim({
      wid: body.wid,
      userId: ctx.payload.sub,
      delegationId: body.delegationId,
      input: body.input,
      sources: sourceBundle.refs as unknown as Prisma.InputJsonValue,
      now: new Date(),
    });
    if (acquired.kind === "existing") {
      return NextResponse.json({
        code: 200,
        data: acquired.row,
        message: apiMsg(req, "ok"),
      });
    }
    claim = acquired.claim;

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
          {
            mode: "execution",
            sourcesMarkdown: sourceBundle.prompt,
          },
        );
        return { result: generated, usage: generated.usage };
      },
    );
    if (!tracked.plan) {
      // 失败必须可审计：把占位推进为 dead_letter（而非删除），执行列表可见原因。
      // 语义分流：模型服务失败 ≠ 输出格式失败（此前一律显示「无法解析」，误导用户）。
      if (tracked.failure?.kind === "provider") {
        await failExecutionClaim({
          wid: body.wid,
          userId: ctx.payload.sub,
          claim,
          error: `AI provider error: ${tracked.failure.message}`,
        });
        claim = null;
        return NextResponse.json(
          { code: 503, message: apiMsg(req, "aiProviderError"), data: { reason: "provider" } },
          { status: 503 },
        );
      }
      await failExecutionClaim({
        wid: body.wid,
        userId: ctx.payload.sub,
        claim,
        error: tracked.failure?.message ?? "AI output could not be parsed",
      });
      claim = null;
      return NextResponse.json(
        { code: 502, message: apiMsg(req, "aiOutputFormatError"), data: null },
        { status: 502 },
      );
    }
    const inputTokens = tracked.usage?.inputTokens ?? 0;
    const outputTokens = tracked.usage?.outputTokens ?? 0;
    if (
      inputTokens > EXECUTION_MAX_INPUT_TOKENS ||
      executionAnswerTokens(tracked.usage) > EXECUTION_MAX_OUTPUT_TOKENS
    ) {
      await releaseExecutionClaim({ wid: body.wid, userId: ctx.payload.sub, claim });
      claim = null;
      return NextResponse.json(
        { code: 429, message: apiMsg(req, "aiQuotaExceeded"), data: null },
        { status: 429 },
      );
    }

    const sourceCount = sourceBundle.refs.length;
    assertCitationRange(tracked.plan.summary, sourceCount);
    assertCitationRange(tracked.plan.reasoning, sourceCount);
    const plannedActions = assertExecutionPlan(tracked.plan);
    for (const action of plannedActions) {
      if (action.type === "createDocument") {
        assertCitationRange(action.title, sourceCount);
        assertSourceCitations(action.markdown, sourceBundle.privateContents);
      } else if (action.type === "createTask") {
        assertCitationRange(action.title, sourceCount);
        assertCitationRange(action.description, sourceCount);
      } else if (action.type === "notify") {
        assertCitationRange(action.message, sourceCount);
      }
    }
    const actions = plannedActions.map((action) =>
      action.type === "createDocument"
        ? {
            ...action,
            markdown: appendSourceEvidence(
              stripReservedEvidenceSection(action.markdown),
              sourceBundle.refs,
            ),
          }
        : action,
    );
    // 确定性私密内容护栏：任务/通知不得出现材料原文的连续片段（决策文档引用不受限）。
    assertNoPrivateCopy(actions, sourceBundle.privateContents);
    const resolvedActions = await runWithWorkspace(
      body.wid,
      async (tx) => {
        const resolved = await resolveExecutionRecipients(tx, body.wid, actions);
        await assertExecutionMembers(tx, body.wid, resolved);
        return resolved;
      },
      ctx.payload.sub,
    );
    const created = await finalizeExecutionClaim({
      wid: body.wid,
      userId: ctx.payload.sub,
      claim,
      plan: {
        summary: tracked.plan!.summary,
        reasoning: tracked.plan!.reasoning,
        actions: resolvedActions,
      } as unknown as Prisma.InputJsonValue,
      sources: sourceBundle.refs as unknown as Prisma.InputJsonValue,
      inputTokens,
      outputTokens,
    });
    claim = null;
    return NextResponse.json({ code: 200, data: created, message: apiMsg(req, "ok") });
  } catch (error) {
    if (claim) {
      await releaseExecutionClaim({ wid: body.wid, userId: ctx.payload.sub, claim });
    }
    if (error instanceof ExecutionClaimBusyError) {
      return NextResponse.json(
        { code: 409, message: apiMsg(req, "delegationInProgress"), data: null },
        { status: 409 },
      );
    }
    if (error instanceof ExecutionClaimOwnedByOtherError) {
      return NextResponse.json(
        { code: 409, message: apiMsg(req, "delegationConflict"), data: null },
        { status: 409 },
      );
    }
    if (error instanceof PrivateCopyError) {
      return NextResponse.json(
        { code: 422, message: apiMsg(req, "executionPrivateCopy"), data: null },
        { status: 422 },
      );
    }
    if (error instanceof ExecutionSourceError) {
      return NextResponse.json(
        { code: 422, message: apiMsg(req, "executionSourceError"), data: null },
        { status: 422 },
      );
    }
    if (error instanceof ExecutionPlanError) {
      return NextResponse.json({ code: 422, message: error.message, data: null }, { status: 422 });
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
  // 执行记录含决策文档正文与产出详情，不能作为全工作区广播面。
  // owner/admin 保留审计视角，其他角色只看自己发起的委托。
  const isPrivileged = ctx.member.role === "owner" || ctx.member.role === "admin";
  const items = await runWithWorkspace(wid, async (tx) =>
    tx.agentExecution.findMany({
      where: {
        workspaceId: wid,
        // planning 是模型生成阶段的内部占位，不是用户可见的执行记录；
        // 失败/成功会转成 pending 或 dead_letter 后再出现。
        status: { not: EXECUTION_CLAIM_STATUS },
        ...(isPrivileged ? {} : { actorId: ctx.payload.sub }),
      },
      orderBy: { createdAt: "desc" },
      take: 50,
    }),
  );
  return NextResponse.json({ code: 200, data: { items }, message: apiMsg(req, "ok") });
}

export const POST = withRed(postAgentExecution);
export const GET = withRed(getAgentExecutions);
