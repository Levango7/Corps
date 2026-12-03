import { NextRequest, NextResponse } from "next/server";
import { getWorkspaceContextV2, runWithWorkspace } from "@/lib/auth";
import { z } from "zod";
import { apiMsg } from "@/lib/api-messages";
import { checkRateLimit } from "@/lib/rate-limit";
import { computeProgress } from "@/lib/okr";
import { authFailure } from "@/lib/auth-response";
import { withRed } from "@/lib/red-metrics";
import { requirePermission } from "@/lib/permissions";

const patchSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  targetValue: z.number().optional(),
  currentValue: z.number().optional(),
  unit: z.string().max(20).nullable().optional(),
  weight: z.number().min(0).optional(),
  ownerId: z.string().uuid().nullable().optional(),
  dueDate: z.string().datetime().nullable().optional(),
});

/** PATCH /v1/workspaces/{wid}/objectives/{oid}/key-results/{krid} — 更新关键结果并重算父目标进度 */
async function patchObjectivesKeyResultsByOidByKrid(
  req: NextRequest,
  { params }: { params: Promise<{ wid: string; oid: string; krid: string }> },
) {
  const { wid, oid, krid } = await params;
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
  const denied = await requirePermission(ctx, "objectives", "update", req);
  if (denied) return denied;
  const limited = await checkRateLimit(req, "okr-key-result-update", { windowMs: 60_000, max: 60 });
  if (limited) return limited;

  try {
    const body = await req.json();
    const validated = patchSchema.parse(body);

    // 归属校验 + 更新 + 重算父目标进度（同一事务内原子完成）
    // 2026-12-02 安全修复：此前这里只校验 `existing.objectiveId !== oid`（路径一致性），
    // **从不校验该 objective 属于 wid**；而 key_results 既无租户键也不在引擎层 RLS
    // 保护范围（ADR-010 P 类豁免），生产 RLS 未通电时"父表策略拒绝→整体回滚"的
    // 兜底不成立 ⇒ 跨租户改/删他人关键结果可达（2026-12-02 评估复核）。
    // 现在事务内同时校验「父目标属于 wid」与「KR 的 objective 与路径 oid 一致」，
    // 并把校验/更新/重算合并进单事务，避免并发删除导致 P2025 泄漏为 500。
    const result = await runWithWorkspace(
      wid,
      async (tx) => {
        // 1. 事务内校验 KR 存在、其 Objective 属于当前工作区、且与路径 oid 一致
        const kr = await tx.keyResult.findUnique({
          where: { id: krid },
          select: { id: true, objectiveId: true, objective: { select: { workspaceId: true } } },
        });
        if (!kr || kr.objectiveId !== oid || kr.objective.workspaceId !== wid) {
          return { notFound: true as const, data: null };
        }

        // 2. 同事务内更新 KR
        const updated = await tx.keyResult.update({
          where: { id: krid },
          data: {
            ...validated,
            dueDate:
              validated.dueDate === null
                ? null
                : validated.dueDate
                  ? new Date(validated.dueDate)
                  : undefined,
          },
        });

        // 3. 同事务内重算父目标进度
        const allKrs = await tx.keyResult.findMany({
          where: { objectiveId: oid },
          select: { currentValue: true, targetValue: true, weight: true },
        });
        await tx.objective.update({
          where: { id: oid },
          data: { progress: computeProgress(allKrs) },
        });

        return { notFound: false as const, data: updated };
      },
      ctx.payload.sub,
    );

    if (result.notFound) {
      return NextResponse.json(
        { code: 404, message: apiMsg(req, "keyResultNotFound"), data: null },
        { status: 404 },
      );
    }

    return NextResponse.json({ code: 200, data: result.data });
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
    console.error("[PATCH key-result] error:", error);
    return NextResponse.json(
      { code: 500, data: null, message: apiMsg(req, "internalError") },
      { status: 500 },
    );
  }
}

/** DELETE /v1/workspaces/{wid}/objectives/{oid}/key-results/{krid} — 删除关键结果并重算父目标进度 */
async function deleteObjectivesKeyResultsByOidByKrid(
  req: NextRequest,
  { params }: { params: Promise<{ wid: string; oid: string; krid: string }> },
) {
  const { wid, oid, krid } = await params;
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
  const denied = await requirePermission(ctx, "objectives", "delete", req);
  if (denied) return denied;
  const limited = await checkRateLimit(req, "okr-key-result-delete", { windowMs: 60_000, max: 30 });
  if (limited) return limited;

  try {
    // 归属校验 + 删除 + 重算父目标进度（同一事务内原子完成）
    // 2026-12-02 安全修复：同 PATCH 分支——校验「父目标属于 wid」+「objective 与路径
    // oid 一致」，校验/删除/重算合并进单事务。
    const notFound = await runWithWorkspace(
      wid,
      async (tx) => {
        // 1. 事务内校验 KR 存在、其 Objective 属于当前工作区、且与路径 oid 一致
        const kr = await tx.keyResult.findUnique({
          where: { id: krid },
          select: { id: true, objectiveId: true, objective: { select: { workspaceId: true } } },
        });
        if (!kr || kr.objectiveId !== oid || kr.objective.workspaceId !== wid) return true;

        // 2. 同事务内删除 KR
        await tx.keyResult.delete({ where: { id: krid } });

        // 3. 同事务内重算父目标进度
        const allKrs = await tx.keyResult.findMany({
          where: { objectiveId: oid },
          select: { currentValue: true, targetValue: true, weight: true },
        });
        await tx.objective.update({
          where: { id: oid },
          data: { progress: computeProgress(allKrs) },
        });

        return false;
      },
      ctx.payload.sub,
    );

    if (notFound) {
      return NextResponse.json(
        { code: 404, message: apiMsg(req, "keyResultNotFound"), data: null },
        { status: 404 },
      );
    }

    return NextResponse.json({ code: 200, data: null });
  } catch (error) {
    console.error("[DELETE key-result] error:", error);
    return NextResponse.json(
      { code: 500, data: null, message: apiMsg(req, "internalError") },
      { status: 500 },
    );
  }
}

// RED 指标接线：Rate/Duration 通过 withRed 包装器自动记录
export const PATCH = withRed(patchObjectivesKeyResultsByOidByKrid);
export const DELETE = withRed(deleteObjectivesKeyResultsByOidByKrid);
