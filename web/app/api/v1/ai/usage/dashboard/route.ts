// GET /api/v1/ai/usage/dashboard — AI 使用仪表盘数据（总览）
// 查询参数：workspaceId（必填）
// 返回：{
//   today: { calls, tokens, cost, unpricedCalls, unpricedTokens },
//   month: { calls, tokens, cost, unpricedCalls, unpricedTokens },
//   topCapabilities: [{ capability, calls, tokens, cost, unpricedCalls, unpricedTokens }],
//   recentLogs: AiUsageLog[],
//   limit: AiUsageLimit | null,
//   quota: { ok, reason?, usagePercent? } | null,   // 限额状态（超限时 AI 调用返回 429）
// }

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getUserId, unauthorizedResponse } from "@/lib/ai/shared";
import { checkRateLimit } from "@/lib/rate-limit";
import { apiMsg } from "@/lib/api-messages";
import { getWorkspaceContextV2, runWithWorkspace } from "@/lib/auth";
import { checkAiUsageLimit } from "@/lib/ai/usage-limit";
import { authFailure } from "@/lib/auth-response";
import { withRed } from "@/lib/red-metrics";
import { summarizeUsageByCapability, summarizeUsageRows } from "@/lib/ai/usage-rollup";

const querySchema = z.object({
  workspaceId: z.string().uuid(),
});

async function getAiUsageDashboard(req: NextRequest) {
  const userId = await getUserId(req);
  if (!userId) return unauthorizedResponse(req);

  const rateLimited = await checkRateLimit(req, "ai-usage-dashboard", {
    windowMs: 60_000,
    max: 60,
  });
  if (rateLimited) return rateLimited;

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

  // 工作区归属校验（P0-5：防止越权访问其他工作区）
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
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

    const wsWhere = { workspaceId: parsed.workspaceId } as const;
    const todayWhere = { ...wsWhere, createdAt: { gte: todayStart } } as const;
    const monthWhere = { ...wsWhere, createdAt: { gte: monthStart } } as const;

    // 并行查询：今日/本月聚合 + Top 能力 + 最近日志 + 限额配置（同一 GUC 事务）+
    // 限额达成状态（checkAiUsageLimit 内部自建 GUC 事务）。
    // 2026-10-08：全部改走 runWithWorkspace——ai_usage_logs / ai_usage_limits 是
    // FORCE RLS 表，裸查询在加固模式（生产默认）下静默读空，仪表盘恒显示零。
    const [todayRows, monthRows, topCapabilitiesRaw, recentLogs, limit] = await runWithWorkspace(
      parsed.workspaceId,
      (tx) =>
        Promise.all([
          tx.aiUsageLog.groupBy({
            by: ["costPriced"],
            where: todayWhere,
            _sum: { totalTokens: true, cost: true },
            _count: true,
          }),
          tx.aiUsageLog.groupBy({
            by: ["costPriced"],
            where: monthWhere,
            _sum: { totalTokens: true, cost: true },
            _count: true,
          }),
          tx.aiUsageLog.groupBy({
            by: ["capability", "costPriced"],
            where: monthWhere,
            _sum: { totalTokens: true, cost: true },
            _count: true,
          }),
          tx.aiUsageLog.findMany({
            where: wsWhere,
            orderBy: { createdAt: "desc" },
            take: 10,
          }),
          // 工作空间级默认限额（userId = null）
          tx.aiUsageLimit.findFirst({
            where: { workspaceId: parsed.workspaceId, userId: null },
          }),
        ]),
      userId,
    );
    // 限额状态（配额真拦截后本值用于用量页展示与排障：超限时 AI 调用返回 429）
    const quota = await checkAiUsageLimit(userId, parsed.workspaceId);

    const summarizeRows = (
      rows: Array<{
        costPriced: boolean;
        _count: number;
        _sum: { totalTokens: number | null; cost: number | null };
      }>,
    ) =>
      summarizeUsageRows(
        rows.map((row) => ({
          costPriced: row.costPriced,
          calls: row._count,
          tokens: row._sum.totalTokens ?? 0,
          cost: row._sum.cost ?? 0,
        })),
      );
    const today = summarizeRows(todayRows);
    const month = summarizeRows(monthRows);
    const topCapabilities = summarizeUsageByCapability(
      topCapabilitiesRaw.map((row) => ({
        capability: row.capability,
        costPriced: row.costPriced,
        calls: row._count,
        tokens: row._sum.totalTokens ?? 0,
        cost: row._sum.cost ?? 0,
      })),
    ).slice(0, 5);

    const result = {
      today,
      month,
      topCapabilities,
      recentLogs,
      limit,
      quota,
    };

    return NextResponse.json({ code: 200, data: result, message: "OK" });
  } catch (error) {
    console.error("[ai-usage/dashboard] error:", error);
    return NextResponse.json(
      { code: 500, data: null, message: apiMsg(req, "internalError") },
      { status: 500 },
    );
  }
}

// RED 指标接线：Rate/Duration 通过 withRed 包装器自动记录
export const GET = withRed(getAiUsageDashboard);
