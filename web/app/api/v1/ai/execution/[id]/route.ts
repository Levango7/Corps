import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getUserId, unauthorizedResponse } from "@/lib/ai/shared";
import { getWorkspaceContextV2, runWithAuthOpTx, runWithWorkspace } from "@/lib/auth";
import { authFailure } from "@/lib/auth-response";
import { apiMsg } from "@/lib/api-messages";
import { withRed } from "@/lib/red-metrics";
import { checkPermission, requirePermission } from "@/lib/permissions";
import { EXECUTION_CLAIM_STATUS } from "@/lib/ai/execution/claim";
import {
  HUMAN_NOTE_MAX,
  buildRunbookTrace,
  normalizeHumanNote,
  readPlannedActions,
  readResultArtifactIds,
} from "@/lib/ai/execution/runbook";
import { readCorrections } from "@/lib/ai/execution/corrections";

const noteBodySchema = z.object({
  wid: z.string().uuid(),
  humanNote: z.string().max(2_000),
});

function uniqueIds(values: Array<string | null | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))];
}

/** 历史/损坏 JSONB 里的产物 ID 可能不是 UUID；直接丢给 uuid 列过滤会让整个详情 500。 */
function isUuid(value: string): boolean {
  return z.string().uuid().safeParse(value).success;
}

/** 历史 JSONB 可能是 null/数组；返回稳定形状，避免前端解引用原始 JSON 时崩。 */
function normalizePlan(value: unknown): {
  summary: string;
  reasoning: string;
  actions: unknown[];
} {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const plan = value as Record<string, unknown>;
    return {
      summary: typeof plan.summary === "string" ? plan.summary : "",
      reasoning: typeof plan.reasoning === "string" ? plan.reasoning : "",
      actions: Array.isArray(plan.actions) ? plan.actions : [],
    };
  }
  return { summary: "", reasoning: "", actions: [] };
}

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
  const data = await runWithWorkspace(
    wid,
    async (tx) => {
      const item = await tx.agentExecution.findFirst({
        where: {
          id,
          workspaceId: wid,
          // 内部 planning 占位不通过任何读取面向用户暴露。
          status: { not: EXECUTION_CLAIM_STATUS },
          ...(isPrivileged ? {} : { actorId: ctx.payload.sub }),
        },
      });
      if (!item) return null;

      // 台账只读追踪：从 plan/results 的索引对齐关系中回查当前产物事实。
      // 所有查询都带 workspaceId，RLS 之外再加一层租户边界。
      const actions = readPlannedActions(item.plan);
      const artifactIds = readResultArtifactIds(item.results);
      const taskIds: string[] = [];
      const documentIds: string[] = [];
      const notificationIds: string[] = [];
      for (let index = 0; index < actions.length; index += 1) {
        const artifactId = artifactIds[index];
        if (!artifactId || !isUuid(artifactId)) continue;
        const type = actions[index]?.type;
        if (type === "createTask") taskIds.push(artifactId);
        else if (type === "createDocument") documentIds.push(artifactId);
        else if (type === "notify") notificationIds.push(artifactId);
      }
      const uniqueTaskIds = uniqueIds(taskIds);
      const uniqueDocumentIds = uniqueIds(documentIds);
      const uniqueNotificationIds = uniqueIds(notificationIds);

      const [tasks, documents, notifications] = await Promise.all([
        uniqueTaskIds.length
          ? tx.task.findMany({
              where: { workspaceId: wid, id: { in: uniqueTaskIds } },
              select: {
                id: true,
                title: true,
                status: true,
                priority: true,
                assigneeId: true,
                dueDate: true,
                blocked: true,
                blockedReason: true,
                deletedAt: true,
                updatedAt: true,
              },
            })
          : [],
        uniqueDocumentIds.length
          ? tx.document.findMany({
              where: { workspaceId: wid, id: { in: uniqueDocumentIds } },
              select: { id: true, title: true, updatedAt: true, deletedAt: true },
            })
          : [],
        uniqueNotificationIds.length
          ? tx.notification.findMany({
              // 纵深防御：除 RLS 的接收者谓词外，再显式限制为当前查看者；
              // 非本人接收的通知在追踪中只能降级为 unavailable，不能读元数据。
              where: {
                workspaceId: wid,
                id: { in: uniqueNotificationIds },
                userId: ctx.payload.sub,
              },
              select: {
                id: true,
                userId: true,
                entityTitle: true,
                read: true,
                createdAt: true,
              },
            })
          : [],
      ]);

      const memberIds = uniqueIds([
        ...tasks.map((task) => task.assigneeId),
        ...notifications.map((notification) => notification.userId),
      ]);
      const members = memberIds.length
        ? await tx.member.findMany({
            where: { workspaceId: wid, userId: { in: memberIds } },
            select: { userId: true, user: { select: { name: true } } },
          })
        : [];

      const trace = buildRunbookTrace({
        plan: item.plan,
        results: item.results,
        tasks,
        documents,
        notifications,
        members: members.map((member) => ({
          userId: member.userId,
          name: member.user?.name ?? null,
        })),
      });

      const canEditNote =
        item.actorId === ctx.payload.sub && (await checkPermission(ctx, "ai", "update"));
      // 纠偏写任务：必须同时满足「能看这条执行」+「有 tasks:update」+「执行已完成」。
      const canCorrectTasks =
        item.status === "done" && (await checkPermission(ctx, "tasks", "update"));
      // 改派沿用任务 PATCH 的 owner/admin 限制；改期/关闭对普通成员开放。
      const canReassignTasks = canCorrectTasks && isPrivileged;
      const correctionAssignees = canReassignTasks
        ? (
            await tx.member.findMany({
              where: { workspaceId: wid },
              select: { userId: true, user: { select: { name: true } } },
              orderBy: { joinedAt: "asc" },
              take: 200,
            })
          ).map((member) => ({
            id: member.userId,
            name: member.user?.name ?? null,
          }))
        : [];

      return {
        ...item,
        plan: normalizePlan(item.plan),
        sources: Array.isArray(item.sources) ? item.sources : [],
        humanNote: item.humanNote ?? null,
        corrections: readCorrections(item.corrections),
        // 只有发起人且具备 ai:update 权限时才能写；viewer/被收回写权限的成员看到只读态。
        canEditNote,
        canCorrectTasks,
        canReassignTasks,
        correctionAssignees,
        trace,
      };
    },
    userId,
  );
  if (!data) {
    return NextResponse.json(
      { code: 404, message: apiMsg(req, "itemNotFound"), data: null },
      { status: 404 },
    );
  }
  return NextResponse.json({ code: 200, data, message: apiMsg(req, "ok") });
}

