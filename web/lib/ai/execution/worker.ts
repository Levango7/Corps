import type { Prisma } from "@prisma/client";
import { executeAiActionsStrict } from "@/lib/ai/executor";
import type { AiAction, AiActionResult } from "@/lib/ai/executor";
import { trackServerEvent } from "@/lib/analytics-server";
import { trackFirstExecutionActivation } from "@/lib/analytics-activation";
import {
  claimNextAgentExecution,
  completeAgentExecution,
  failAgentExecution,
  AGENT_EXECUTION_MAX_ATTEMPTS,
} from "./store";

export interface AgentExecutionBatchStats {
  claimed: number;
  completed: number;
  failed: number;
  deadLetter: number;
}

/** 每次只处理有界数量；文档/任务/通知在同一 RLS 事务内原子创建。 */
export async function processAgentExecutionBatch(limit = 20): Promise<AgentExecutionBatchStats> {
  const stats: AgentExecutionBatchStats = { claimed: 0, completed: 0, failed: 0, deadLetter: 0 };
  const boundedLimit = Math.max(1, Math.min(50, Math.trunc(limit)));

  for (let i = 0; i < boundedLimit; i++) {
    const row = await claimNextAgentExecution();
    if (!row || !row.leaseUntil) break;
    stats.claimed++;
    // executed 标记业务事务是否已提交：提交后终态登记失败绝不能走 failAgentExecution
    // （那会把执行退回 pending，下一次重试会重复建任务/文档/通知）。
    let executed = false;
    let results: AiActionResult[] | null = null;
    let actionCount = 0;
    try {
      const plan = row.plan as { actions: AiAction[] };
      actionCount = plan.actions.length;
      // 决策执行以 worker 已认领的 agent_execution 为确认态锚点；
      // 该路径先建决策文档再建任务，不能要求一条尚不存在的 Decision。
      results = await executeAiActionsStrict(row.workspaceId, row.actorId, plan.actions, {
        executionId: row.id,
        leaseUntil: row.leaseUntil,
      });
      executed = true;
      const completed = await completeAgentExecution(row.id, row.leaseUntil, {
        actions: results,
        summary: "decision execution completed",
      } as unknown as Prisma.InputJsonValue);
      if (completed !== 1) {
        // 租约已被接管：业务写入发生了，但完成记录不属于本次；不要覆盖他人的状态。
        console.error(`[agent-execution] completed but terminal update lost lease id=${row.id}`);
        continue;
      }
      stats.completed++;
      await trackServerEvent({
        userId: row.actorId,
        workspaceId: row.workspaceId,
        name: "decision_execution_done",
        props: { executionId: row.id, actionCount },
      });
      await trackFirstExecutionActivation({
        workspaceId: row.workspaceId,
        userId: row.actorId,
        executionId: row.id,
        delegationId: row.delegationId,
      });
    } catch (error) {
      if (executed) {
        // 业务已提交、终态登记抛错：重试一次条件回写；仍失败则保留 processing，
        // 不调用 failAgentExecution（避免把已执行的 plan 重新排队造成重复写入）。
        try {
          const completed = await completeAgentExecution(row.id, row.leaseUntil, {
            actions: results ?? [],
            summary: "decision execution completed",
          } as unknown as Prisma.InputJsonValue);
          if (completed === 1) {
            stats.completed++;
            await trackServerEvent({
              userId: row.actorId,
              workspaceId: row.workspaceId,
              name: "decision_execution_done",
              props: { executionId: row.id, actionCount },
            });
            await trackFirstExecutionActivation({
              workspaceId: row.workspaceId,
              userId: row.actorId,
              executionId: row.id,
              delegationId: row.delegationId,
            });
            continue;
          }
        } catch (retryError) {
          console.error("[agent-execution] terminal retry failed:", retryError);
        }
        console.error(
          `[agent-execution] business committed but terminal write failed id=${row.id}; leaving processing`,
        );
        continue;
      }
      await failAgentExecution(row, error);
      stats.failed++;
      if (row.attempts + 1 >= AGENT_EXECUTION_MAX_ATTEMPTS) {
        stats.deadLetter++;
        await trackServerEvent({
          userId: row.actorId,
          workspaceId: row.workspaceId,
          name: "decision_execution_failed",
          props: { executionId: row.id, attempts: row.attempts + 1 },
        });
      }
    }
  }
  return stats;
}

let workerRunning = false;
export async function runAgentExecutionWorker(limit = 20): Promise<AgentExecutionBatchStats> {
  if (workerRunning) return { claimed: 0, completed: 0, failed: 0, deadLetter: 0 };
  workerRunning = true;
  try {
    return await processAgentExecutionBatch(limit);
  } finally {
    workerRunning = false;
  }
}
