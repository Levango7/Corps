// POST /api/v1/ai/tools/execute — 执行指定 AI 工具
// 输入：{ toolName, args, workspaceId }
// 输出：{ code: 200, data: { result: ToolResult }, message }
//
// AI 安全约束：工具执行结果返回给 AI 供参考，不自动执行有副作用的操作。
// create_task 等有副作用的工具在 AI 编排场景应由人工确认后才调用此端点。
//
// 执行流程：
//  1) 认证 + 限流
//  2) zod 校验请求体
//  3) getWorkspaceContextV2 验证工作区成员资格（wid 守卫 + RLS）
//  3.5) 写类工具按权限矩阵放行（create_task → tasks/create），只读成员 403
//  4) runWithWorkspace 在 RLS 事务内执行工具，注入 tx 上下文
//  5) 返回 ToolResult（success / data / error）

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getUserId, unauthorizedResponse } from "@/lib/ai/shared";
import { checkRateLimit } from "@/lib/rate-limit";
import { getWorkspaceContextV2, runWithWorkspace } from "@/lib/auth";
import { requirePermission } from "@/lib/permissions";
import { resolveDecisionAnchor } from "@/lib/ai/decision-binding";
import { apiMsg } from "@/lib/api-messages";
import { toolRegistry } from "@/lib/ai/tools/registry";
// 触发内置工具自注册
import "@/lib/ai/tools/builtins";
import { authFailure } from "@/lib/auth-response";
import { withRed } from "@/lib/red-metrics";

const schema = z.object({
  toolName: z.string().min(1).max(100),
  args: z.record(z.string(), z.unknown()).default({}),
  workspaceId: z.string().uuid(),
  /**
   * 决策锚点（2026-12-02）：写类工具（create_task）必填——AI 写操作必须挂在一条
   * 已存在的决策下。只读工具忽略此字段。
   */
  decisionId: z.string().uuid().optional(),
});

async function postAiToolsExecute(req: NextRequest) {
  // 1) 认证
  const userId = await getUserId(req);
  if (!userId) return unauthorizedResponse(req);

  // 2) 限流：60s 内最多 30 次（工具执行可能触发 DB 写入，配额适中）
  const limited = await checkRateLimit(req, "ai-tools-execute", {
    windowMs: 60_000,
    max: 30,
  });
  if (limited) return limited;

  // 3) body 校验
  let body: z.infer<typeof schema>;
  try {
    body = schema.parse(await req.json());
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
      { code: 400, message: apiMsg(req, "invalidBody"), data: null },
      { status: 400 },
    );
  }

  // 4) 工具存在性预检（在打开事务前短路，避免无效 DB 连接开销）
  const tool = toolRegistry.get(body.toolName);
  if (!tool) {
    return NextResponse.json(
      // P2-fix: 硬编码中文 → apiMsg 双语
      { code: 404, message: apiMsg(req, "toolNotFound"), data: null },
      { status: 404 },
    );
  }

  // 5) 工作区成员资格认证（wid 守卫 + RLS）
  const ctx = await getWorkspaceContextV2(req, body.workspaceId);
  if (!ctx)
    // V2 契约上从不返回 null（见 lib/auth.ts 的 WorkspaceContextV2 文档：
    // "调用方遇到 null 应按 500 处理（fail-closed，不可当作 401 重试）"）。
    return NextResponse.json(
      { code: 500, message: apiMsg(req, "internalError"), data: null },
      { status: 500 },
    );
  if (!ctx.ok) return authFailure(ctx, req);

  // 6) 写类工具接权限矩阵：create_task 与手工 POST /tasks 走同一条规则（tasks/create）。
  //    此前本端点只校验成员资格，只读成员可经 AI 落位绕过 viewer 只读——
  //    "AI 建议需用户确认后落位"的保护的是幻觉，不是授权。
  const toolPerms: Record<string, { module: string; action: "create" }> = {
    create_task: { module: "tasks", action: "create" },
  };
  const need = toolPerms[body.toolName];
  if (need) {
    const denied = await requirePermission(ctx, need.module, need.action, req);
    if (denied) return denied;
    // 6.5) 决策锚点闸口：写类工具必须携带一条**属于本工作区**的决策
    //      （无引用的 AI 写入被拒；引用他租户的决策同样是越权）。
    //      归属在这里就判掉（而不是留给工具内部），这样调用方拿到的是明确的
    //      403 而不是 200 + result.success=false ——后者容易被当成"执行成功"。
    if (!body.decisionId) {
      return NextResponse.json(
        { code: 403, message: apiMsg(req, "aiWriteRequiresDecision"), data: null },
        { status: 403 },
      );
    }
    const anchor = await runWithWorkspace(
      body.workspaceId,
      (tx) => resolveDecisionAnchor(body.workspaceId, body.decisionId, tx),
      ctx.payload.sub,
    );
    if (!anchor.ok) {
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
  }

  // 7) 在 RLS 事务内执行工具
  try {
    const result = await runWithWorkspace(
      body.workspaceId,
      (tx) =>
        toolRegistry.execute(body.toolName, body.args, {
          workspaceId: body.workspaceId,
          userId: ctx.payload.sub,
          decisionId: body.decisionId ?? null,
          tx,
        }),
      ctx.payload.sub,
    );

    return NextResponse.json({
      code: 200,
      data: { result },
      message: apiMsg(req, "ok"),
    });
  } catch (error) {
    console.error(`[ai/tools/execute] 工具 ${body.toolName} 执行失败:`, error);
    return NextResponse.json(
      { code: 500, message: apiMsg(req, "internalError"), data: null },
      { status: 500 },
    );
  }
}

// RED 指标接线：Rate/Duration 通过 withRed 包装器自动记录
export const POST = withRed(postAiToolsExecute);
