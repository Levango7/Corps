import { buildRunbookTrace, type RunbookMemberRow, type RunbookTaskRow } from "./runbook";
import { WEEK_MS, weeklyDelegationId } from "./weekly-key";

/**
 * 工作区决策驾驶舱（D2）：把多次执行聚合成只读总览。
 *
 * 约束：
 *   · 纯函数，不访问数据库；调用方一次取齐执行行、任务行与成员名。
 *   · 只聚合任务事实（状态/截止/阻塞/指派），不读取文档正文、材料正文、通知正文或备注原文。
 *   · 只统计调用方已授权的执行集合；planning 占位由调用方在查询层排除。
 *   · 周桶按 UTC 周一（与 weeklyDelegationId 同一口径），固定返回最近 N 周，空周也保留。
 */

export const OVERVIEW_MAX_EXECUTIONS = 500;
export const OVERVIEW_WEEKS = 8;
export const OVERVIEW_ATTENTION_LIMIT = 20;
export const OVERVIEW_RECENT_LIMIT = 10;

/**
 * 8 周窗口起点（UTC 周一 00:00）。API 必须先按 createdAt 过滤再分桶，
 * 否则「先截 100 条再分周」会让窗口内更早的周被静默显示为 0。
 */
export function overviewWindowStart(now = new Date(), weeks = OVERVIEW_WEEKS): Date {
  const span = Math.max(1, weeks);
  const key = weeklyDelegationId(new Date(now.getTime() - (span - 1) * WEEK_MS));
  return new Date(`${key.slice("weekly-".length)}T00:00:00.000Z`);
}

export interface OverviewExecutionRow {
  id: string;
  delegationId: string;
  status: string;
  plan: unknown;
  results: unknown;
  humanNote: string | null;
  createdAt: Date;
  finishedAt: Date | null;
}

export interface OverviewAttentionItem {
  executionId: string;
  delegationId: string;
  executionStatus: string;
  taskId: string;
  title: string;
  status: string;
  priority: string;
  dueDate: string | null;
  overdue: boolean;
  blocked: boolean;
  blockedReason: string | null;
  assigneeId: string | null;
  assigneeName: string | null;
  reason: "blocked" | "overdue" | "unassigned";
}

export interface OverviewWeekBucket {
  /** ISO 周周一的 YYYY-MM-DD（UTC）。 */
  week: string;
  executions: number;
  tasks: number;
  completed: number;
  overdue: number;
  blocked: number;
  unassigned: number;
  completionRate: number;
}

export interface OverviewRecentExecution {
  id: string;
  delegationId: string;
  status: string;
  summary: string;
  hasHumanNote: boolean;
  createdAt: string;
  finishedAt: string | null;
}

export interface OverviewTotals {
  executions: number;
  done: number;
  failed: number;
  rolledBack: number;
  pending: number;
  weekly: number;
  /** 窗口内执行数超过查询上限，totals/trend 只覆盖最近的一部分。 */
  truncated: boolean;
}

export interface OverviewTaskTotals {
  tasks: number;
  completed: number;
  overdue: number;
  blocked: number;
  unassigned: number;
  completionRate: number;
}

