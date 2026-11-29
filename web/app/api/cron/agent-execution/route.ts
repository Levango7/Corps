import { NextRequest, NextResponse } from "next/server";
import { apiMsg } from "@/lib/api-messages";
import { runAgentExecutionWorker } from "@/lib/ai/execution/worker";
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
    const stats = await runAgentExecutionWorker(Number.isFinite(rawLimit) ? rawLimit : 20);
    return NextResponse.json({ code: 200, data: stats, message: apiMsg(req, "ok") });
  } catch (error) {
    console.error("[cron agent-execution] error:", error);
    return NextResponse.json(
      { code: 500, message: apiMsg(req, "internalError"), data: null },
      { status: 500 },
    );
  }
}

export const GET = withRed(getAgentExecutionWorker);
