import { runWithAuthOpTx, runWithWorkspace } from "@/lib/auth";
import type { AiAction, AiActionResult } from "@/lib/ai/executor";

export class ExecutionRollbackError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ExecutionRollbackError";
  }
}

function idOf(result: AiActionResult): string {
  if (!result.success || !result.result || typeof result.result !== "object") {
    throw new ExecutionRollbackError(500, "execution result has no artifact id");
  }
  const id = (result.result as { id?: unknown }).id;
  if (typeof id !== "string" || !id) {
    throw new ExecutionRollbackError(500, "execution result has no artifact id");
  }
  return id;
}

/** 只撤销本委托创建且仍保持原样的产物；任何后续修改都使整笔撤销失败。 */
export async function rollbackAgentExecution(wid: string, id: string, actorId: string) {
  return runWithWorkspace(
    wid,
    async (tx) => {
      const execution = await tx.agentExecution.findFirst({
        where: { id, workspaceId: wid },
      });
      if (!execution) throw new ExecutionRollbackError(404, "execution not found");
      if (execution.status !== "done") {
        throw new ExecutionRollbackError(409, "execution is not reversible in its current state");
      }
      const plan = execution.plan as { actions: AiAction[] };
      const envelope = execution.results as { actions?: AiActionResult[] } | null;
      const results = envelope?.actions;
      if (!results || results.length !== plan.actions.length) {
        throw new ExecutionRollbackError(500, "execution results do not match the plan");
      }

      // 先全部预检，再删除；中途发现用户后续编辑不会留下半撤销状态。
      for (const [index, action] of plan.actions.entries()) {
        const artifactId = idOf(results[index]);
        if (action.type === "createDocument") {
          const pristine = await tx.document.findFirst({
            where: {
              id: artifactId,
              workspaceId: wid,
              title: action.title,
              markdown: action.markdown,
            },
            select: { id: true },
          });
          if (!pristine)
            throw new ExecutionRollbackError(409, "document was edited after execution");
        } else if (action.type === "createTask") {
          const pristine = await tx.task.findFirst({
            where: {
              id: artifactId,
              workspaceId: wid,
              title: action.title,
              status: { not: "done" },
            },
            select: { id: true },
          });
          if (!pristine) throw new ExecutionRollbackError(409, "task was changed after execution");
        } else if (action.type === "notify") {
          const pristine = await tx.notification.findFirst({
            where: { id: artifactId, workspaceId: wid },
            select: { id: true },
          });
          if (!pristine)
            throw new ExecutionRollbackError(409, "notification was changed after execution");
        } else {
          throw new ExecutionRollbackError(500, "execution plan contains a disallowed action");
        }
      }

      return runWithAuthOpTx(tx, "cron", async (tx2) => {
        for (const [index, action] of [...plan.actions.entries()].reverse()) {
          const artifactId = idOf(results[index]);
          if (action.type === "createDocument") {
            await tx2.document.deleteMany({ where: { id: artifactId, workspaceId: wid } });
          } else if (action.type === "createTask") {
            await tx2.task.deleteMany({ where: { id: artifactId, workspaceId: wid } });
          } else if (action.type === "notify") {
            await tx2.notification.deleteMany({ where: { id: artifactId, workspaceId: wid } });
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
    actorId,
  );
}
