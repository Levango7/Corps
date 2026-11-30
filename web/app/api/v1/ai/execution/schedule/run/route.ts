import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import {
  aiQuotaExceededResponse,
  getUserId,
  isAiConfigured,
  aiNotConfiguredResponse,
  unauthorizedResponse,
} from "@/lib/ai/shared";
import { getWorkspaceContextV2 } from "@/lib/auth";
import { authFailure } from "@/lib/auth-response";
import { apiMsg } from "@/lib/api-messages";
import { requirePermission } from "@/lib/permissions";
import { withRed } from "@/lib/red-metrics";
import { checkRateLimit } from "@/lib/rate-limit";
import { createWeeklyDecisionExecution, DecisionLoopError } from "@/lib/ai/execution/decision-loop";

const postSchema = z.object({ wid: z.string().uuid() });

async function postDecisionLoopRun(req: NextRequest) {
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
  if (!isAiConfigured()) return aiNotConfiguredResponse(req);

  const limited = await checkRateLimit(req, "ai-decision-execution", {
    windowMs: 60_000,
    max: 3,
  });
  if (limited) return limited;

  try {
    const execution = await createWeeklyDecisionExecution(body.wid, ctx.payload.sub);
    return NextResponse.json({ code: 200, data: execution, message: apiMsg(req, "ok") });
  } catch (error) {
    if (error instanceof DecisionLoopError) {
      return NextResponse.json(
        { code: error.status, message: error.message, data: null },
        { status: error.status },
      );
    }
    const quotaGuard = aiQuotaExceededResponse(req, error);
    if (quotaGuard) return quotaGuard;
    console.error("[POST decision-loop run] error:", error);
    return NextResponse.json(
      { code: 502, message: apiMsg(req, "aiOutputFormatError"), data: null },
      { status: 502 },
    );
  }
}

export const POST = withRed(postDecisionLoopRun);