async function updateAgentExecution(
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
  let body: z.infer<typeof noteBodySchema>;
  try {
    body = noteBodySchema.parse(await req.json());
  } catch {
    return NextResponse.json(
      { code: 400, message: apiMsg(req, "invalidBody"), data: null },
      { status: 400 },
    );
  }
  // 按码点计量，避免 emoji（UTF-16 两个 code unit）被误判超长。
  if (Array.from(body.humanNote).length > HUMAN_NOTE_MAX) {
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
  // 备注是 ai 模块的写操作：viewer 即使历史上是发起人也不能继续写。
  const denied = await requirePermission(ctx, "ai", "update", req);
  if (denied) return denied;
  const isPrivileged = ctx.member.role === "owner" || ctx.member.role === "admin";
  const humanNote = normalizeHumanNote(body.humanNote) || null;

  const result = await runWithWorkspace(
    body.wid,
    async (tx) => {
      const target = await tx.agentExecution.findFirst({
        where: { id, workspaceId: body.wid, status: { not: EXECUTION_CLAIM_STATUS } },
        select: { actorId: true },
      });
      if (!target) return { kind: "missing" as const };
      // 备注是发起人的责任记录：owner/admin 可以查看但不能代写。
      if (target.actorId !== ctx.payload.sub) {
        return { kind: isPrivileged ? ("forbidden" as const) : ("missing" as const) };
      }
      // agent_executions 的写策略只对 cron op 开放（见 db/rls-activate.sql）：
      // 普通 workspace 事务只能 SELECT，直接 updateMany 会被 RLS 静默拒绝。
      const updated = await runWithAuthOpTx(tx, "cron", (tx2) =>
        tx2.agentExecution.updateMany({
          where: {
            id,
            workspaceId: body.wid,
            actorId: ctx.payload.sub,
            status: { not: EXECUTION_CLAIM_STATUS },
          },
          data: { humanNote },
        }),
      );
      if (updated.count === 0) return { kind: "missing" as const };
      return { kind: "ok" as const, humanNote };
    },
    userId,
  );

  if (result.kind === "missing") {
    return NextResponse.json(
      { code: 404, message: apiMsg(req, "itemNotFound"), data: null },
      { status: 404 },
    );
  }
  if (result.kind === "forbidden") {
    return NextResponse.json(
      { code: 403, message: apiMsg(req, "forbidden"), data: null },
      { status: 403 },
    );
  }
  console.info(`[ai-execution] human note updated: execution=${id} by=${userId}`);
  return NextResponse.json({
    code: 200,
    data: { id, humanNote: result.humanNote },
    message: apiMsg(req, "ok"),
  });
}

export const GET = withRed(getAgentExecution);
export const PATCH = withRed(updateAgentExecution);
