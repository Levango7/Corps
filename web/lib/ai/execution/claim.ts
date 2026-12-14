import type { Prisma } from "@prisma/client";
import { runWithAuthOpTx, runWithWorkspace } from "@/lib/auth";

/** 通用执行委托在模型调用前的内部占位；worker 只认 pending/processing。 */
export const EXECUTION_CLAIM_STATUS = "planning";
/** 模型调用 30s/60s，30 分钟租约足以覆盖；过期由 decision-loop 的 cron 清理。 */
export const EXECUTION_CLAIM_LEASE_MS = 30 * 60 * 1000;

const EMPTY_PLAN = { summary: "", reasoning: "", actions: [] };

export type ExecutionRow = Prisma.AgentExecutionGetPayload<object>;

export interface ExecutionClaim {
  id: string;
  leaseUntil: Date;
}

/** 同 delegationId 已有另一条请求在生成中。 */
export class ExecutionClaimBusyError extends Error {
  readonly status = 409;
  constructor(message = "this delegation is already being processed") {
    super(message);
    this.name = "ExecutionClaimBusyError";
  }
}

/** 记录由其他成员持有；不能借重放读取其内容。 */
export class ExecutionClaimOwnedByOtherError extends Error {
  readonly status = 409;
  constructor(message = "this delegation was created by another member") {
    super(message);
    this.name = "ExecutionClaimOwnedByOtherError";
  }
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "P2002"
  );
}

function timestampMatches(value: Date) {
  return { gte: value, lt: new Date(value.getTime() + 1) };
}

function planningLease(row: ExecutionRow): Date {
  if (!row.leaseUntil) throw new ExecutionClaimBusyError("claim has no lease");
  return row.leaseUntil;
}

async function findByDelegation(
  wid: string,
  userId: string,
  delegationId: string,
): Promise<ExecutionRow | null> {
  return runWithWorkspace(
    wid,
    (tx) =>
      tx.agentExecution.findUnique({
        where: { workspaceId_delegationId: { workspaceId: wid, delegationId } },
      }),
    userId,
  );
}

export async function acquireExecutionClaim(input: {
  wid: string;
  userId: string;
  delegationId: string;
  input: string;
  sources: Prisma.InputJsonValue;
  now?: Date;
}): Promise<{ kind: "existing"; row: ExecutionRow } | { kind: "claimed"; claim: ExecutionClaim }> {
  const now = input.now ?? new Date();
  const nextLease = new Date(now.getTime() + EXECUTION_CLAIM_LEASE_MS);

  try {
    const row = await runWithWorkspace(
      input.wid,
      (tx) =>
        runWithAuthOpTx(tx, "cron", (tx2) =>
          tx2.agentExecution.create({
            data: {
              workspaceId: input.wid,
              delegationId: input.delegationId,
              actorId: input.userId,
              input: input.input,
              plan: EMPTY_PLAN as unknown as Prisma.InputJsonValue,
              sources: input.sources,
              status: EXECUTION_CLAIM_STATUS,
              leaseUntil: nextLease,
            },
          }),
        ),
      input.userId,
    );
    return { kind: "claimed", claim: { id: row.id, leaseUntil: planningLease(row) } };
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;

    const existing = await findByDelegation(input.wid, input.userId, input.delegationId);
    if (!existing) throw error;
    if (existing.actorId !== input.userId) throw new ExecutionClaimOwnedByOtherError();
    if (existing.status !== EXECUTION_CLAIM_STATUS) return { kind: "existing", row: existing };

    const staleBefore = new Date(now.getTime() - EXECUTION_CLAIM_LEASE_MS);
    const leaseExpired = existing.leaseUntil
      ? existing.leaseUntil <= now
      : existing.updatedAt < staleBefore;
    if (!leaseExpired) throw new ExecutionClaimBusyError();

    const takeover = await runWithWorkspace(
      input.wid,
      (tx) =>
        runWithAuthOpTx(tx, "cron", (tx2) =>
          tx2.agentExecution.updateMany({
            where: {
              id: existing.id,
              workspaceId: input.wid,
              status: EXECUTION_CLAIM_STATUS,
              actorId: input.userId,
              OR: [
                { leaseUntil: { lte: now } },
                { leaseUntil: null, updatedAt: { lt: staleBefore } },
              ],
            },
            data: {
              lastError: null,
              input: input.input,
              sources: input.sources,
              leaseUntil: nextLease,
            },
          }),
        ),
      input.userId,
    );
    if (takeover.count === 1) {
      const claimed = await findByDelegation(input.wid, input.userId, input.delegationId);
      if (claimed) {
        return { kind: "claimed", claim: { id: claimed.id, leaseUntil: planningLease(claimed) } };
      }
    }
    throw new ExecutionClaimBusyError("claim changed hands");
  }
}

