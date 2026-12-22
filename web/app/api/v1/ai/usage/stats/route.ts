// GET /api/v1/ai/usage/stats — AI 使用统计（按时间范围/能力维度聚合）
// 查询参数：workspaceId（必填）、capability（可选）、startDate（可选）、endDate（可选）
// 返回：{ totalCalls, totalTokens, totalCost, unpricedCalls, unpricedTokens, avgDurationMs,
//   byCapability: [{ capability, calls, tokens, cost, unpricedCalls, unpricedTokens }] }
// totalCost 只汇总已定价模型；未定价模型的调用 / Token 单独列出，不计成本。

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getUserId, unauthorizedResponse } from "@/lib/ai/shared";
import { checkRateLimit } from "@/lib/rate-limit";
import { apiMsg } from "@/lib/api-messages";
import { getWorkspaceContextV2, runWithWorkspace } from "@/lib/auth";
import { authFailure } from "@/lib/auth-response";
import { withRed } from "@/lib/red-metrics";
import { summarizeUsageByCapability, summarizeUsageRows } from "@/lib/ai/usage-rollup";

const querySchema = z.object({
  workspaceId: z.string().uuid(),
  capability: z.string().optional(),
  startDate: z.string().datetime().optional(),
  endDate: z.string().datetime().optional(),
});

async function getAiUsageStats(req: NextRequest) {
  const userId = await getUserId(req);
  if (!userId) return unauthorizedResponse(req);

  const rateLimited = await checkRateLimit(req, "ai-usage-stats", {
    windowMs: 60_000,
    max: 60,
  });
  if (rateLimited) return rateLimited;

  // 解析查询参数
  const url = new URL(req.url);
  const params = Object.fromEntries(url.searchParams.entries());
  let parsed: z.infer<typeof querySchema>;
  try {
    parsed = querySchema.parse(params);
  } catch (e) {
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
      { code: 400, message: apiMsg(req, "invalidParams"), data: null },
      { status: 400 },
    );
  }

  // 工作区归属校验（P0-2：防止越权访问其他工作区）
  const ctx = await getWorkspaceContextV2(req, parsed.workspaceId);
  if (!ctx)
    // V2 契约上从不返回 null（见 lib/auth.ts 的 WorkspaceContextV2 文档：
    // "调用方遇到 null 应按 500 处理（fail-closed，不可当作 401 重试）"）。
    return NextResponse.json(
      { code: 500, message: apiMsg(req, "internalError"), data: null },
      { status: 500 },
    );
  if (!ctx.ok) return authFailure(ctx, req);

  try {
    // 构建查询 where 条件
    const where: {
      workspaceId: string;
      capability?: string;
      createdAt?: { gte?: Date; lte?: Date };
    } = { workspaceId: parsed.workspaceId };
    if (parsed.capability) where.capability = parsed.capability;
    if (parsed.startDate || parsed.endDate) {
      where.createdAt = {};
      if (parsed.startDate) where.createdAt.gte = new Date(parsed.startDate);
      if (parsed.endDate) where.createdAt.lte = new Date(parsed.endDate);
    }

    // 并行查询：聚合统计 + 按能力分组（GUC 事务：ai_usage_logs 为 FORCE RLS 表）
    const [totalsRaw, byCapabilityRaw, durationAggregate] = await runWithWorkspace(
      parsed.workspaceId,
      (tx) =>
        Promise.all([
          tx.aiUsageLog.groupBy({
            by: ["costPriced"],
            where,
            _sum: { totalTokens: true, cost: true },
            _count: true,
          }),
          tx.aiUsageLog.groupBy({
            by: ["capability", "costPriced"],
            where,
            _sum: { totalTokens: true, cost: true },
            _count: true,
          }),
          tx.aiUsageLog.aggregate({
            where,
            _avg: { durationMs: true },
          }),
        ]),
      userId,
    );

    const totals = summarizeUsageRows(
      totalsRaw.map((row) => ({
        costPriced: row.costPriced,
        calls: row._count,
        tokens: row._sum.totalTokens ?? 0,
        cost: row._sum.cost ?? 0,
      })),
    );
    const byCapability = summarizeUsageByCapability(
      byCapabilityRaw.map((row) => ({
        capability: row.capability,
        costPriced: row.costPriced,
        calls: row._count,
        tokens: row._sum.totalTokens ?? 0,
        cost: row._sum.cost ?? 0,
      })),
    );

    const result = {
      totalCalls: totals.calls,
      totalTokens: totals.tokens,
      totalCost: totals.cost,
      unpricedCalls: totals.unpricedCalls,
      unpricedTokens: totals.unpricedTokens,
      avgDurationMs: durationAggregate._avg.durationMs ?? 0,
      byCapability,
    };

    return NextResponse.json({ code: 200, data: result, message: "OK" });
  } catch (error) {
    console.error("[ai-usage/stats] error:", error);
    return NextResponse.json(
      { code: 500, data: null, message: apiMsg(req, "internalError") },
      { status: 500 },
    );
  }
}

// RED 指标接线：Rate/Duration 通过 withRed 包装器自动记录
export const GET = withRed(getAiUsageStats);
