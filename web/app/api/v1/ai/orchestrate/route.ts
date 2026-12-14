// POST /api/v1/ai/orchestrate — AI 跨能力联动方案生成（非流式）
// 输入：{ wid, userRequest?, decisionId? }
// 输出：{ code: 200, data: { planId, summary, reasoning, actions } }
// 速率限制：3/min
//
// PATCH /api/v1/ai/orchestrate — 执行用户确认的联动方案
// 输入：{ wid, planId, selectedIndices? }
// 输出：{ code: 200, data: { success, results } }
// 速率限制：5/min
//
// ─── 安全模型（2026-12-02 重构）───
// 旧模型：POST 生成方案后只把 actions 回给客户端，PATCH 再由客户端把 actions 传回来执行。
//   ⇒ "用户确认"这一事实只存在于客户端，服务端既无法验证、也拿不到"方案被提议过"的记录；
//   ⇒ 客户端可以提交服务端从未提议过的任意 actions（等于开了一个通用写 API）。
// 新模型：**方案落库，服务端持有**（表 ai_execution_plans，状态机 proposed → executing →
//   executed/rejected）。PATCH 只接受 planId，服务端执行的是**自己持有的** actions；
//   客户端至多通过 selectedIndices 选择执行其中哪几个（子集，不是新内容）。
//   另：含业务写动作的方案必须绑定一条已存在的决策（decisionId），否则执行被拒。
//
// DEEPSEEK_API_KEY 未配置时返回 503。

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import {
  getUserId,
  unauthorizedResponse,
  aiNotConfiguredResponse,
  isAiConfigured,
  aiQuotaExceededResponse,
} from "@/lib/ai/shared";
import { withUsageTracking } from "@/lib/ai/usage-middleware";
import {
  suggestOrchestrationWithUsage,
  executeOrchestration,
  validateActionFields,
  type OrchestrationFailure,
  type OrchestrationPlan,
} from "@/lib/ai/orchestrator";
import type { AiAction, AiActionResult } from "@/lib/ai/executor";
import { resolveDecisionAnchor, actionsRequireDecisionAnchor } from "@/lib/ai/decision-binding";
import { requirePermission } from "@/lib/permissions";
import { checkRateLimit } from "@/lib/rate-limit";
import { apiMsg } from "@/lib/api-messages";
import { getWorkspaceContextV2, runWithWorkspace } from "@/lib/auth";
import { authFailure } from "@/lib/auth-response";
import { withRed } from "@/lib/red-metrics";

/** 方案有效期：30 分钟。过期未确认即失效，避免"搁置的方案被后来执行" */
const PLAN_TTL_MS = 30 * 60 * 1000;

// ─── POST schema：生成联动方案 ───
const postSchema = z.object({
  wid: z.string().uuid(),
  userRequest: z.string().max(500).optional(),
  /** 决策锚点：含业务写动作的方案必填（执行前判定，生成阶段可先不带） */
  decisionId: z.string().uuid().optional(),
});

// ─── PATCH schema：执行联动方案 ───
// 2026-12-02：actions 不再由客户端提供。保留 actions 字段只为兼容旧客户端——
// 服务端会忽略它并在日志里记一笔；**没有 planId 一律 403**（服务端没有可确认的方案）。
const actionSchema = z
  .object({
    type: z.enum([
      "createTask",
      "notify",
      "createDocument",
      "scheduleMeeting",
      "updateTaskStatus",
      "createDecision",
      "sendAnnouncement",
    ]),
  })
  .passthrough();
const patchSchema = z.object({
  wid: z.string().uuid(),
  /** 服务端持有的方案 ID（必填，缺失即 403） */
  planId: z.string().uuid().optional(),
  /** 旧客户端兼容字段：服务端忽略 */
  actions: z.array(actionSchema).min(1).max(5).optional(),
  /** 执行服务端持有方案中的哪几个（按服务端 actions 的下标） */
  selectedIndices: z.array(z.number().int().min(0)).max(5).optional(),
});

