import { Prisma } from "@prisma/client";
import { runWithAuthOp, runWithAuthOpTx, runWithWorkspace } from "@/lib/auth";
import { withUsageTracking } from "@/lib/ai/usage-middleware";
import { suggestOrchestrationWithUsage } from "@/lib/ai/orchestrator";
import {
  EXECUTION_MAX_INPUT_TOKENS,
  EXECUTION_MAX_OUTPUT_TOKENS,
  assertExecutionMembers,
  assertExecutionPlan,
  executionAnswerTokens,
  resolveExecutionRecipients,
} from "./plan";
import { assertCitationRange, assertSourceCitations } from "./sources";
import {
  appendFollowUpSection,
  loadWeeklyFollowUpDetails,
  stripFollowUpSection,
} from "./follow-up";
import { WEEK_MS, weeklyDelegationId } from "./weekly-key";

export { weeklyDelegationId } from "./weekly-key";

export const WEEKLY_DECISION_INPUT =
  "请根据当前工作区事实做本周运营决策：识别本周优先事项、逾期/阻塞、风险目标和待处理审批，形成一份周运营决策文档，创建后续任务并指派给真实工作区成员，同时通知相关成员。不要编造不存在的任务、成员或数字；信息不足写入待确认。";

export const DECISION_LOOP_CADENCE = "weekly";

export class DecisionLoopError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "DecisionLoopError";
  }
}

/**
 * 同周唯一键已被占用。对 API 是 409，对 cron 是「本周已有结果/正在生成」而非失败。
 */
export class DecisionLoopContentionError extends DecisionLoopError {
  constructor(message: string) {
    super(409, message);
    this.name = "DecisionLoopContentionError";
  }
}

/** 本次请求自己是同周的当前生成者，只是另一个并发请求正在模型调用中。 */
export class DecisionLoopBusyError extends DecisionLoopContentionError {
  constructor() {
    super("this week's decision is already being generated");
    this.name = "DecisionLoopBusyError";
  }
}

/** 同周记录由其他成员持有；手动 API 返回 409，cron 只跳过不记失败。 */
export class DecisionLoopOwnedByOtherError extends DecisionLoopContentionError {
  constructor() {
    super("this week's decision was created by another member");
    this.name = "DecisionLoopOwnedByOtherError";
  }
}

/** planning 只是模型生成阶段的占位状态，worker 只认 pending/processing。 */
const PLANNING_STATUS = "planning";
/**
 * 模型调用自身的超时是 30s/60s（主备各一次），30 分钟租约足以覆盖。
 * 若进程在租约内死亡，下一次运行可接管；超过租约的占位由 cron 清掉。
 */
const PLANNING_LEASE_MS = 30 * 60 * 1000;
const EMPTY_PLAN = { summary: "", reasoning: "", actions: [] };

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
async function assertLoopActor(wid: string, userId: string): Promise<string> {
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
  return member.role;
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

type WeeklyExecutionRow = Prisma.AgentExecutionGetPayload<object>;

/** 时间戳条件用半开区间，避免数据库微秒精度与 JS 毫秒精度做精确相等比较。 */
function timestampMatches(value: Date) {
  return { gte: value, lt: new Date(value.getTime() + 1) };
}

function isUniqueViolation(error: unknown): boolean {
  // 鸭子类型而不是 instanceof：Prisma 的错误类在测试/不同客户端产物下可能不是同一个构造器，
  // 但唯一键冲突的判据始终是 code === "P2002"。
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "P2002"
  );
}

async function findWeeklyExecution(
  wid: string,
  userId: string,
  delegationId: string,
): Promise<WeeklyExecutionRow | null> {
  return runWithWorkspace(
    wid,
    (tx) =>
      tx.agentExecution.findUnique({
        where: { workspaceId_delegationId: { workspaceId: wid, delegationId } },
      }),
    userId,
  );
}

interface PlanningClaim {
  id: string;
  leaseUntil: Date;
}

function planningLease(row: WeeklyExecutionRow): Date {
  if (!row.leaseUntil) {
    throw new DecisionLoopError(409, "weekly decision claim has no lease");
  }
  return row.leaseUntil;
}

function isPrivilegedRole(role: string): boolean {
  return role === "owner" || role === "admin";
}

/**
 * 在模型调用前先占用 `(workspaceId, delegationId)` 唯一键。
 * `planning` 不会被 worker 认领，因此两个并发请求里只有一个能进入模型调用；
 * 另一个拿到 409，而不是重复支付一次模型费用。
 *
 * 租约显式写入 `leaseUntil`，不复用 `updatedAt` 作为锁令牌。只有原执行者或
 * owner/admin 能接管过期占位；普通成员不能改写他人记录的归属。
 */
async function acquirePlanningClaim(
  wid: string,
  userId: string,
  role: string,
  delegationId: string,
  now: Date,
): Promise<
  { kind: "existing"; row: WeeklyExecutionRow } | { kind: "claimed"; claim: PlanningClaim }
