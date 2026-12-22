/**
 * activation 判定纯函数 + 执行完成后的激活记录。
 *
 * 2026-12-21 起，激活口径从「注册后 15 分钟内创建首个并指派给他人的任务」改为
 * 「注册后 15 分钟内完成第一次决策执行」：这才是当前主线的首次价值。
 * 旧 create_task → activation 触发已从 tasks 路由移除。
 */

export interface ActivationInput {
  /** 这是本工作区第一条 decision_execution_done（已排除 weekly- 周期任务）。 */
  isFirstExecution: boolean;
  /** 距该执行发起人注册的分钟数。 */
  minutesSinceRegister: number;
  /** 已存在的 activation_completed 事件数（同一工作区只记一次）。 */
  dupCount: number;
}

/** 15 分钟激活窗口（AC-07）。 */
const ACTIVATION_WINDOW_MIN = 15;

/**
 * 判定是否应打 activation_completed。
 * 条件：isFirstExecution && dupCount===0 && minutesSinceRegister ≤ 15
 */
export function shouldActivate(input: ActivationInput): boolean {
  return (
    input.isFirstExecution &&
    input.dupCount === 0 &&
    input.minutesSinceRegister <= ACTIVATION_WINDOW_MIN
  );
}

export interface FirstExecutionActivationInput {
  workspaceId: string;
  /** 执行发起人（用其 registration 时间计算 15 分钟窗口）。 */
  userId: string;
  executionId: string;
  delegationId: string;
  now?: Date;
}

/**
 * 在 `decision_execution_done` 事件落库之后调用。
 *
 * - 周运营决策（weekly-*）不算第一次主动委托；
 * - 只有本工作区首条 done 事件、且执行发起人注册 15 分钟内，才补一条
 *   `activation_completed`（与旧漏斗兼容，每个工作区只一次）；
 * - 查询/写入失败仅记录日志，不影响 worker 主流程（返回 false）。
 */
export async function trackFirstExecutionActivation(
  input: FirstExecutionActivationInput,
): Promise<boolean> {
  if (input.delegationId.startsWith("weekly-")) return false;
  try {
    const [{ runWithAuthOpTx, runWithWorkspace }, { trackServerEvent }] = await Promise.all([
      import("@/lib/auth"),
      import("@/lib/analytics-server"),
    ]);
    const now = input.now ?? new Date();
    // analytics_events 的 SELECT 策略要求 workspace_id GUC（或 provision）；
    // 只在事务里设 auth_op=cron 读不到事件。外层 runWithWorkspace 注入租户，内层再设 cron。
    const eligible = await runWithWorkspace(
      input.workspaceId,
      (tx) =>
        runWithAuthOpTx(tx, "cron", async (tx2) => {
          const dupCount = await tx2.analyticsEvent.count({
            where: { workspaceId: input.workspaceId, name: "activation_completed" },
          });
          if (dupCount > 0) return null;

          const doneCount = await tx2.analyticsEvent.count({
            where: { workspaceId: input.workspaceId, name: "decision_execution_done" },
          });
          const user = await tx2.user.findUnique({
            where: { id: input.userId },
            select: { createdAt: true },
          });
          if (!user) return null;
          const minutesSinceRegister = (now.getTime() - user.createdAt.getTime()) / 60_000;
          if (
            !shouldActivate({
              isFirstExecution: doneCount === 1,
              minutesSinceRegister,
              dupCount,
            })
          ) {
            return null;
          }
          return { minutesSinceRegister };
        }),
      input.userId,
    );
    if (!eligible) return false;

    await trackServerEvent({
      userId: input.userId,
      workspaceId: input.workspaceId,
      name: "activation_completed",
      props: {
        executionId: input.executionId,
        minutesSinceRegister: Math.round(eligible.minutesSinceRegister),
      },
    });
    return true;
  } catch (error) {
    console.error(
      `[analytics-activation] track first execution failed wid=${input.workspaceId}:`,
      error instanceof Error ? error.message : error,
    );
    return false;
  }
}