/**
 * POST — 生成跨能力联动方案（并落库为服务端持有的方案）。
 *
 * 认证 → AI 配置检查 → 速率限制 → body 校验 → 工作区上下文校验 → suggestOrchestration → 落库
 */
async function postAiOrchestrate(req: NextRequest) {
  // 1) 认证
  const userId = await getUserId(req);
  if (!userId) return unauthorizedResponse(req);

  // 2) AI 服务配置检查
  if (!isAiConfigured()) return aiNotConfiguredResponse(req);

  // 3) 速率限制：每分钟 3 次
  const limited = await checkRateLimit(req, "ai-orchestrate-suggest", {
    windowMs: 60_000,
    max: 3,
  });
  if (limited) return limited;

  // 4) body 校验
  let body: z.infer<typeof postSchema>;
  try {
    body = postSchema.parse(await req.json());
  } catch (e) {
    const quotaGuard = aiQuotaExceededResponse(req, e);
    if (quotaGuard) return quotaGuard;
    if (e instanceof z.ZodError) {
      return NextResponse.json(
        {
          code: 400,
          message: e.issues[0]?.message ?? apiMsg(req, "validationFailed"),
          data: null,
        },
        { status: 400 },
      );
    }
    return NextResponse.json(
      { code: 400, message: apiMsg(req, "invalidBody"), data: null },
      { status: 400 },
    );
  }

  // 5) 工作区上下文校验（成员资格）
  const ctx = await getWorkspaceContextV2(req, body.wid);
  if (!ctx)
    // V2 契约上从不返回 null（见 lib/auth.ts 的 WorkspaceContextV2 文档：
    // "调用方遇到 null 应按 500 处理（fail-closed，不可当作 401 重试）"）。
    return NextResponse.json(
      { code: 500, message: apiMsg(req, "internalError"), data: null },
      { status: 500 },
    );
  if (!ctx.ok) return authFailure(ctx, req);

  // 6) 生成联动方案
  try {
    // withUsageTracking 包装 suggestOrchestrationWithUsage：usage 由内部透出
    // （2026-11-07 计量修复：此前 usage 被丢弃，token 数恒为 0——审计 agent.md ④-P1-3）
    let failure: OrchestrationFailure | undefined;
    const tracked = await withUsageTracking(
      {
        workspaceId: body.wid,
        userId: ctx.payload.sub,
        capability: "orchestrate",
        model: "deepseek-reasoner",
      },
      async () => {
        const res = await suggestOrchestrationWithUsage(
          body.wid,
          ctx.payload.sub,
          body.userRequest,
        );
        failure = res.failure;
        return { result: res.plan, usage: res.usage };
      },
    );

    if (!tracked) {
      // 与决策执行同口径：上游模型失败和输出格式失败是两种语义，不可混报。
      if (failure?.kind === "provider") {
        return NextResponse.json(
          { code: 503, message: apiMsg(req, "aiProviderError"), data: { reason: "provider" } },
          { status: 503 },
        );
      }
      if (failure?.kind === "format") {
        return NextResponse.json(
          { code: 502, message: apiMsg(req, "aiOutputFormatError"), data: null },
          { status: 502 },
        );
      }
      return NextResponse.json(
        { code: 500, message: apiMsg(req, "internalError"), data: null },
        { status: 500 },
      );
    }

    const plan = tracked as OrchestrationPlan;

    // 6.5) 决策锚点前置校验：**生成阶段就拒**，而不是等用户点执行才失败。
    //      方案若含写业务对象的动作而请求未带 decisionId ⇒ 403（前端据此提示选决策）。
    if (actionsRequireDecisionAnchor(plan.actions) && !body.decisionId) {
      console.warn(
        `[POST ai/orchestrate] 拒绝：方案含写操作但未绑定决策 wid=${body.wid} actions=${plan.actions.length}`,
      );
      return NextResponse.json(
        { code: 403, message: apiMsg(req, "aiWriteRequiresDecision"), data: null },
        { status: 403 },
      );
    }

    // 7) 落库为服务端持有的方案（确认态的载体）。
    //    决策锚点：若客户端给了 decisionId，先校验它属于本工作区——不校验就存，
    //    等于把一个可能跨租户的 id 写进审计链。
    const anchor = body.decisionId
      ? await runWithWorkspace(
          body.wid,
          (tx) => resolveDecisionAnchor(body.wid, body.decisionId, tx),
          ctx.payload.sub,
        )
      : null;
    if (anchor && !anchor.ok) {
      return NextResponse.json(
        {
          code: 403,
          message: apiMsg(
            req,
            anchor.code === "missing" ? "aiWriteRequiresDecision" : "aiDecisionInvalid",
          ),
          data: null,
        },
        { status: 403 },
      );
    }

    const expiresAt = new Date(Date.now() + PLAN_TTL_MS);
    const stored = await runWithWorkspace(
      body.wid,
      (tx) =>
        tx.aiExecutionPlan.create({
          data: {
            workspaceId: body.wid,
            userId: ctx.payload.sub,
            decisionId: anchor?.ok ? anchor.decisionId : null,
            status: "proposed",
            actions: plan.actions as unknown as object[],
            summary: plan.summary,
            reasoning: plan.reasoning,
            expiresAt,
          },
          select: { id: true },
        }),
      ctx.payload.sub,
    );

    return NextResponse.json({
      code: 200,
      data: { planId: stored.id, ...plan },
    });
  } catch (error) {
    const quotaGuard = aiQuotaExceededResponse(req, error);
    if (quotaGuard) return quotaGuard;
    console.error("[POST ai/orchestrate] error:", error);
    return NextResponse.json(
      { code: 500, message: apiMsg(req, "internalError"), data: null },
      { status: 500 },
    );
  }
}

