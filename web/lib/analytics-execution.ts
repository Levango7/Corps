/**
 * 决策执行楔子事件（服务端 `trackServerEvent`）在分析概览里的汇总。
 *
 * 只计事件次数，不冒充 `agent_executions` 的权威状态：
 * - done / failed / rolled_back 每个执行只在终态记一次；
 * - corrected 是纠偏次数（同一执行可被纠偏多次）；
 * - failed 仅指进入 dead_letter 的终态，瞬时重试不算。
 */
export const EXECUTION_EVENT_NAMES = [
  "decision_execution_done",
  "decision_execution_failed",
  "decision_execution_corrected",
  "decision_execution_rolled_back",
] as const;

export interface ExecutionEventSummary {
  done: number;
  failed: number;
  corrected: number;
  rolledBack: number;
  /** done / (done + failed + rolled_back)，0–100 整数；无终态事件时为 0。 */
  successRate: number;
  /** rolledBack / (done + rolledBack)，0–100 整数；分母为 0 时为 0。 */
  rollbackRate: number;
}

export function summarizeExecutionEvents(
  events: ReadonlyArray<{ name: string }>,
): ExecutionEventSummary {
  let done = 0;
  let failed = 0;
  let corrected = 0;
  let rolledBack = 0;
  for (const event of events) {
    if (event.name === "decision_execution_done") done += 1;
    else if (event.name === "decision_execution_failed") failed += 1;
    else if (event.name === "decision_execution_corrected") corrected += 1;
    else if (event.name === "decision_execution_rolled_back") rolledBack += 1;
  }
  const terminal = done + failed + rolledBack;
  const reversible = done + rolledBack;
  return {
    done,
    failed,
    corrected,
    rolledBack,
    successRate: terminal === 0 ? 0 : Math.round((done / terminal) * 100),
    rollbackRate: reversible === 0 ? 0 : Math.round((rolledBack / reversible) * 100),
  };
}

export interface FirstValueSummary {
  /** 窗口内同时有 register_success 与 done 事件的用户数。 */
  samples: number;
  /** 每位用户「注册 → 个人首条 decision_execution_done」分钟数的中位数；无样本时为 null。 */
  medianMinutes: number | null;
  /** 同一组样本的 P90（最近秩法，ceil(0.9*n)-1）；无样本时为 null。 */
  p90Minutes: number | null;
}

function eventTime(value: Date | string): number {
  const time = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(time) ? time : Number.NaN;
}

/**
 * 首次价值时间（14 天窗口内）：按 userId 关联 register_success 与首条
 * decision_execution_done，取中位分钟数。只覆盖窗口内同时有两条事件的用户。
 */
export function summarizeFirstValue(
  events: ReadonlyArray<{ name: string; userId?: string | null; createdAt: Date | string }>,
): FirstValueSummary {
  const registeredAt = new Map<string, number>();
  const firstDoneAt = new Map<string, number>();
  for (const event of events) {
    if (!event.userId) continue;
    if (event.name !== "register_success" && event.name !== "decision_execution_done") continue;
    const time = eventTime(event.createdAt);
    if (!Number.isFinite(time)) continue;
    const target = event.name === "register_success" ? registeredAt : firstDoneAt;
    const previous = target.get(event.userId);
    if (previous === undefined || time < previous) target.set(event.userId, time);
  }

  const durations: number[] = [];
  for (const [userId, registered] of registeredAt) {
    const done = firstDoneAt.get(userId);
    if (done === undefined) continue;
    durations.push(Math.max(0, (done - registered) / 60_000));
  }
  if (durations.length === 0) return { samples: 0, medianMinutes: null, p90Minutes: null };
  durations.sort((left, right) => left - right);
  const middle = Math.floor(durations.length / 2);
  const median =
    durations.length % 2 === 0
      ? (durations[middle - 1]! + durations[middle]!) / 2
      : durations[middle]!;
  const p90 = durations[Math.ceil(durations.length * 0.9) - 1]!;
  return {
    samples: durations.length,
    medianMinutes: Math.round(median * 10) / 10,
    p90Minutes: Math.round(p90 * 10) / 10,
  };
}
