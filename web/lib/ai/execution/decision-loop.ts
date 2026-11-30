import { Prisma } from "@prisma/client";
import { runWithAuthOp, runWithAuthOpTx, runWithWorkspace } from "@/lib/auth";
import { withUsageTracking } from "@/lib/ai/usage-middleware";
import { suggestOrchestrationWithUsage } from "@/lib/ai/orchestrator";
import {
  EXECUTION_MAX_INPUT_TOKENS,
  EXECUTION_MAX_OUTPUT_TOKENS,
  assertExecutionMembers,
  assertExecutionPlan,
  resolveExecutionRecipients,
} from "./plan";
import { assertCitationRange, assertSourceCitations } from "./sources";

export const WEEKLY_DECISION_INPUT =
  "请根据当前工作区事实做本周运营决策：识别本周优先事项、逾期/阻塞、风险目标和待处理审批，形成一份周运营决策文档，创建后续任务并指派给真实工作区成员，同时通知相关成员。不要编造不存在的任务、成员或数字；信息不足写入待确认。";

export const DECISION_LOOP_CADENCE = "weekly";
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export class DecisionLoopError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "DecisionLoopError";
  }
}

export interface DecisionLoopInput {
  enabled: boolean;
  nextRunAt?: string;
}

/** 下周一 UTC 01:00（中国标准时间周一 09:00）作为默认调度。 */
export function defaultWeeklyRunAt(now = new Date()): Date {
  const candidate = new Date(now.getTime());
  candidate.setUTCHours(1, 0, 0, 0);
  const day = candidate.getUTCDay(); // 0=Sunday, 1=Monday
  let addDays = (1 - day + 7) % 7;
  if (addDays === 0 && candidate <= now) addDays = 7;
  candidate.setUTCDate(candidate.getUTCDate() + addDays);
  return candidate;
}

/** ISO 周一开始的日期，作为同一工作区一周内的幂等键。 */
export function weeklyDelegationId(now = new Date()): string {
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const offset = (day.getUTCDay() + 6) % 7;
  day.setUTCDate(day.getUTCDate() - offset);
  return `weekly-${day.toISOString().slice(0, 10)}`;
}

function nextFutureRunAt(nextRunAt: Date, now: Date): Date {
  let next = new Date(nextRunAt.getTime());
  while (next <= now) next = new Date(next.getTime() + WEEK_MS);
  return next;
}

function validDate(value: string): Date {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new DecisionLoopError(400, "invalid nextRunAt");
  return date;
}

/** cron 不能沿用已移除/已降级成员的身份写入；计划执行身份每次运行都要复核。 */
async function assertLoopActor(wid: string, userId: string): Promise<void> {
  const member = await runWithWorkspace(
    wid,
    (tx) =>
      tx.member.findFirst({
        where: { workspaceId: wid, userId },
        select: { role: true },
      }),
    userId,
  );
  if (!member || member.role === "viewer") {
    throw new DecisionLoopError(403, "decision loop owner is no longer allowed to write");
  }
}

export async function getDecisionLoop(wid: string, userId: string) {
  return runWithWorkspace(
    wid,
    (tx) => tx.agentDecisionLoop.findUnique({ where: { workspaceId: wid } }),
    userId,
  );
}

export async function upsertDecisionLoop(wid: string, userId: string, input: DecisionLoopInput) {
  const now = new Date();
  const nextRunAt = input.nextRunAt ? validDate(input.nextRunAt) : undefined;
  if (nextRunAt && input.enabled && nextRunAt <= now) {
    throw new DecisionLoopError(400, "nextRunAt must be in the future");
  }
  const existing = await getDecisionLoop(wid, userId);
  const effectiveNext =
    nextRunAt ??
    (existing && (!input.enabled || existing.nextRunAt > now)
      ? undefined
      : defaultWeeklyRunAt(now));

  return runWithWorkspace(
    wid,
    (tx) =>
      tx.agentDecisionLoop.upsert({
        where: { workspaceId: wid },
        create: {
          workspaceId: wid,
          createdBy: userId,
          enabled: input.enabled,
          cadence: DECISION_LOOP_CADENCE,
          nextRunAt: effectiveNext ?? defaultWeeklyRunAt(now),
        },
        update: {
          enabled: input.enabled,
          // 允许 owner/admin 接管计划时把执行身份改成当前配置者；
          // 路由已限制非 owner/admin 修改他人的计划。
          createdBy: userId,
          ...(effectiveNext ? { nextRunAt: effectiveNext } : {}),
          ...(input.enabled ? { lastError: null } : {}),
        },
      }),
    userId,
  );
}

async function recordDecisionLoopFailure(
  wid: string,
  actorId: string,
  now: Date,
  error: unknown,
): Promise<void> {
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 2000);
  // 失败记录不能占用本周成功执行键，否则本周后续恢复后无法再生成。
  const failureDelegationId = `${weeklyDelegationId(now)}-failed-${now.getTime()}`;
  try {
    await runWithAuthOp("cron", (tx) =>
      tx.agentExecution.create({
        data: {
          workspaceId: wid,
          delegationId: failureDelegationId,
          actorId,
          input: WEEKLY_DECISION_INPUT,
          plan: {
            summary: "本周运营决策未生成",
            reasoning: "",
            actions: [],
          } as unknown as Prisma.InputJsonValue,
          sources: [] as unknown as Prisma.InputJsonValue,
          status: "dead_letter",
          lastError: message,
          finishedAt: new Date(),
        },
      }),
    );
  } catch (recordError) {
    // 同一周已有记录（例如手动运行先落盘）时保留原记录，不覆盖成功/失败证据。
    if (
      !(recordError instanceof Prisma.PrismaClientKnownRequestError) ||
      recordError.code !== "P2002"
    ) {
      console.error("[decision-loop] failed to record failure:", recordError);
    }
  }
}