/**
 * PATCH — 执行用户确认的联动方案。
 *
 * 认证 → 速率限制 → body 校验 → 工作区上下文校验 → 取服务端持有的方案 → 校验归属/状态 →
 * 认领执行（原子状态转移）→ 权限矩阵 → 执行 → 回写结果。
 */
async function patchAiOrchestrate(req: NextRequest) {
  // 1) 认证
  const userId = await getUserId(req);
  if (!userId) return unauthorizedResponse(req);

  // 2) AI 服务配置检查放在权限门禁之后（见步骤 7.5）：
  //    "调用者有没有权限写"与"服务端有没有配 AI"是两件事，先答后者会让无 key 环境
  //    （含 CI）永远测不到鉴权分支，只返回 503。
  // 3) 速率限制：每分钟 5 次
  const limited = await checkRateLimit(req, "ai-orchestrate-execute", {
    windowMs: 60_000,
    max: 5,
  });
  if (limited) return limited;

  // 4) body 校验
  let body: z.infer<typeof patchSchema>;
  try {
    body = patchSchema.parse(await req.json());
  } catch (e) {
    const quotaGuard = aiQuotaExceededResponse(req, e);
    if (quotaGuard) return quotaGuard;
    if (e instanceof z.ZodError) {
      return NextResponse.json(
        {
          code: 400,
          message: e.issues[0]?.message ?? apiMsg(req, "validationFailed"),
          data: null,
        },
        { status: 400 },
      );
    }
    return NextResponse.json(
      { code: 400, message: apiMsg(req, "invalidBody"), data: null },
      { status: 400 },
    );
  }

  // 4.5) **没有服务端持有的方案 ⇒ 403**（这是"未经确认的执行"）。
  //      旧客户端会把 actions 直接传回来；那条路径已关闭——客户端提供的动作
  //      服务端无从验证是否被提议过，等于开了一个通用写 API。
  if (!body.planId) {
    console.warn(
      `[PATCH ai/orchestrate] 拒绝：缺少 planId（服务端持有的方案引用）wid=${body.wid} ` +
        `legacyActions=${body.actions ? body.actions.length : 0}`,
    );
    return NextResponse.json(
      {
        code: 403,
        message: apiMsg(req, "aiPlanNotConfirmed"),
        data: null,
      },
      { status: 403 },
    );
  }
  if (body.actions) {
    console.warn(
      `[PATCH ai/orchestrate] 忽略客户端提交的 actions（服务端以自持方案为准）planId=${body.planId}`,
    );
  }

  // 5) 工作区上下文校验（成员资格）
  const ctx = await getWorkspaceContextV2(req, body.wid);
  if (!ctx)
    // V2 契约上从不返回 null（见 lib/auth.ts 的 WorkspaceContextV2 文档：
    // "调用方遇到 null 应按 500 处理（fail-closed，不可当作 401 重试）"）。
    return NextResponse.json(
      { code: 500, message: apiMsg(req, "internalError"), data: null },
      { status: 500 },
    );
  if (!ctx.ok) return authFailure(ctx, req);

  // 6) 取服务端持有的方案（RLS 事务内读：跨租户不可见）
  const plan = await runWithWorkspace(
    body.wid,
    (tx) =>
      tx.aiExecutionPlan.findFirst({
        where: { id: body.planId, workspaceId: body.wid },
        select: {
          id: true,
          userId: true,
          decisionId: true,
          status: true,
          actions: true,
          expiresAt: true,
          executingUntil: true,
        },
      }),
    ctx.payload.sub,
  );

  if (!plan) {
    return NextResponse.json(
      { code: 404, message: apiMsg(req, "aiPlanNotFound"), data: null },
      { status: 404 },
    );
  }
  // 6.5) 归属：方案属于发起它的用户。别人的方案即便同工作区也不可执行
  //      （避免"劫持他人方案"改写其语义）。
  if (plan.userId !== ctx.payload.sub) {
    return NextResponse.json(
      { code: 403, message: apiMsg(req, "forbidden"), data: null },
      { status: 403 },
    );
  }
  if (plan.status === "executing") {
    // 执行租约过期 ⇒ 进程可能在“业务已提交/未提交”之间崩溃。这里**不自动重试**
    // （业务可能已落库），只把方案标成终态 unknown，后续按“执行状态未知”处理。
    const now = new Date();
    if (!plan.executingUntil || plan.executingUntil.getTime() < now.getTime()) {
      await runWithWorkspace(
        body.wid,
        (tx) =>
          tx.aiExecutionPlan.updateMany({
            where: {
              id: plan.id,
              status: "executing",
              OR: [{ executingUntil: null }, { executingUntil: { lt: now } }],
            },
            data: { status: "unknown", executingUntil: null },
          }),
        ctx.payload.sub,
      ).catch(() => undefined);
      return NextResponse.json(
        { code: 500, message: apiMsg(req, "aiPlanExecutionUnknown"), data: null },
        { status: 500 },
      );
    }
    return NextResponse.json(
      { code: 409, message: apiMsg(req, "aiPlanAlreadyExecuted"), data: null },
      { status: 409 },
    );
  }
  if (plan.status === "unknown") {
    return NextResponse.json(
      { code: 500, message: apiMsg(req, "aiPlanExecutionUnknown"), data: null },
      { status: 500 },
    );
  }
  if (plan.status !== "proposed") {
    return NextResponse.json(
      {
        code: 409,
        message: apiMsg(req, "aiPlanAlreadyExecuted"),
        data: null,
      },
      { status: 409 },
    );
  }
  if (plan.expiresAt.getTime() < Date.now()) {
    return NextResponse.json(
      { code: 403, message: apiMsg(req, "aiPlanExpired"), data: null },
      { status: 403 },
    );
  }

  // 7) 取出服务端持有的动作，并按 selectedIndices 取子集（客户端只能"选哪些"，
  //    不能"改内容"）。
  const storedActions = parseStoredActions(plan.actions);
  if (storedActions.length === 0) {
    return NextResponse.json(
      { code: 403, message: apiMsg(req, "aiPlanEmpty"), data: null },
      { status: 403 },
    );
  }
  let actions = storedActions;
  // 缺省 = 全选；显式传空数组 = 用户什么都没确认，必须拒绝而不是“全选”。
  if (body.selectedIndices !== undefined) {
    if (body.selectedIndices.length === 0) {
      return NextResponse.json(
        { code: 400, message: apiMsg(req, "validationFailed"), data: null },
        { status: 400 },
      );
    }
    const indices = [...new Set(body.selectedIndices)].sort((a, b) => a - b);
    const outOfRange = indices.filter((i) => i >= storedActions.length);
    if (outOfRange.length > 0) {
      return NextResponse.json(
        { code: 400, message: apiMsg(req, "validationFailed"), data: null },
        { status: 400 },
      );
    }
    actions = indices.map((i) => storedActions[i]!);
  }

  // 8) 决策锚点闸口：含业务写动作的方案必须绑定一条已存在的决策（缺失即拒）。
  if (actionsRequireDecisionAnchor(actions) && !plan.decisionId) {
    return NextResponse.json(
      {
        code: 403,
        message: apiMsg(req, "aiWriteRequiresDecision"),
        data: null,
      },
      { status: 403 },
    );
  }

  // 9) 写面对齐权限矩阵（与各自主工路由同规则）：此前只做成员资格校验，
  //    只读成员可经 AI 落位写任务/文档/决策/公告，绕过 lib/permissions.ts 的 viewer 只读声明。
  //    - scheduleMeeting → meetings.create（meetings 模块 2026-10-30 已入矩阵）
  //    - notify → 矩阵尚无 notifications 模块，不臆断；此处显式拒绝 viewer
  //      （发通知给他人是写面）——诚实落 T2 登记待矩阵扩容（2026-11-07 裁决批）
  const actionPerms: Record<string, { module: string; action: "create" | "update" | "delete" }> = {
    createTask: { module: "tasks", action: "create" },
    updateTaskStatus: { module: "tasks", action: "update" },
    createDocument: { module: "documents", action: "create" },
    createDecision: { module: "decisions", action: "create" },
    sendAnnouncement: { module: "announcements", action: "create" },
    scheduleMeeting: { module: "meetings", action: "create" },
  };
  for (const action of actions) {
    if (action.type === "notify" && ctx.member.role === "viewer") {
      return NextResponse.json(
        { code: 403, message: apiMsg(req, "forbidden"), data: null },
        { status: 403 },
      );
    }
    const need = actionPerms[action.type];
    if (!need) continue;
    const denied = await requirePermission(ctx, need.module, need.action, req);
    if (denied) return denied;
  }

  // 9.5) AI 服务配置检查：**执行路径不需要 LLM**（动作已在方案里定好），
  //      故 2026-12-02 起不再要求"服务端配了 AI key"——否则已落库的方案在无 key
  //      环境（如 CI）永远执行不了。生成路径（POST）仍然要求。

  // 10) 认领执行：条件 UPDATE 保证同一方案只被执行一次（防重放 / 并发双执行）。
  //     认领失败 = 已被别人（或自己）执行。
  const claimed = await runWithWorkspace(
    body.wid,
    async (tx) => {
      const res = await tx.aiExecutionPlan.updateMany({
        where: { id: plan.id, status: "proposed" },
        data: {
          status: "executing",
          executingUntil: new Date(Date.now() + 10 * 60 * 1000),
        },
      });
      return res.count;
    },
    ctx.payload.sub,
  );
  if (claimed !== 1) {
    return NextResponse.json(
      { code: 409, message: apiMsg(req, "aiPlanAlreadyExecuted"), data: null },
      { status: 409 },
    );
  }

  // 11) 执行（RLS 事务内原子执行，任一失败全部回滚）
  // executed 标记业务写入是否已提交：它决定 catch 里能否安全把方案退回 proposed。
  // 业务已提交但终态回写失败时**不能**退回可重试态，否则重试会重复建任务/文档/通知。
  let executed = false;
  let results: AiActionResult[] | null = null;
  try {
    results = await withUsageTracking(
      {
        workspaceId: body.wid,
        userId: ctx.payload.sub,
        capability: "orchestrate",
        model: "deepseek-chat",
      },
      async () => {
        const res = await executeOrchestration(body.wid, ctx.payload.sub, actions, {
          decisionId: plan.decisionId,
        });
        // executeOrchestration 的 strict 事务到这里已经提交。
        executed = true;
        return { result: res };
      },
    );

    const success = results.every((r) => r.success);

    // 12) 回写结果与终态（执行结果即审计链的最后一环：plan → decision → 目标对象）
    await runWithWorkspace(
      body.wid,
      (tx) =>
        tx.aiExecutionPlan.updateMany({
          where: { id: plan.id, status: "executing" },
          data: {
            status: success ? "executed" : "rejected",
            executedAt: new Date(),
            executingUntil: null,
            result: results as unknown as object[],
          },
        }),
      ctx.payload.sub,
    );

    return NextResponse.json({
      code: 200,
      data: {
        success,
        results: results satisfies AiActionResult[],
      },
    });
  } catch (error) {
    const quotaGuard = aiQuotaExceededResponse(req, error);
    if (quotaGuard) return quotaGuard;
    console.error("[PATCH ai/orchestrate] error:", error);

    if (executed) {
      // 业务写入已提交、但终态登记失败（或 usage 记账抛错）。再试一次条件回写；
      // 仍失败则保持 executing（不可自动重试），避免重复写入。
      const recorded = await runWithWorkspace(
        body.wid,
        (tx) =>
          tx.aiExecutionPlan.updateMany({
            where: { id: plan.id, status: "executing" },
            data: {
              status: "executed",
              executedAt: new Date(),
              executingUntil: null,
              ...(results ? { result: results as unknown as object[] } : {}),
            },
          }),
        ctx.payload.sub,
      ).catch(() => ({ count: 0 }));
      if (recorded.count === 1 && results) {
        return NextResponse.json({
          code: 200,
          data: { success: true, results },
        });
      }
      // 即使终态已补登记，结果对象丢失时也不能返回 200——调用方无法确认落位产物。
      return NextResponse.json(
        { code: 500, message: apiMsg(req, "aiPlanExecutionUnknown"), data: null },
        { status: 500 },
      );
    }

    // 执行阶段抛异常 ⇒ strict 事务已回滚（什么都没写），退回 proposed 允许重试。
    await runWithWorkspace(
      body.wid,
      (tx) =>
        tx.aiExecutionPlan.updateMany({
          where: { id: plan.id, status: "executing" },
          data: { status: "proposed", executingUntil: null },
        }),
      ctx.payload.sub,
    ).catch(() => undefined);
    return NextResponse.json(
      { code: 500, message: apiMsg(req, "internalError"), data: null },
      { status: 500 },
    );
  }
}

/**
 * 从库里读回服务端持有的动作。
 *
 * 数据是 JSON 列，读取时重新做一遍必填字段/枚举校验——落库时的校验不能替代读取时的校验
 * （库里可能被人为改过，或经由其它路径写入）。
 */
function parseStoredActions(raw: unknown): AiAction[] {
  if (!Array.isArray(raw)) return [];
  const out: AiAction[] = [];
  for (const item of raw) {
    if (item == null || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.type !== "string") continue;
    if (!validateActionFields(rec)) continue;
    out.push(rec as AiAction);
  }
  return out;
}

// RED 指标接线：Rate/Duration 通过 withRed 包装器自动记录
export const POST = withRed(postAiOrchestrate);
export const PATCH = withRed(patchAiOrchestrate);
