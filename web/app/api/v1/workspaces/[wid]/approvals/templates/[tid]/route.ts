import { NextRequest, NextResponse } from "next/server";
import { requirePermission } from "@/lib/permissions";
import { getWorkspaceContextV2, runWithWorkspace } from "@/lib/auth";
import { authFailure } from "@/lib/auth-response";
import { z } from "zod";
import { apiMsg } from "@/lib/api-messages";
import { withRed } from "@/lib/red-metrics";

/** 审批节点配置 schema */
const approvalNodeSchema = z.object({
  // 与 templates/route.ts 同源：只允许工作区角色，viewer 有意排除（approvals 域只有 r）。
  // 依据：docs/decisions/OPEN-DECISIONS.md 2026-10-26 条（2026-12-06 收窄）。
  // nullish：UI 未选角色时提交 null（PATCH 会把 nodes 整体重校），见 templates/route.ts 同款说明。
  approverRole: z.enum(["owner", "admin", "member"]).nullish(),
  approverUserId: z.string().optional(),
  name: z.string().min(1).max(200),
  order: z.number().int().min(0),
});

/** PATCH 更新模板 body 校验（所有字段可选） */
const updateTemplateSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  description: z.string().max(500).nullable().optional(),
  nodes: z.array(approvalNodeSchema).min(1).optional(),
  active: z.boolean().optional(),
});

/**
 * GET /v1/workspaces/{wid}/approvals/templates/{tid} — 模板详情
 */
async function getApprovalsTemplatesByTid(
  req: NextRequest,
  { params }: { params: Promise<{ wid: string; tid: string }> },
) {
  const { wid, tid } = await params;
  const ctx = await getWorkspaceContextV2(req, wid);
  if (!ctx)
    // V2 契约上从不返回 null（见 lib/auth.ts 的 WorkspaceContextV2 文档：
    // "调用方遇到 null 应按 500 处理（fail-closed，不可当作 401 重试）"）。
    return NextResponse.json(
      { code: 500, message: apiMsg(req, "internalError"), data: null },
      { status: 500 },
    );
  if (!ctx.ok) return authFailure(ctx, req);

  try {
    const template = await runWithWorkspace(wid, (tx) =>
      tx.approvalTemplate.findUnique({ where: { id: tid } }),
    );

    if (!template || template.workspaceId !== wid) {
      return NextResponse.json(
        { code: 404, message: apiMsg(req, "approvalTemplateNotFound"), data: null },
        { status: 404 },
      );
    }

    return NextResponse.json({ code: 200, data: template });
  } catch (error) {
    console.error("[GET approval-template] error:", error);
    return NextResponse.json(
      { code: 500, data: null, message: apiMsg(req, "internalError") },
      { status: 500 },
    );
  }
}

/**
 * PATCH /v1/workspaces/{wid}/approvals/templates/{tid} — 更新模板
 * 角色门禁走权限矩阵（member/owner/admin=crud，viewer=r）。Body: { name?, description?, nodes?, active? }
 */
async function patchApprovalsTemplatesByTid(
  req: NextRequest,
  { params }: { params: Promise<{ wid: string; tid: string }> },
) {
  const { wid, tid } = await params;
  const ctx = await getWorkspaceContextV2(req, wid);
  if (!ctx)
    // V2 契约上从不返回 null（见 lib/auth.ts 的 WorkspaceContextV2 文档：
    // "调用方遇到 null 应按 500 处理（fail-closed，不可当作 401 重试）"）。
    return NextResponse.json(
      { code: 500, message: apiMsg(req, "internalError"), data: null },
      { status: 500 },
    );
  if (!ctx.ok) return authFailure(ctx, req);

  // 角色门禁统一走权限矩阵（member=crud，viewer=r）；此前是与 POST 不一致的 ad-hoc 判断。
  const deniedUpdate = await requirePermission(ctx, "approvals", "update", req);
  if (deniedUpdate) return deniedUpdate;

  try {
    const body = await req.json();
    const validated = updateTemplateSchema.parse(body);

    // 先确认模板存在且属于当前工作区
    const existing = await runWithWorkspace(wid, (tx) =>
      tx.approvalTemplate.findUnique({ where: { id: tid } }),
    );
    if (!existing || existing.workspaceId !== wid) {
      return NextResponse.json(
        { code: 404, message: apiMsg(req, "approvalTemplateNotFound"), data: null },
        { status: 404 },
      );
    }

    const updated = await runWithWorkspace(
      wid,
      (tx) =>
        tx.approvalTemplate.update({
          where: { id: tid },
          data: {
            ...(validated.name !== undefined ? { name: validated.name } : {}),
            ...(validated.description !== undefined ? { description: validated.description } : {}),
            ...(validated.nodes !== undefined ? { nodes: validated.nodes } : {}),
            ...(validated.active !== undefined ? { active: validated.active } : {}),
          },
        }),
      ctx.payload.sub,
    );

    return NextResponse.json({ code: 200, data: updated });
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
    console.error("[PATCH approval-template] error:", error);
    return NextResponse.json(
      { code: 500, data: null, message: apiMsg(req, "internalError") },
      { status: 500 },
    );
  }
}

/**
 * DELETE /v1/workspaces/{wid}/approvals/templates/{tid} — 软删除模板
 * 角色门禁走权限矩阵（member/owner/admin=crud，viewer=r）。设 active=false（不物理删除，保留历史审批实例引用）
 */
async function deleteApprovalsTemplatesByTid(
  req: NextRequest,
  { params }: { params: Promise<{ wid: string; tid: string }> },
) {
  const { wid, tid } = await params;
  const ctx = await getWorkspaceContextV2(req, wid);
  if (!ctx)
    // V2 契约上从不返回 null（见 lib/auth.ts 的 WorkspaceContextV2 文档：
    // "调用方遇到 null 应按 500 处理（fail-closed，不可当作 401 重试）"）。
    return NextResponse.json(
      { code: 500, message: apiMsg(req, "internalError"), data: null },
      { status: 500 },
    );
  if (!ctx.ok) return authFailure(ctx, req);

  // 角色门禁统一走权限矩阵（member=crud，viewer=r）；此前是与 POST 不一致的 ad-hoc 判断。
  const deniedDelete = await requirePermission(ctx, "approvals", "delete", req);
  if (deniedDelete) return deniedDelete;

  try {
    // 先确认模板存在且属于当前工作区
    const existing = await runWithWorkspace(wid, (tx) =>
      tx.approvalTemplate.findUnique({ where: { id: tid } }),
    );
    if (!existing || existing.workspaceId !== wid) {
      return NextResponse.json(
        { code: 404, message: apiMsg(req, "approvalTemplateNotFound"), data: null },
        { status: 404 },
      );
    }

    await runWithWorkspace(
      wid,
      (tx) => tx.approvalTemplate.update({ where: { id: tid }, data: { active: false } }),
      ctx.payload.sub,
    );

    return NextResponse.json({ code: 200, data: null });
  } catch (error) {
    console.error("[DELETE approval-template] error:", error);
    return NextResponse.json(
      { code: 500, data: null, message: apiMsg(req, "internalError") },
      { status: 500 },
    );
  }
}

// RED 指标接线：Rate/Duration 通过 withRed 包装器自动记录
export const GET = withRed(getApprovalsTemplatesByTid);
export const PATCH = withRed(patchApprovalsTemplatesByTid);
export const DELETE = withRed(deleteApprovalsTemplatesByTid);