export interface ExecutionOverview {
  totals: OverviewTotals;
  tasks: OverviewTaskTotals;
  weeks: OverviewWeekBucket[];
  attention: OverviewAttentionItem[];
  recent: OverviewRecentExecution[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function planSummary(value: unknown): string {
  if (!isRecord(value) || typeof value.summary !== "string") return "";
  return Array.from(value.summary).slice(0, 200).join("");
}

function attentionReason(item: {
  blocked: boolean;
  overdue: boolean;
  assigneeId: string | null;
}): OverviewAttentionItem["reason"] | null {
  if (item.blocked) return "blocked";
  if (item.overdue) return "overdue";
  if (!item.assigneeId) return "unassigned";
  return null;
}

const REASON_WEIGHT: Record<OverviewAttentionItem["reason"], number> = {
  blocked: 0,
  overdue: 1,
  unassigned: 2,
};

export function buildExecutionOverview(input: {
  executions: OverviewExecutionRow[];
  tasks: RunbookTaskRow[];
  members: RunbookMemberRow[];
  now?: Date;
  weeks?: number;
  attentionLimit?: number;
  recentLimit?: number;
  truncated?: boolean;
}): ExecutionOverview {
  const now = input.now ?? new Date();
  const weekCount = input.weeks ?? OVERVIEW_WEEKS;
  const attentionLimit = input.attentionLimit ?? OVERVIEW_ATTENTION_LIMIT;
  const recentLimit = input.recentLimit ?? OVERVIEW_RECENT_LIMIT;

  const weekBuckets = new Map<string, OverviewWeekBucket>();
  for (let offset = weekCount - 1; offset >= 0; offset -= 1) {
    const key = weeklyDelegationId(new Date(now.getTime() - offset * WEEK_MS));
    weekBuckets.set(key, {
      week: key.slice("weekly-".length),
      executions: 0,
      tasks: 0,
      completed: 0,
      overdue: 0,
      blocked: 0,
      unassigned: 0,
      completionRate: 0,
    });
  }

  const totals: OverviewTotals = {
    executions: input.executions.length,
    done: 0,
    failed: 0,
    rolledBack: 0,
    pending: 0,
    weekly: 0,
    truncated: input.truncated ?? false,
  };
  const taskTotals: OverviewTaskTotals = {
    tasks: 0,
    completed: 0,
    overdue: 0,
    blocked: 0,
    unassigned: 0,
    completionRate: 0,
  };
  const attention: OverviewAttentionItem[] = [];
  const seenTasks = new Set<string>();

  for (const execution of input.executions) {
    if (execution.status === "done") totals.done += 1;
    else if (execution.status === "dead_letter") totals.failed += 1;
    else if (execution.status === "rolled_back") totals.rolledBack += 1;
    else totals.pending += 1;
    if (execution.delegationId.startsWith("weekly-")) totals.weekly += 1;

    const trace = buildRunbookTrace({
      plan: execution.plan,
      results: execution.results,
      tasks: input.tasks,
      documents: [],
      notifications: [],
      members: input.members,
      now,
    });

    taskTotals.tasks += trace.kpi.tasks;
    taskTotals.completed += trace.kpi.completed;
    taskTotals.overdue += trace.kpi.overdue;
    taskTotals.blocked += trace.kpi.blocked;
    taskTotals.unassigned += trace.kpi.unassigned;

    const bucket = weekBuckets.get(weeklyDelegationId(execution.createdAt));
    if (bucket) {
      bucket.executions += 1;
      bucket.tasks += trace.kpi.tasks;
      bucket.completed += trace.kpi.completed;
      bucket.overdue += trace.kpi.overdue;
      bucket.blocked += trace.kpi.blocked;
      bucket.unassigned += trace.kpi.unassigned;
    }

    for (const action of trace.actions) {
      const task = action.task;
      if (!task || task.status === "done") continue;
      const reason = attentionReason(task);
      if (!reason || seenTasks.has(task.id)) continue;
      seenTasks.add(task.id);
      attention.push({
        executionId: execution.id,
        delegationId: execution.delegationId,
        executionStatus: execution.status,
        taskId: task.id,
        title: task.title,
        status: task.status,
        priority: task.priority,
        dueDate: task.dueDate,
        overdue: task.overdue,
        blocked: task.blocked,
        blockedReason: task.blockedReason,
        assigneeId: task.assigneeId,
        assigneeName: task.assigneeName,
        reason,
      });
    }
  }

  taskTotals.completionRate =
    taskTotals.tasks === 0 ? 0 : Math.round((taskTotals.completed / taskTotals.tasks) * 100);

  for (const bucket of weekBuckets.values()) {
    bucket.completionRate =
      bucket.tasks === 0 ? 0 : Math.round((bucket.completed / bucket.tasks) * 100);
  }

  attention.sort((left, right) => {
    const byReason = REASON_WEIGHT[left.reason] - REASON_WEIGHT[right.reason];
    if (byReason !== 0) return byReason;
    const leftDue = left.dueDate ?? "9999-12-31";
    const rightDue = right.dueDate ?? "9999-12-31";
    return leftDue.localeCompare(rightDue);
  });

  const recent = input.executions.slice(0, recentLimit).map((execution) => ({
    id: execution.id,
    delegationId: execution.delegationId,
    status: execution.status,
    summary: planSummary(execution.plan),
    hasHumanNote: Boolean(execution.humanNote),
    createdAt: execution.createdAt.toISOString(),
    finishedAt: execution.finishedAt ? execution.finishedAt.toISOString() : null,
  }));

  return {
    totals,
    tasks: taskTotals,
    weeks: [...weekBuckets.values()].sort((left, right) => left.week.localeCompare(right.week)),
    attention: attention.slice(0, attentionLimit),
    recent,
  };
}
