import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getUserId, unauthorizedResponse } from "@/lib/ai/shared";
import { getWorkspaceContextV2, runWithWorkspace } from "@/lib/auth";
import { authFailure } from "@/lib/auth-response";
import { apiMsg } from "@/lib/api-messages";
import { withRed } from "@/lib/red-metrics";

async function getAgentExecution(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const userId = await getUserId(req);
  if (!userId) return unauthorizedResponse(req);
  const { id } = await params;
  const wid = new URL(req.url).searchParams.get("wid");
  if (
    !z.string().uuid().safeParse(id).success ||
    !wid ||
    !z.string().uuid().safeParse(wid).success
  ) {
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
  const isPrivileged = ctx.member.role === "owner" || ctx.member.role === "admin";
  const item = await runWithWorkspace(wid, async (tx) =>
    tx.agentExecution.findFirst({
      where: {
        id,
        workspaceId: wid,
        // 内部 planning 占位不通过任何读取面向用户暴露。
        status: { not: "planning" },
        ...(isPrivileged ? {} : { actorId: ctx.payload.sub }),
      },
    }),
  );
  if (!item) {
    return NextResponse.json(
      { code: 404, message: apiMsg(req, "itemNotFound"), data: null },
      { status: 404 },
    );
  }
  return NextResponse.json({ code: 200, data: item, message: apiMsg(req, "ok") });
}

export const GET = withRed(getAgentExecution);
