import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getUserId, unauthorizedResponse } from "@/lib/ai/shared";
import { getWorkspaceContextV2, runWithAuthOpTx, runWithWorkspace } from "@/lib/auth";
import { authFailure } from "@/lib/auth-response";
import { apiMsg } from "@/lib/api-messages";
import { withRed } from "@/lib/red-metrics";
import { requirePermission } from "@/lib/permissions";
import { checkRateLimit } from "@/lib/rate-limit";
import { trackServerEvent } from "@/lib/analytics-server";
import { emitWorkspaceEvent } from "@/lib/workspace-events";
import { syncTaskToAllCalendars } from "@/lib/calendar/sync";
import { notifyUsers } from "@/lib/notification/record";
import { readPlannedActions, readResultArtifactIds } from "@/lib/ai/execution/runbook";
import {
  CORRECTION_REASON_MAX,
  appendCorrectionLog,
  buildCorrectionEntry,
  compactCorrectionReason,
  correctionEffects,
  correctionSnapshot,
  readCorrections,
} from "@/lib/ai/execution/corrections";

const baseSchema = z.object({
  wid: z.string().uuid(),
  taskId: z.string().uuid(),
  reason: z.string().min(1).max(1_000),
  expectedUpdatedAt: z.string().datetime(),
});

const correctionBodySchema = z.discriminatedUnion("action", [
  baseSchema.extend({
    action: z.literal("reassign"),
    assigneeId: z.string().uuid(),
  }),
  baseSchema.extend({
    action: z.literal("reschedule"),
    dueDate: z.string().datetime().nullable(),
  }),
  baseSchema.extend({ action: z.literal("close") }),
]);

function invalid(req: NextRequest) {
  return NextResponse.json(
    { code: 400, message: apiMsg(req, "invalidBody"), data: null },
    { status: 400 },
  );
}

/** 审计目标在执行中途消失时必须抛出，让整个事务回滚，不能提交任务/通知后返回 404。 */
class CorrectionAuditMissingError extends Error {}

/**
 * POST /api/v1/ai/execution/{id}/corrections
 *
 * D3：人工纠偏。只允许对「已完成执行」创建的后续任务做改派/改期/关闭；
 * 任务更新、站内通知与执行审计在同一事务内提交，任一步失败整体回滚。
 * 人类点击即审批，AI 不会自动调用此接口。
 */
