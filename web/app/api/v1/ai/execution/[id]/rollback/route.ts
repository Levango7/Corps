import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getUserId, unauthorizedResponse } from "@/lib/ai/shared";
import { getWorkspaceContextV2, runWithWorkspace } from "@/lib/auth";
import { authFailure } from "@/lib/auth-response";
import { requirePermission } from "@/lib/permissions";
import { apiMsg, rollbackReasonMsgKey } from "@/lib/api-messages";
import { withRed } from "@/lib/red-metrics";
import { trackServerEvent } from "@/lib/analytics-server";
import { rollbackAgentExecution, ExecutionRollbackError } from "@/lib/ai/execution/rollback";

const bodySchema = z.object({ wid: z.string().uuid() });

async function postAgentExecutionRollback(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const userId = await getUserId(req);
  if (!userId) return unauthorizedResponse(req);
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) {
    return NextResponse.json(
      { code: 400, message: apiMsg(req, "invalidBody"), data: null },
      { status: 400 },
    );
  }
  let body: z.infer<typeof bodySchema>;
  try {
    body = bodySchema.parse(await req.json());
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
  const isPrivileged = ctx.member.role === "owner" || ctx.member.role === "admin";
  const target = await runWithWorkspace(body.wid, async (tx) =>
    tx.agentExecution.findFirst({
      where: { id, workspaceId: body.wid },
      select: { actorId: true },
    }),
  );
  if (!target || (!isPrivileged && target.actorId !== ctx.payload.sub)) {
    return NextResponse.json(
      { code: 404, message: apiMsg(req, "itemNotFound"), data: null },
      { status: 404 },
    );
  }
  // 发起人撤销的是本次执行刚创建且未经修改的产物，属于补偿动作；
  // 不以“日常删除文档/任务”的角色权限拦住自己的 undo。代他人撤销仍需删除权限。
  if (target.actorId !== ctx.payload.sub) {
    for (const [module, action] of [
      ["documents", "delete"],
      ["tasks", "delete"],
    ] as const) {
      const denied = await requirePermission(ctx, module, action, req);
      if (denied) return denied;
    }
  }
  try {
    const data =
      target.actorId !== ctx.payload.sub
        ? await rollbackAgentExecution(body.wid, id, ctx.payload.sub, { allowProxy: true })
        : await rollbackAgentExecution(body.wid, id, ctx.payload.sub);
    await trackServerEvent({
      userId: ctx.payload.sub,
      workspaceId: body.wid,
      name: "decision_execution_rolled_back",
      props: { executionId: id },
    });
    return NextResponse.json({ code: 200, data, message: apiMsg(req, "ok") });
  } catch (error) {
    if (error instanceof ExecutionRollbackError) {
      // 把「文档被改 / 任务被改派 / 通知被改 / 并发变更」等冲突翻译成用户能理解并
      // 自行处理的双语文案；未知/内部原因保留原始 message。
      const key = rollbackReasonMsgKey(error.reason);
      return NextResponse.json(
        { code: error.status, message: key ? apiMsg(req, key) : error.message, data: null },
        { status: error.status },
      );
    }
    console.error("[POST ai/execution rollback] error:", error);
    return NextResponse.json(
      { code: 500, message: apiMsg(req, "internalError"), data: null },
      { status: 500 },
    );
  }
}

export const POST = withRed(postAgentExecutionRollback);
