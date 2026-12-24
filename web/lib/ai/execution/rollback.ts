import type { Prisma } from "@prisma/client";
import { runWithAuthOpTx, runWithWorkspace } from "@/lib/auth";
import type { AiAction, AiActionResult } from "@/lib/ai/executor";

/** 撤销失败的结构化原因：路由据此把冲突解释成用户可读的双语文案。 */
export type ExecutionRollbackReason =
  | "missing_artifact"
  | "not_found"
  | "forbidden"
  | "not_reversible"
  | "result_mismatch"
  | "document_changed"
  | "task_changed"
  | "notification_changed"
  | "artifact_changed"
  | "disallowed_action";

export class ExecutionRollbackError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly reason?: ExecutionRollbackReason,
  ) {
    super(message);
    this.name = "ExecutionRollbackError";
  }
}

export interface RollbackOptions {
  /**
   * 调用方（路由）已校验 owner/admin 身份与文档/任务的 delete 权限后，允许代发起人撤销。
   * 此时事务不设置 `app.user_id`：notifications 的 SELECT/DELETE 策略在 user_id 为空时
   * 才允许读取 / 删除他人的行；若按当前操作人的 user_id 过滤，owner/admin 代撤销会被
   * 通知 RLS 误判为「通知被修改过」而 409。所有业务查询仍带 workspaceId。
   */
  allowProxy?: boolean;
}

function idOf(result: AiActionResult): string {
  if (!result.success || !result.result || typeof result.result !== "object") {
    throw new ExecutionRollbackError(
      500,
      "execution result has no artifact id",
      "missing_artifact",
    );
  }
  const id = (result.result as { id?: unknown }).id;
  if (typeof id !== "string" || !id) {
    throw new ExecutionRollbackError(
      500,
      "execution result has no artifact id",
      "missing_artifact",
    );
  }
  return id;
}

/**
 * 产物仍等于执行计划所创建的状态，才允许被整笔撤销。
 *
 * 这些条件会同时用于预检和删除（`deleteMany` 仍带同一组条件）：
 * 预检后到删除前若有人改派/改期/改正文，删除会返回 0 行并让事务整体回滚。
 * 不能只按 id 删除，否则 D3 纠偏或并发编辑过的任务、已发布/分享的文档会被静默删掉。
 */
export function pristineDocumentWhere(
  action: Extract<AiAction, { type: "createDocument" }>,
  ownerId: string,
): Prisma.DocumentWhereInput {
  return {
    title: action.title,
    markdown: action.markdown,
    publishedMarkdown: null,
    publishedAt: null,
    shareToken: null,
    shareExpiresAt: null,
    sharePassword: null,
    shareSlug: null,
    authorId: ownerId,
    spaceId: null,
    folderId: null,
    sortOrder: 0,
    icon: "file-text",
    emoji: null,
    currentVersion: 0,
    visibility: "private",
    deletedAt: null,
  };
}

export function pristineTaskWhere(
  action: Extract<AiAction, { type: "createTask" }>,
  ownerId: string,
): Prisma.TaskWhereInput {
  return {
    title: action.title,
    description: action.description,
    status: "todo",
    priority: action.priority,
    assigneeId: action.assigneeId ?? null,
    dueDate: action.dueDate ? new Date(action.dueDate) : null,
    sortOrder: 0,
    createdBy: ownerId,
    milestoneId: null,
    parentId: null,
    blocked: false,
    blockedReason: null,
    shareToken: null,
    shareExpiresAt: null,
    sharePassword: null,
    shareSlug: null,
    deletedAt: null,
  };
}

export function pristineNotificationWhere(
  action: Extract<AiAction, { type: "notify" }>,
): Prisma.NotificationWhereInput {
  return {
    type: "ai_notify",
    userId: action.userId,
    entityId: action.userId,
    entityTitle: action.message.slice(0, 255),
  };
}