async function createCorrection(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const userId = await getUserId(req);
  if (!userId) return unauthorizedResponse(req);
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) return invalid(req);

  let body: z.infer<typeof correctionBodySchema>;
  try {
    body = correctionBodySchema.parse(await req.json());
  } catch {
    return invalid(req);
  }
  const compactReason = compactCorrectionReason(body.reason);
  if (!compactReason) {
    return NextResponse.json(
      { code: 400, message: apiMsg(req, "aiCorrectionReasonRequired"), data: null },
      { status: 400 },
    );
  }
  if (Array.from(compactReason).length > CORRECTION_REASON_MAX) {
    return invalid(req);
  }
  const reason = Array.from(compactReason).slice(0, CORRECTION_REASON_MAX).join("");

  const ctx = await getWorkspaceContextV2(req, body.wid);
  if (!ctx) {
    return NextResponse.json(
      { code: 500, message: apiMsg(req, "internalError"), data: null },
      { status: 500 },
    );
  }
  if (!ctx.ok) return authFailure(ctx, req);

  // 纠偏写的是任务，不是 AI 执行行；权限口径与任务 PATCH 对齐。
  const denied = await requirePermission(ctx, "tasks", "update", req);
  if (denied) return denied;
  // 人工动作不需要高频：限流挡住脚本/误触批量写，正常运维不会触及。
  const limited = await checkRateLimit(req, `ai-execution-correction:${userId}`, {
    windowMs: 60_000,
    max: 10,
  });
  if (limited) return limited;
  const isPrivileged = ctx.member.role === "owner" || ctx.member.role === "admin";
  // 任务 PATCH 的既有规则：只有 owner/admin 可以改派。
  if (body.action === "reassign" && !isPrivileged) {
    return NextResponse.json(
      { code: 403, message: apiMsg(req, "onlyAdminAssign"), data: null },
      { status: 403 },
    );
  }

  try {
    const result = await runWithWorkspace(
      body.wid,
      async (tx) => {
        const execution = await tx.agentExecution.findFirst({
          where: {
            id,
            workspaceId: body.wid,
            ...(isPrivileged ? {} : { actorId: userId }),
          },
          select: { id: true, actorId: true, status: true, plan: true, results: true },
        });
        if (!execution) return { kind: "missing" as const };
        if (execution.status !== "done") return { kind: "notCorrectable" as const };

        // 防越界：只能纠偏本次执行实际创建、且成功落库的任务。
        const actions = readPlannedActions(execution.plan);
        const artifactIds = readResultArtifactIds(execution.results);
        let belongs = false;
        for (let index = 0; index < actions.length; index += 1) {
          if (actions[index]?.type === "createTask" && artifactIds[index] === body.taskId) {
            belongs = true;
            break;
          }
        }
        if (!belongs) return { kind: "targetInvalid" as const };

        const task = await tx.task.findFirst({
          where: { id: body.taskId, workspaceId: body.wid },
          select: {
            id: true,
            title: true,
            status: true,
            assigneeId: true,
            dueDate: true,
            deletedAt: true,
          },
        });
        if (!task || task.deletedAt) return { kind: "taskMissing" as const };
        if (task.status === "done") return { kind: "taskClosed" as const };

        let newAssigneeName: string | null = null;
        if (body.action === "reassign") {
          const assignee = await tx.member.findUnique({
            where: {
              userId_workspaceId: { userId: body.assigneeId, workspaceId: body.wid },
            },
            select: { userId: true, user: { select: { name: true } } },
          });
          if (!assignee) return { kind: "invalidAssignee" as const };
          newAssigneeName = assignee.user?.name ?? null;
        }

        // 审计日志存「当时的负责人姓名」：成员后续改名/离职，历史记录仍然可读。
        const previousAssignee = task.assigneeId
          ? await tx.member.findUnique({
              where: {
                userId_workspaceId: { userId: task.assigneeId, workspaceId: body.wid },
              },
              select: { user: { select: { name: true } } },
            })
          : null;
        const previousAssigneeName = previousAssignee?.user?.name ?? null;
        const effects = correctionEffects(
          body.action,
          { ...body, assigneeName: newAssigneeName },
          { ...task, assigneeName: previousAssigneeName },
        );
        const expected = new Date(body.expectedUpdatedAt);
        // 乐观锁按毫秒窗口比较：Prisma 的 Date 只有毫秒精度，而 PG 可能存微秒。
        // 直接等值会把正常时间戳误判成冲突。
        const updated =
          body.action === "reassign"
            ? await tx.$queryRaw<Array<{ id: string }>>`
                UPDATE tasks
                SET assignee_id = ${body.assigneeId}::uuid, updated_at = now()
                WHERE id = ${body.taskId}::uuid
                  AND workspace_id = ${body.wid}::uuid
                  AND deleted_at IS NULL
                  AND status <> 'done'
                  AND updated_at >= ${expected}::timestamptz
                  AND updated_at < ${expected}::timestamptz + interval '1 millisecond'
                RETURNING id
              `
            : body.action === "reschedule"
              ? await tx.$queryRaw<Array<{ id: string }>>`
                  UPDATE tasks
                  SET due_date = ${body.dueDate}::timestamptz, updated_at = now()
                  WHERE id = ${body.taskId}::uuid
                    AND workspace_id = ${body.wid}::uuid
                    AND deleted_at IS NULL
                    AND status <> 'done'
                    AND updated_at >= ${expected}::timestamptz
                    AND updated_at < ${expected}::timestamptz + interval '1 millisecond'
                  RETURNING id
                `
              : await tx.$queryRaw<Array<{ id: string }>>`
                  UPDATE tasks
                  SET status = 'done', updated_at = now()
                  WHERE id = ${body.taskId}::uuid
                    AND workspace_id = ${body.wid}::uuid
                    AND deleted_at IS NULL
                    AND status <> 'done'
                    AND updated_at >= ${expected}::timestamptz
                    AND updated_at < ${expected}::timestamptz + interval '1 millisecond'
                  RETURNING id
                `;
        if (updated.length === 0) return { kind: "conflict" as const };

        if (
          body.action === "reassign" &&
          body.assigneeId !== userId &&
          body.assigneeId !== task.assigneeId
        ) {
          // 不能用 notification.create：INSERT ... RETURNING 会让接收者的行再过一遍
          // SELECT 策略，而 app.user_id 是操作者时读不到他人通知（42501）。
          // notifyUsers 走 createMany（无 RETURNING），是仓库既定的跨用户通知写法。
          await notifyUsers(tx, [
            {
              userId: body.assigneeId,
              workspaceId: body.wid,
              type: "task_assigned",
              entityId: body.taskId,
              entityTitle: task.title,
            },
          ]);
        }

        const actor = await tx.member.findUnique({
          where: { userId_workspaceId: { userId, workspaceId: body.wid } },
          select: { user: { select: { name: true } } },
        });
        const entry = buildCorrectionEntry({
          userId,
          userName: actor?.user?.name ?? null,
          taskId: body.taskId,
          taskTitle: task.title,
          action: body.action,
          reason,
          from: correctionSnapshot(task, previousAssigneeName),
          to: effects.to,
        });

        // agent_executions 的写策略只对 cron op 开放；锁行后读改写，避免并发纠偏丢日志。
        await runWithAuthOpTx(tx, "cron", async (tx2) => {
          const rows = await tx2.$queryRaw<Array<{ corrections: unknown }>>`
            SELECT corrections FROM agent_executions
            WHERE id = ${id}::uuid AND workspace_id = ${body.wid}::uuid
              AND status = 'done'
            FOR UPDATE
          `;
          if (rows.length === 0) throw new CorrectionAuditMissingError();
          const next = appendCorrectionLog(readCorrections(rows[0].corrections), entry);
          const count = await tx2.$executeRaw`
            UPDATE agent_executions
            SET corrections = ${JSON.stringify(next)}::jsonb, updated_at = now()
            WHERE id = ${id}::uuid AND workspace_id = ${body.wid}::uuid
          `;
          if (count !== 1) throw new CorrectionAuditMissingError();
          return true;
        });
        return {
          kind: "ok" as const,
          entry,
          taskTitle: task.title,
          taskStatus: effects.to.status,
          syncUserId: effects.to.assigneeId ?? userId,
        };
      },
      userId,
    );

    if (result.kind === "missing" || result.kind === "taskMissing") {
      return NextResponse.json(
        {
          code: 404,
          message: apiMsg(
            req,
            result.kind === "taskMissing" ? "taskNotFound" : "aiExecutionNotFound",
          ),
          data: null,
        },
        { status: 404 },
      );
    }
    if (result.kind === "notCorrectable") {
      return NextResponse.json(
        { code: 409, message: apiMsg(req, "aiCorrectionNotAllowed"), data: null },
        { status: 409 },
      );
    }
    if (result.kind === "targetInvalid") {
      return NextResponse.json(
        { code: 400, message: apiMsg(req, "aiCorrectionTargetInvalid"), data: null },
        { status: 400 },
      );
    }
    if (result.kind === "taskClosed") {
      return NextResponse.json(
        { code: 409, message: apiMsg(req, "aiCorrectionTaskClosed"), data: null },
        { status: 409 },
      );
    }
    if (result.kind === "invalidAssignee") {
      return NextResponse.json(
        { code: 400, message: apiMsg(req, "assigneeNotMember"), data: null },
        { status: 400 },
      );
    }
    if (result.kind === "conflict") {
      return NextResponse.json(
        { code: 409, message: apiMsg(req, "taskOptimisticLockConflict"), data: null },
        { status: 409 },
      );
    }

    if (body.action === "reschedule") {
      // 与任务 PATCH 保持同样口径：截止日变更异步同步负责人日历，失败不阻塞纠偏。
      syncTaskToAllCalendars(body.taskId, result.syncUserId).catch((error) => {
        console.error("[ai-execution] correction calendar sync failed:", error);
      });
    }
    emitWorkspaceEvent(body.wid, {
      type: "task.updated",
      taskId: body.taskId,
      title: result.taskTitle,
      status: result.taskStatus,
      updatedBy: userId,
    });
    await trackServerEvent({
      userId,
      workspaceId: body.wid,
      name: "decision_execution_corrected",
      props: { executionId: id, taskId: body.taskId, action: body.action },
    });

    console.info(
      `[ai-execution] correction applied: execution=${id} task=${body.taskId} action=${body.action} by=${userId}`,
    );
    return NextResponse.json({
      code: 200,
      data: { correction: result.entry },
      message: apiMsg(req, "ok"),
    });
  } catch (error) {
    if (error instanceof z.ZodError) return invalid(req);
    if (error instanceof CorrectionAuditMissingError) {
      return NextResponse.json(
        { code: 404, message: apiMsg(req, "aiExecutionNotFound"), data: null },
        { status: 404 },
      );
    }
    console.error("[ai-execution] correction failed:", error);
    return NextResponse.json(
      { code: 500, message: apiMsg(req, "internalError"), data: null },
      { status: 500 },
    );
  }
}

export const POST = withRed(createCorrection);