> {
  const nextLease = new Date(now.getTime() + PLANNING_LEASE_MS);
  try {
    const row = await runWithWorkspace(
      wid,
      (tx) =>
        runWithAuthOpTx(tx, "cron", (tx2) =>
          tx2.agentExecution.create({
            data: {
              workspaceId: wid,
              delegationId,
              actorId: userId,
              input: WEEKLY_DECISION_INPUT,
              plan: EMPTY_PLAN as unknown as Prisma.InputJsonValue,
              sources: [] as unknown as Prisma.InputJsonValue,
              status: PLANNING_STATUS,
              leaseUntil: nextLease,
            },
          }),
        ),
      userId,
    );
    return { kind: "claimed", claim: { id: row.id, leaseUntil: planningLease(row) } };
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;

    const existing = await findWeeklyExecution(wid, userId, delegationId);
    if (!existing) throw error;
    if (existing.status !== PLANNING_STATUS) {
      if (existing.actorId !== userId) throw new DecisionLoopOwnedByOtherError();
      return { kind: "existing", row: existing };
    }

    // 进程在模型调用中死亡会留下 planning 占位；租约过期后才允许接管。
    // 兼容上一版没有 leaseUntil 的占位：按 updatedAt 年龄判断，绝不把刚创建
    // 但没有租约的行当成过期（滚动发布窗口内可能仍有旧进程在模型调用中）。
    const staleBefore = new Date(now.getTime() - PLANNING_LEASE_MS);
    const leaseExpired = existing.leaseUntil
      ? existing.leaseUntil <= now
      : existing.updatedAt < staleBefore;
    if (!leaseExpired) {
      if (existing.actorId !== userId) throw new DecisionLoopOwnedByOtherError();
      throw new DecisionLoopBusyError();
    }
    if (existing.actorId !== userId && !isPrivilegedRole(role)) {
      throw new DecisionLoopOwnedByOtherError();
    }

    const takeover = await runWithWorkspace(
      wid,
      (tx) =>
        runWithAuthOpTx(tx, "cron", (tx2) =>
          tx2.agentExecution.updateMany({
            where: {
              id: existing.id,
              workspaceId: wid,
              status: PLANNING_STATUS,
              actorId: existing.actorId,
              OR: [
                { leaseUntil: { lte: now } },
                { leaseUntil: null, updatedAt: { lt: staleBefore } },
              ],
            },
            data: { lastError: null, actorId: userId, leaseUntil: nextLease },
          }),
        ),
      userId,
    );
    if (takeover.count === 1) {
      const claimed = await findWeeklyExecution(wid, userId, delegationId);
      if (claimed) {
        return { kind: "claimed", claim: { id: claimed.id, leaseUntil: planningLease(claimed) } };
      }
    }
    throw new DecisionLoopContentionError("this week's decision claim changed hands");
  }
}

/**
 * 失败时只删除自己仍持有的 planning 占位；已接管/已完成的记录绝不覆盖。
 * 返回 true 表示确实删除了自己的占位，调用方才有资格写本次失败审计。
 */
async function releasePlanningClaim(
  wid: string,
  userId: string,
  claim: PlanningClaim,
): Promise<boolean> {
  try {
    const released = await runWithWorkspace(
      wid,
      (tx) =>
        runWithAuthOpTx(tx, "cron", (tx2) =>
          tx2.agentExecution.deleteMany({
            where: {
              id: claim.id,
              workspaceId: wid,
              status: PLANNING_STATUS,
              actorId: userId,
              leaseUntil: timestampMatches(claim.leaseUntil),
            },
          }),
        ),
      userId,
    );
    return released.count === 1;
  } catch (releaseError) {
    console.error("[decision-loop] failed to release planning claim:", releaseError);
    return false;
  }
}

/**
 * 生成并持久化一次周运营决策执行。
 * 模型调用发生在 cron/API 的调用方上下文；本函数只负责受限计划与待执行记录。
 */