/** 只撤销本委托创建且仍保持原样的产物；任何后续修改都使整笔撤销失败。 */
export async function rollbackAgentExecution(
  wid: string,
  id: string,
  actorId: string,
  options: RollbackOptions = {},
) {
  return runWithWorkspace(
    wid,
    async (tx) => {
      const execution = await tx.agentExecution.findFirst({
        where: { id, workspaceId: wid },
      });
      if (!execution) throw new ExecutionRollbackError(404, "execution not found", "not_found");
      if (execution.actorId !== actorId && !options.allowProxy) {
        throw new ExecutionRollbackError(
          403,
          "rolling back another member's execution requires proxy permission",
          "forbidden",
        );
      }
      if (execution.status !== "done") {
        throw new ExecutionRollbackError(
          409,
          "execution is not reversible in its current state",
          "not_reversible",
        );
      }
      const plan = execution.plan as { actions: AiAction[] };
      const envelope = execution.results as { actions?: AiActionResult[] } | null;
      const results = envelope?.actions;
      if (!results || results.length !== plan.actions.length) {
        throw new ExecutionRollbackError(
          500,
          "execution results do not match the plan",
          "result_mismatch",
        );
      }

      // 先全部预检，再删除；中途发现用户后续编辑不会留下半撤销状态。
      type PlannedDelete =
        | { kind: "document"; where: Prisma.DocumentWhereInput }
        | { kind: "task"; where: Prisma.TaskWhereInput }
        | { kind: "notification"; where: Prisma.NotificationWhereInput };
      const deletes: PlannedDelete[] = [];
      for (const [index, action] of plan.actions.entries()) {
        const artifactId = idOf(results[index]);
        if (action.type === "createDocument") {
          const where = {
            id: artifactId,
            workspaceId: wid,
            ...pristineDocumentWhere(action, execution.actorId),
          };
          const pristine = await tx.document.findFirst({
            where,
            select: { id: true },
          });
          if (!pristine)
            throw new ExecutionRollbackError(
              409,
              "document was edited after execution",
              "document_changed",
            );
          deletes.push({ kind: "document", where });
        } else if (action.type === "createTask") {
          const where = {
            id: artifactId,
            workspaceId: wid,
            ...pristineTaskWhere(action, execution.actorId),
          };
          const pristine = await tx.task.findFirst({
            where,
            select: { id: true },
          });
          if (!pristine)
            throw new ExecutionRollbackError(
              409,
              "task was changed after execution",
              "task_changed",
            );
          deletes.push({ kind: "task", where });
        } else if (action.type === "notify") {
          const where = {
            id: artifactId,
            workspaceId: wid,
            ...pristineNotificationWhere(action),
          };
          const pristine = await tx.notification.findFirst({
            where,
            select: { id: true },
          });
          if (!pristine)
            throw new ExecutionRollbackError(
              409,
              "notification was changed after execution",
              "notification_changed",
            );
          deletes.push({ kind: "notification", where });
        } else {
          throw new ExecutionRollbackError(
            500,
            "execution plan contains a disallowed action",
            "disallowed_action",
          );
        }
      }

      return runWithAuthOpTx(tx, "cron", async (tx2) => {
        // 逆序删除并再次带上完整 pristine 条件：预检后被并发修改时 count=0，
        // 抛错让整笔事务回滚，而不是留下部分删除或删除已被人工修改的产物。
        for (const item of [...deletes].reverse()) {
          const deleted =
            item.kind === "document"
              ? await tx2.document.deleteMany({ where: item.where })
              : item.kind === "task"
                ? await tx2.task.deleteMany({ where: item.where })
                : await tx2.notification.deleteMany({ where: item.where });
          if (deleted.count !== 1) {
            throw new ExecutionRollbackError(
              409,
              "artifact changed during rollback",
              "artifact_changed",
            );
          }
        }
        return tx2.agentExecution.update({
          where: { id: execution.id },
          data: {
            status: "rolled_back",
            leaseUntil: null,
            lastError: null,
            results: {
              ...(envelope as unknown as Record<string, unknown>),
              rollback: { actorId, at: new Date().toISOString() },
            },
          },
        });
      });
    },
    // 代撤销需要读取/删除他人的通知：清空 app.user_id，让 notifications 的 RLS 按 workspace
    // 放行（路由已校验 owner/admin + delete 权限）；普通撤销仍钉住操作人。
    options.allowProxy ? "" : actorId,
  );
}
