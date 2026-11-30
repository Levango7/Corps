import { NextRequest, NextResponse } from "next/server";
import { apiMsg } from "@/lib/api-messages";
import { runAgentExecutionWorker } from "@/lib/ai/execution/worker";
import { runDueDecisionLoops } from "@/lib/ai/execution/decision-loop";
import { withRed } from "@/lib/red-metrics";

/** 决策执行 worker：CRON_SECRET Bearer，单次最多 50 条，租约接管与重试由 store 保证。 */
async function getAgentExecutionWorker(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json(
      { code: 500, message: apiMsg(req, "cronSecretNotConfigured"), data: null },
      { status: 500 },
    );
  }
  if (req.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json(
      { code: 401, message: apiMsg(req, "unauthorized"), data: null },
      { status: 401 },
    );
  }
  const rawLimit = Number.parseInt(new URL(req.url).searchParams.get("limit") ?? "20", 10);
  try {
    // 先清空已持久化的 pending 执行，再生成到期的周决策；新生成的执行留给下一分钟，
    // 避免模型调用阻塞已有执行的状态推进。
    const stats = await runAgentExecutionWorker(Number.isFinite(rawLimit) ? rawLimit : 20);
    const decisionLoops = await runDueDecisionLoops();
    return NextResponse.json({
      code: 200,
      data: { ...stats, decisionLoops },
      message: apiMsg(req, "ok"),
    });
  } catch (error) {
    console.error("[cron agent-execution] error:", error);
    return NextResponse.json(
      { code: 500, message: apiMsg(req, "internalError"), data: null },
      { status: 500 },
    );
  }
}

export const GET = withRed(getAgentExecutionWorker);
