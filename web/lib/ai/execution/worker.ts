import type { Prisma } from "@prisma/client";
import { executeAiActionsStrict } from "@/lib/ai/executor";
import type { AiAction } from "@/lib/ai/executor";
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
    try {
      const plan = row.plan as { actions: AiAction[] };
      // 决策执行以 worker 已认领的 agent_execution 为确认态锚点；
      // 该路径先建决策文档再建任务，不能要求一条尚不存在的 Decision。
      const results = await executeAiActionsStrict(row.workspaceId, row.actorId, plan.actions, {
        executionId: row.id,
        leaseUntil: row.leaseUntil,
      });
      await completeAgentExecution(row.id, row.leaseUntil, {
        actions: results,
        summary: "decision execution completed",
      } as unknown as Prisma.InputJsonValue);
      stats.completed++;
    } catch (error) {
      await failAgentExecution(row, error);
      stats.failed++;
      if (row.attempts + 1 >= AGENT_EXECUTION_MAX_ATTEMPTS) stats.deadLetter++;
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