/** 成功时把占位原子推进为 pending；旧租约不能覆盖其他请求。 */
export async function finalizeExecutionClaim(input: {
  wid: string;
  userId: string;
  claim: ExecutionClaim;
  plan: Prisma.InputJsonValue;
  sources: Prisma.InputJsonValue;
  inputTokens: number;
  outputTokens: number;
}): Promise<ExecutionRow> {
  return runWithWorkspace(
    input.wid,
    (tx) =>
      runWithAuthOpTx(tx, "cron", async (tx2) => {
        const updated = await tx2.agentExecution.updateMany({
          where: {
            id: input.claim.id,
            workspaceId: input.wid,
            status: EXECUTION_CLAIM_STATUS,
            actorId: input.userId,
            leaseUntil: timestampMatches(input.claim.leaseUntil),
          },
          data: {
            plan: input.plan,
            sources: input.sources,
            inputTokens: input.inputTokens,
            outputTokens: input.outputTokens,
            status: "pending",
            nextAttemptAt: new Date(),
            leaseUntil: null,
            lastError: null,
            attempts: 0,
          },
        });
        if (updated.count !== 1) throw new ExecutionClaimBusyError("claim expired");
        const row = await tx2.agentExecution.findFirst({
          where: { id: input.claim.id, workspaceId: input.wid },
        });
        if (!row) throw new ExecutionClaimBusyError("claim disappeared");
        return row;
      }),
    input.userId,
  );
}

/**
 * 模型/上游失败时把占位推进为 dead_letter，并写入可读原因（审计记录）。
 *
 * 与 releaseExecutionClaim 的区别：release 用于**用户输入/计划校验**失败
 * （422，无执行价值，不该污染执行列表）；本函数用于**模型调用失败或输出不可解析**，
 * 失败本身是产品事实——用户需要看到「这次委托失败了、为什么」，管理员也需要
 * 可追溯的记录。守卫条件与 release 相同：只动自己仍持有的 fresh 占位。
 */
export async function failExecutionClaim(input: {
  wid: string;
  userId: string;
  claim: ExecutionClaim;
  error: string;
  now?: Date;
}): Promise<boolean> {
  const now = input.now ?? new Date();
  try {
    const failed = await runWithWorkspace(
      input.wid,
      (tx) =>
        runWithAuthOpTx(tx, "cron", async (tx2) => {
          const updated = await tx2.agentExecution.updateMany({
            where: {
              id: input.claim.id,
              workspaceId: input.wid,
              status: EXECUTION_CLAIM_STATUS,
              actorId: input.userId,
              leaseUntil: timestampMatches(input.claim.leaseUntil),
            },
            data: {
              status: "dead_letter",
              lastError: input.error.slice(0, 2000),
              leaseUntil: null,
              finishedAt: now,
            },
          });
          return updated.count === 1;
        }),
      input.userId,
    );
    return failed;
  } catch (error) {
    console.error("[execution-claim] failed to record failure:", error);
    return false;
  }
}

/** 模型/校验失败时只删除自己仍持有的占位。 */
export async function releaseExecutionClaim(input: {
  wid: string;
  userId: string;
  claim: ExecutionClaim;
}): Promise<boolean> {
  try {
    const released = await runWithWorkspace(
      input.wid,
      (tx) =>
        runWithAuthOpTx(tx, "cron", (tx2) =>
          tx2.agentExecution.deleteMany({
            where: {
              id: input.claim.id,
              workspaceId: input.wid,
              status: EXECUTION_CLAIM_STATUS,
              actorId: input.userId,
              leaseUntil: timestampMatches(input.claim.leaseUntil),
            },
          }),
        ),
      input.userId,
    );
    return released.count === 1;
  } catch (error) {
    console.error("[execution-claim] failed to release claim:", error);
    return false;
  }
}
