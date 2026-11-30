import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getUserId, unauthorizedResponse } from "@/lib/ai/shared";
import { getWorkspaceContextV2 } from "@/lib/auth";
import { authFailure } from "@/lib/auth-response";
import { apiMsg } from "@/lib/api-messages";
import { requirePermission } from "@/lib/permissions";
import { withRed } from "@/lib/red-metrics";
import {
  DecisionLoopError,
  getDecisionLoop,
  upsertDecisionLoop,
} from "@/lib/ai/execution/decision-loop";

const putSchema = z.object({
  wid: z.string().uuid(),
  enabled: z.boolean(),
  nextRunAt: z.string().datetime().optional(),
});

function invalidBody(req: NextRequest) {
  return NextResponse.json(
    { code: 400, message: apiMsg(req, "invalidBody"), data: null },
    { status: 400 },
  );
}

async function getDecisionLoopSchedule(req: NextRequest) {
  const userId = await getUserId(req);
  if (!userId) return unauthorizedResponse(req);
  const wid = new URL(req.url).searchParams.get("wid");
  if (!wid || !z.string().uuid().safeParse(wid).success) return invalidBody(req);

  const ctx = await getWorkspaceContextV2(req, wid);
  if (!ctx) {
    return NextResponse.json(
      { code: 500, message: apiMsg(req, "internalError"), data: null },
      { status: 500 },
    );
  }
  if (!ctx.ok) return authFailure(ctx, req);
  const denied = await requirePermission(ctx, "ai", "read", req);
  if (denied) return denied;

  try {
    const schedule = await getDecisionLoop(wid, ctx.payload.sub);
    return NextResponse.json({ code: 200, data: { schedule }, message: apiMsg(req, "ok") });
  } catch (error) {
    console.error("[GET decision-loop schedule] error:", error);
    return NextResponse.json(
      { code: 500, message: apiMsg(req, "internalError"), data: null },
      { status: 500 },
    );
  }
}

async function putDecisionLoopSchedule(req: NextRequest) {
  const userId = await getUserId(req);
  if (!userId) return unauthorizedResponse(req);
  let body: z.infer<typeof putSchema>;
  try {
    body = putSchema.parse(await req.json());
  } catch {
    return invalidBody(req);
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
  const existing = await getDecisionLoop(body.wid, ctx.payload.sub);
  const isPrivileged = ctx.member.role === "owner" || ctx.member.role === "admin";
  if (existing && existing.createdBy !== ctx.payload.sub && !isPrivileged) {
    return NextResponse.json(
      { code: 403, message: apiMsg(req, "noPermission"), data: null },
      { status: 403 },
    );
  }

  try {
    const schedule = await upsertDecisionLoop(body.wid, ctx.payload.sub, {
      enabled: body.enabled,
      nextRunAt: body.nextRunAt,
    });
    return NextResponse.json({ code: 200, data: { schedule }, message: apiMsg(req, "ok") });
  } catch (error) {
    if (error instanceof DecisionLoopError) {
      return NextResponse.json(
        { code: error.status, message: error.message, data: null },
        { status: error.status },
      );
    }
    console.error("[PUT decision-loop schedule] error:", error);
    return NextResponse.json(
      { code: 500, message: apiMsg(req, "internalError"), data: null },
      { status: 500 },
    );
  }
}

export const GET = withRed(getDecisionLoopSchedule);
export const PUT = withRed(putDecisionLoopSchedule);