/**
 * 生成并持久化一次周运营决策执行。
 * 模型调用发生在 cron/API 的调用方上下文；本函数只负责受限计划与待执行记录。
 */
export async function createWeeklyDecisionExecution(wid: string, userId: string, now = new Date()) {
  await assertLoopActor(wid, userId);
  const delegationId = weeklyDelegationId(now);
  const existing = await runWithWorkspace(
    wid,
    (tx) =>
      tx.agentExecution.findUnique({
        where: { workspaceId_delegationId: { workspaceId: wid, delegationId } },
      }),
    userId,
  );
  if (existing) {
    if (existing.actorId !== userId) {
      throw new DecisionLoopError(409, "this week's decision was created by another member");
    }
    return existing;
  }

  try {
    const tracked = await withUsageTracking(
      {
        workspaceId: wid,
        userId,
        capability: "decision_execution",
        model: "deepseek-reasoner",
      },
      async () => {
        const generated = await suggestOrchestrationWithUsage(wid, userId, WEEKLY_DECISION_INPUT, {
          mode: "execution",
        });
        return { result: generated, usage: generated.usage };
      },
    );
    if (!tracked.plan) {
      throw new DecisionLoopError(502, "weekly decision plan could not be generated");
    }
    const inputTokens = tracked.usage?.inputTokens ?? 0;
    const outputTokens = tracked.usage?.outputTokens ?? 0;
    if (inputTokens > EXECUTION_MAX_INPUT_TOKENS || outputTokens > EXECUTION_MAX_OUTPUT_TOKENS) {
      throw new DecisionLoopError(429, "weekly decision exceeded the token budget");
    }

    const sourceCount = 0;
    assertCitationRange(tracked.plan.summary, sourceCount);
    assertCitationRange(tracked.plan.reasoning, sourceCount);
    const actions = assertExecutionPlan(tracked.plan);
    for (const action of actions) {
      if (action.type === "createDocument") {
        assertCitationRange(action.title, sourceCount);
        assertSourceCitations(action.markdown, sourceCount);
      } else if (action.type === "createTask") {
        assertCitationRange(action.title, sourceCount);
        assertCitationRange(action.description, sourceCount);
      } else if (action.type === "notify") {
        assertCitationRange(action.message, sourceCount);
      }
    }

    return await runWithWorkspace(
      wid,
      async (tx) => {
        const resolvedActions = await resolveExecutionRecipients(tx, wid, actions);
        await assertExecutionMembers(tx, wid, resolvedActions);
        return runWithAuthOpTx(tx, "cron", (tx2) =>
          tx2.agentExecution.create({
            data: {
              workspaceId: wid,
              delegationId,
              actorId: userId,
              input: WEEKLY_DECISION_INPUT,
              plan: {
                summary: tracked.plan!.summary,
                reasoning: tracked.plan!.reasoning,
                actions: resolvedActions,
              } as unknown as Prisma.InputJsonValue,
              sources: [] as unknown as Prisma.InputJsonValue,
              inputTokens,
              outputTokens,
            },
          }),
        );
      },
      userId,
    );
  } catch (error) {
    await recordDecisionLoopFailure(wid, userId, now, error);
    throw error;
  }
}

export interface DecisionLoopRunStats {
  due: number;
  generated: number;
  failed: number;
}

/**
 * cron 只做有界调度：认领到期计划、生成一次执行、推进到下一个未来周期。
 * 模型/权限失败会留下 dead_letter 记录并推进计划，避免每分钟重复收费。
 */
export async function runDueDecisionLoops(now = new Date()): Promise<DecisionLoopRunStats> {
  const due = await runWithAuthOp("cron", (tx) =>
    tx.agentDecisionLoop.findMany({
      where: { enabled: true, nextRunAt: { lte: now } },
      orderBy: { nextRunAt: "asc" },
      take: 5,
    }),
  );

  let generated = 0;
  let failed = 0;
  for (const schedule of due) {
    const nextRunAt = nextFutureRunAt(schedule.nextRunAt, now);
    const claimed = await runWithAuthOp("cron", (tx) =>
      tx.agentDecisionLoop.updateMany({
        where: {
          id: schedule.id,
          enabled: true,
          // 用 <= now 做条件认领而不是精确时间相等：数据库时间戳可能是微秒精度，
          // Prisma 读取后只保留毫秒，精确相等会让计划永远认领失败。
          nextRunAt: { lte: now },
        },
        data: { nextRunAt, lastRunAt: now, lastError: null },
      }),
    );
    if (claimed.count !== 1) continue;

    try {
      const execution = await createWeeklyDecisionExecution(
        schedule.workspaceId,
        schedule.createdBy,
        now,
      );
      await runWithAuthOp("cron", (tx) =>
        tx.agentDecisionLoop.update({
          where: { id: schedule.id },
          data: { lastExecutionId: execution.id, lastError: null },
        }),
      );
      generated++;
    } catch (error) {
      failed++;
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 2000);
      await runWithAuthOp("cron", (tx) =>
        tx.agentDecisionLoop.update({
          where: { id: schedule.id },
          data: {
            lastError: message,
            ...(error instanceof DecisionLoopError && error.status === 403
              ? { enabled: false }
              : {}),
          },
        }),
      );
    }
  }
  return { due: due.length, generated, failed };
}
