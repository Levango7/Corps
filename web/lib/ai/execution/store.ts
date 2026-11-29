import { Prisma } from "@prisma/client";
import { runWithAuthOp } from "@/lib/auth";

export type AgentExecutionRow = Prisma.AgentExecutionGetPayload<object>;

export const AGENT_EXECUTION_LEASE_MS = 60_000;
export const AGENT_EXECUTION_MAX_ATTEMPTS = 5;

function backoffMs(attempts: number): number {
  const n = Math.max(1, Math.min(attempts, AGENT_EXECUTION_MAX_ATTEMPTS));
  return Math.min(60_000, 5_000 * 2 ** (n - 1));
}

/** 只有一个 worker 能把 pending 或过期 processing 改为 processing。 */
export async function claimNextAgentExecution(now = new Date()): Promise<AgentExecutionRow | null> {
  return runWithAuthOp("cron", async (tx) => {
    const candidate = await tx.agentExecution.findFirst({
      where: {
        OR: [
          { status: "pending", nextAttemptAt: { lte: now } },
          { status: "processing", leaseUntil: { lte: now } },
        ],
      },
      orderBy: [{ nextAttemptAt: "asc" }, { createdAt: "asc" }],
    });
    if (!candidate) return null;
    const leaseUntil = new Date(now.getTime() + AGENT_EXECUTION_LEASE_MS);
    const claimed = await tx.agentExecution.updateMany({
      where: {
        id: candidate.id,
        status: candidate.status,
        leaseUntil: candidate.leaseUntil,
      },
      data: { status: "processing", leaseUntil, lastError: null },
    });
    if (claimed.count !== 1) return null;
    return tx.agentExecution.findUnique({ where: { id: candidate.id } });
  });
}

/** 成功结果与终态同一短事务写入，旧租约不能覆盖其他 worker 的接管。 */
export async function completeAgentExecution(
  id: string,
  leaseUntil: Date,
  results: Prisma.InputJsonValue,
): Promise<number> {
  return runWithAuthOp("cron", async (tx) => {
    const result = await tx.agentExecution.updateMany({
      where: { id, status: "processing", leaseUntil },
      data: {
        status: "done",
        results,
        attempts: 0,
        leaseUntil: null,
        lastError: null,
        finishedAt: new Date(),
      },
    });
    return result.count;
  });
}

/** 失败退避；连续失败达到上限进入 dead_letter，禁止无限重试。 */
export async function failAgentExecution(row: AgentExecutionRow, error: unknown): Promise<number> {
  const attempts = row.attempts + 1;
  const dead = attempts >= AGENT_EXECUTION_MAX_ATTEMPTS;
  const nextAttemptAt = new Date(Date.now() + backoffMs(attempts));
  return runWithAuthOp("cron", async (tx) => {
    const result = await tx.agentExecution.updateMany({
      where: { id: row.id, status: "processing", leaseUntil: row.leaseUntil },
      data: {
        status: dead ? "dead_letter" : "pending",
        attempts: { increment: 1 },
        nextAttemptAt,
        leaseUntil: null,
        lastError: (error instanceof Error ? error.message : String(error)).slice(0, 2000),
      },
    });
    return result.count;
  });
}