export async function createWeeklyDecisionExecution(wid: string, userId: string, now = new Date()) {
  const actorRole = await assertLoopActor(wid, userId);
  const delegationId = weeklyDelegationId(now);
  const acquired = await acquirePlanningClaim(wid, userId, actorRole, delegationId, now);
  if (acquired.kind === "existing") return acquired.row;
  const claim = acquired.claim;

  try {
    // 回访事实只读、在模型调用前加载；读取失败由 loader 降级为说明，不阻断本周决策。
    // details.hit 是服务端事实：是否真的读到了上一周执行（不是模型自述），
    // 它随 plan 一起落库，供周回访覆盖率（周决策中命中上一周的比例）聚合。
    const followUpDetails = await loadWeeklyFollowUpDetails(wid, userId, actorRole, now);
    const followUpMarkdown = followUpDetails.markdown;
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
          followUpMarkdown,
        });
        return { result: generated, usage: generated.usage };
      },
    );
    if (!tracked.plan) {
      throw new DecisionLoopError(
        502,
        tracked.failure?.kind === "provider"
          ? `weekly decision provider error: ${tracked.failure.message}`
          : "weekly decision plan could not be generated",
      );
    }
    const inputTokens = tracked.usage?.inputTokens ?? 0;
    const outputTokens = tracked.usage?.outputTokens ?? 0;
    if (
      inputTokens > EXECUTION_MAX_INPUT_TOKENS ||
      executionAnswerTokens(tracked.usage) > EXECUTION_MAX_OUTPUT_TOKENS
    ) {
      throw new DecisionLoopError(429, "weekly decision exceeded the token budget");
    }

    const sourceCount = 0;
    assertCitationRange(tracked.plan.summary, sourceCount);
    assertCitationRange(tracked.plan.reasoning, sourceCount);
    const actions = assertExecutionPlan(tracked.plan);
    for (const action of actions) {
      if (action.type === "createDocument") {
        assertCitationRange(action.title, sourceCount);
        assertSourceCitations(action.markdown, []);
      } else if (action.type === "createTask") {
        assertCitationRange(action.title, sourceCount);
        assertCitationRange(action.description, sourceCount);
      } else if (action.type === "notify") {
        assertCitationRange(action.message, sourceCount);
      }
    }
    // 回访段由服务端追加到第一份决策文档；所有文档先剥离模型伪造的同名段，
    // 引文范围校验已在追加前完成。多文档时只挂一次，避免重复。
    const strippedActions = actions.map((action) =>
      action.type === "createDocument"
        ? { ...action, markdown: stripFollowUpSection(action.markdown) }
        : action,
    );
    let followUpAttached = false;
    const actionsWithFollowUp = strippedActions.map((action) => {
      if (action.type !== "createDocument" || followUpAttached) return action;
      followUpAttached = true;
      return { ...action, markdown: appendFollowUpSection(action.markdown, followUpMarkdown) };
    });

    return await runWithWorkspace(
      wid,
      async (tx) => {
        const resolvedActions = await resolveExecutionRecipients(tx, wid, actionsWithFollowUp);
        await assertExecutionMembers(tx, wid, resolvedActions);
        return runWithAuthOpTx(tx, "cron", async (tx2) => {
          const updated = await tx2.agentExecution.updateMany({
            where: {
              id: claim.id,
              workspaceId: wid,
              status: PLANNING_STATUS,
              actorId: userId,
              leaseUntil: timestampMatches(claim.leaseUntil),
            },
            data: {
              plan: {
                summary: tracked.plan!.summary,
                reasoning: tracked.plan!.reasoning,
                actions: resolvedActions,
                followUpWeek: followUpDetails.week,
                followUpHit: followUpDetails.hit,
              } as unknown as Prisma.InputJsonValue,
              sources: [] as unknown as Prisma.InputJsonValue,
              inputTokens,
              outputTokens,
              status: "pending",
              nextAttemptAt: new Date(),
              leaseUntil: null,
              lastError: null,
              attempts: 0,
            },
          });
          if (updated.count !== 1) throw new DecisionLoopBusyError();
          const row = await tx2.agentExecution.findUnique({ where: { id: claim.id } });
          if (!row) throw new DecisionLoopError(409, "weekly decision claim disappeared");
          return row;
        });
      },
      userId,
    );
  } catch (error) {
    const released = await releasePlanningClaim(wid, userId, claim);
    // 占位已被接管时，说明另一执行者仍持有本周记录；迟到失败不能再写 dead_letter。
    if (released && !(error instanceof DecisionLoopContentionError)) {
      await recordDecisionLoopFailure(wid, userId, now, error);
    }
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
  // 进程死亡会留下过期的 planning 占位；每周键翻篇后它们不会再被当前周查询命中。
  // 有界清理只删租约已过期（或上一版无租约且 updatedAt 已过租约时长）的内部占位，
  // 不触碰 pending/processing；清理失败只记日志，不能拖垮本次 cron 调度。
  const staleBefore = new Date(now.getTime() - PLANNING_LEASE_MS);
  try {
    const swept = await runWithAuthOp("cron", (tx) =>
      tx.agentExecution.deleteMany({
        where: {
          status: PLANNING_STATUS,
          OR: [{ leaseUntil: { lte: now } }, { leaseUntil: null, updatedAt: { lt: staleBefore } }],
        },
      }),
    );
    if (swept.count > 0) {
      console.warn("[decision-loop] cleared stale planning claims:", swept.count);
    }
  } catch (sweepError) {
    console.error("[decision-loop] stale planning sweep failed:", sweepError);
  }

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
          workspaceId: schedule.workspaceId,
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
          where: { id: schedule.id, workspaceId: schedule.workspaceId },
          data: { lastExecutionId: execution.id, lastError: null },
        }),
      );
      generated++;
    } catch (error) {
      // 同周唯一键由另一条手动/cron 请求持有（生成中或已生成）：不是失败，
      // 不写 dead_letter。计划已在上面推进到下一周期，本周结果由持有者落库。
      if (error instanceof DecisionLoopContentionError) continue;
      failed++;
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 2000);
      await runWithAuthOp("cron", (tx) =>
        tx.agentDecisionLoop.update({
          where: { id: schedule.id, workspaceId: schedule.workspaceId },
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
