import { NextRequest, NextResponse } from "next/server";
import { getWorkspaceContextV2, runWithWorkspace } from "@/lib/auth";
import { z } from "zod";
import { apiMsg } from "@/lib/api-messages";
import { checkRateLimit } from "@/lib/rate-limit";
import { computeProgress } from "@/lib/okr";
import { authFailure } from "@/lib/auth-response";
import { withRed } from "@/lib/red-metrics";
import { requirePermission } from "@/lib/permissions";

/**
 * GET /v1/workspaces/{wid}/objectives/{oid}/key-results — 关键结果列表
 */
async function getObjectivesKeyResultsByOid(
  req: NextRequest,
  { params }: { params: Promise<{ wid: string; oid: string }> },
) {
  const { wid, oid } = await params;
  const ctx = await getWorkspaceContextV2(req, wid);
  if (!ctx)
    // V2 契约上从不返回 null（见 lib/auth.ts 的 WorkspaceContextV2 文档：
    // "调用方遇到 null 应按 500 处理（fail-closed，不可当作 401 重试）"）。
    return NextResponse.json(
      { code: 500, message: apiMsg(req, "internalError"), data: null },
      { status: 500 },
    );
  if (!ctx.ok) return authFailure(ctx, req);

  const limited = await checkRateLimit(req, "okr-key-results-list", { windowMs: 60_000, max: 60 });
  if (limited) return limited;

  try {
    const url = new URL(req.url);
    const paginationSchema = z.object({
      page: z.coerce.number().int().min(1).default(1),
      pageSize: z.coerce.number().int().min(1).max(100).default(50),
    });
    const { page, pageSize } = paginationSchema.parse({
      page: url.searchParams.get("page") ?? undefined,
      pageSize: url.searchParams.get("pageSize") ?? undefined,
    });
    const take = pageSize;
    const skip = (page - 1) * pageSize;

    const obj = await runWithWorkspace(
      wid,
      (tx) =>
        tx.objective.findUnique({ where: { id: oid }, select: { id: true, workspaceId: true } }),
      ctx.payload.sub,
    );
    if (!obj || obj.workspaceId !== wid) {
      return NextResponse.json(
        { code: 404, message: apiMsg(req, "objectiveNotFound"), data: null },
        { status: 404 },
      );
    }

    const [keyResults, total] = await runWithWorkspace(
      wid,
      async (tx) =>
        Promise.all([
          tx.keyResult.findMany({
            where: { objectiveId: oid },
            orderBy: [{ createdAt: "asc" }],
            include: { owner: { select: { id: true, name: true, email: true } } },
            take,
            skip,
          }),
          tx.keyResult.count({ where: { objectiveId: oid } }),
        ]),
      ctx.payload.sub,
    );

    return NextResponse.json({
      code: 200,
      data: { items: keyResults, total, hasMore: skip + take < total },
    });
  } catch (error) {
    console.error("[GET key-results] error:", error);
    return NextResponse.json(
      { code: 500, data: null, message: apiMsg(req, "internalError") },
      { status: 500 },
    );
  }
}

const createSchema = z.object({
  title: z.string().min(1).max(200),
  targetValue: z.number(),
  currentValue: z.number().optional(),
  unit: z.string().max(20).optional(),
  weight: z.number().min(0).optional(),
  ownerId: z.string().uuid().optional(),
  dueDate: z.string().datetime().optional(),
});

/** POST /v1/workspaces/{wid}/objectives/{oid}/key-results — 创建关键结果并重算父目标进度 */
async function postObjectivesKeyResultsByOid(
  req: NextRequest,
  { params }: { params: Promise<{ wid: string; oid: string }> },
) {
  const { wid, oid } = await params;
  const ctx = await getWorkspaceContextV2(req, wid);
  if (!ctx)
    // V2 契约上从不返回 null（见 lib/auth.ts 的 WorkspaceContextV2 文档：
    // "调用方遇到 null 应按 500 处理（fail-closed，不可当作 401 重试）"）。
    return NextResponse.json(
      { code: 500, message: apiMsg(req, "internalError"), data: null },
      { status: 500 },
    );
  if (!ctx.ok) return authFailure(ctx, req);

  // 2026-10-30 T3 收敛批 A：objectives 纳入权限矩阵（viewer 只读；
  // member 可写与 write-policy choke point 现状等价）。
  const denied = await requirePermission(ctx, "objectives", "create", req);
  if (denied) return denied;
  const limited = await checkRateLimit(req, "okr-key-result-create", { windowMs: 60_000, max: 30 });
  if (limited) return limited;

  try {
    const body = await req.json();
    const validated = createSchema.parse(body);

    const obj = await runWithWorkspace(
      wid,
      (tx) =>
        tx.objective.findUnique({ where: { id: oid }, select: { id: true, workspaceId: true } }),
      ctx.payload.sub,
    );
    if (!obj || obj.workspaceId !== wid) {
      return NextResponse.json(
        { code: 404, message: apiMsg(req, "objectiveNotFound"), data: null },
        { status: 404 },
      );
    }

    // 创建关键结果 + 重算父目标进度（同一事务内原子完成）
    const created = await runWithWorkspace(
      wid,
      async (tx) => {
        const kr = await tx.keyResult.create({
          data: {
            objectiveId: oid,
            // 租户键必填（2026-12-02 收编）：key_results 已进入引擎层 RLS 保护范围，
            // INSERT 策略按 workspace_id 判等，漏填会被策略直接拒绝（fail-closed）。
            workspaceId: wid,
            title: validated.title,
            targetValue: validated.targetValue,
            currentValue: validated.currentValue ?? 0,
            unit: validated.unit,
            weight: validated.weight ?? 1,
            ownerId: validated.ownerId,
            dueDate: validated.dueDate ? new Date(validated.dueDate) : null,
          },
        });

        // 重算进度
        const allKrs = await tx.keyResult.findMany({
          where: { objectiveId: oid },
          select: { currentValue: true, targetValue: true, weight: true },
        });
        await tx.objective.update({
          where: { id: oid },
          data: { progress: computeProgress(allKrs) },
        });

        return kr;
      },
      ctx.payload.sub,
    );

    return NextResponse.json({ code: 201, data: created }, { status: 201 });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        {
          code: 400,
          message: error.issues[0]?.message ?? apiMsg(req, "validationFailed"),
          data: null,
          errors: error.issues,
        },
        { status: 400 },
      );
    }
    console.error("[POST key-result] error:", error);
    return NextResponse.json(
      { code: 500, data: null, message: apiMsg(req, "internalError") },
      { status: 500 },
    );
  }
}

// RED 指标接线：Rate/Duration 通过 withRed 包装器自动记录
export const GET = withRed(getObjectivesKeyResultsByOid);
export const POST = withRed(postObjectivesKeyResultsByOid);
