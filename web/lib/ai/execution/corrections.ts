import { randomUUID } from "crypto";

/**
 * D3 人工纠偏：把「改派 / 改期 / 关闭」写成可审计的执行级日志。
 *
 * 约束：
 *   · 人类点击即审批，AI 不自动执行；接口只接受真实成员发起的显式动作。
 *   · 日志只记录任务的最小业务事实（负责人/截止/状态），不复制标题以外的正文。
 *   · JSONB 是历史数据，读取必须降级而不是抛异常；最多保留最近 50 条。
 */

export const CORRECTION_REASON_MAX = 300;
export const CORRECTION_LOG_MAX = 50;

export type CorrectionAction = "reassign" | "reschedule" | "close";

export interface CorrectionSnapshot {
  assigneeId: string | null;
  assigneeName: string | null;
  dueDate: string | null;
  status: string;
}

export interface ExecutionCorrection {
  id: string;
  at: string;
  by: string;
  byName: string | null;
  taskId: string;
  taskTitle: string;
  action: CorrectionAction;
  reason: string;
  from: CorrectionSnapshot;
  to: CorrectionSnapshot;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: unknown, max: number): string | null {
  return typeof value === "string" ? Array.from(value).slice(0, max).join("") : null;
}

function readNullableDate(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) return null;
  return value;
}

function readSnapshot(value: unknown): CorrectionSnapshot | null {
  if (!isRecord(value)) return null;
  const status = readString(value.status, 20);
  if (!status) return null;
  const assigneeId = value.assigneeId === null ? null : readString(value.assigneeId, 64);
  const assigneeName = value.assigneeName === null ? null : readString(value.assigneeName, 100);
  const dueDate = readNullableDate(value.dueDate);
  return { assigneeId, assigneeName, dueDate, status };
}

export function isCorrectionAction(value: unknown): value is CorrectionAction {
  return value === "reassign" || value === "reschedule" || value === "close";
}

/**
 * 原因清洗但不截断：去掉控制符/零宽字符，折叠空白。调用方用长度判断是否超限，
 * 保证“拒绝超长”与“写入前截断”使用同一套规范化语义。
 */
export function compactCorrectionReason(value: string): string {
  return value
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 原因清洗：去掉控制符/零宽字符，压成单行，按码点截断到 300。
 * 审计文本不做 Markdown 解释；保留普通标点，便于读回。
 */
export function normalizeCorrectionReason(value: string): string {
  return Array.from(compactCorrectionReason(value)).slice(0, CORRECTION_REASON_MAX).join("").trim();
}

export function correctionSnapshot(
  task: {
    assigneeId: string | null;
    dueDate: Date | null;
    status: string;
  },
  assigneeName: string | null = null,
): CorrectionSnapshot {
  return {
    assigneeId: task.assigneeId,
    assigneeName,
    dueDate: task.dueDate ? task.dueDate.toISOString() : null,
    status: task.status,
  };
}

/** 把动作翻译成任务更新字段与「变化后」快照；调用方负责权限与归属校验。 */
export function correctionEffects(
  action: CorrectionAction,
  input: { assigneeId?: string | null; assigneeName?: string | null; dueDate?: string | null },
  task: {
    assigneeId: string | null;
    assigneeName?: string | null;
    dueDate: Date | null;
    status: string;
  },
): {
  data: { assigneeId?: string; dueDate?: Date | null; status?: string };
  to: CorrectionSnapshot;
} {
  const from = correctionSnapshot(task, task.assigneeName ?? null);
  if (action === "reassign") {
    if (!input.assigneeId) throw new Error("reassign requires assigneeId");
    return {
      data: { assigneeId: input.assigneeId },
      to: {
        ...from,
        assigneeId: input.assigneeId,
        assigneeName: input.assigneeName ?? null,
      },
    };
  }
  if (action === "reschedule") {
    const dueDate = input.dueDate ? new Date(input.dueDate) : null;
    if (dueDate && Number.isNaN(dueDate.getTime())) throw new Error("invalid dueDate");
    return {
      data: { dueDate },
      to: { ...from, dueDate: dueDate ? dueDate.toISOString() : null },
    };
  }
  return {
    data: { status: "done" },
    to: { ...from, status: "done" },
  };
}

export function buildCorrectionEntry(input: {
  userId: string;
  userName: string | null;
  taskId: string;
  taskTitle: string;
  action: CorrectionAction;
  reason: string;
  from: CorrectionSnapshot;
  to: CorrectionSnapshot;
}): ExecutionCorrection {
  return {
    id: randomUUID(),
    at: new Date().toISOString(),
    by: input.userId,
    byName: input.userName,
    taskId: input.taskId,
    taskTitle: Array.from(input.taskTitle).slice(0, 255).join(""),
    action: input.action,
    reason: Array.from(input.reason).slice(0, CORRECTION_REASON_MAX).join(""),
    from: input.from,
    to: input.to,
  };
}

/**
 * 追加审计并裁剪到 50 条。超出上限时优先驱逐**当前操作人自己的最旧条目**，
 * 避免低权限发起人用重复动作把 owner/admin 的纠偏记录挤出历史；只有当前操作人
 * 没有可驱逐条目时才丢最旧的一条。
 */
export function appendCorrectionLog(
  existing: ExecutionCorrection[],
  entry: ExecutionCorrection,
): ExecutionCorrection[] {
  const combined = [...existing, entry];
  if (combined.length <= CORRECTION_LOG_MAX) return combined;
  const excess = combined.length - CORRECTION_LOG_MAX;
  const older = combined.slice(0, -1);
  const own = older.filter((item) => item.by === entry.by);
  const drop = new Set(own.slice(0, excess).map((item) => item.id));
  const next = combined.filter((item) => !drop.has(item.id));
  return next.length > CORRECTION_LOG_MAX ? next.slice(-CORRECTION_LOG_MAX) : next;
}

/**
 * 读取历史 JSONB 日志。畸形项直接跳过，不让一条坏数据把整个台账详情打成 500；
 * 只返回最近 50 条，且只暴露白名单字段。
 */
export function readCorrections(value: unknown): ExecutionCorrection[] {
  if (!Array.isArray(value)) return [];
  const rows: ExecutionCorrection[] = [];
  for (const raw of value) {
    if (!isRecord(raw)) continue;
    const id = readString(raw.id, 64);
    const at = readNullableDate(raw.at);
    const by = readString(raw.by, 64);
    const taskId = readString(raw.taskId, 64);
    const taskTitle = readString(raw.taskTitle, 255);
    const action = raw.action;
    const reason = readString(raw.reason, CORRECTION_REASON_MAX);
    const from = readSnapshot(raw.from);
    const to = readSnapshot(raw.to);
    if (
      !id ||
      !at ||
      !by ||
      !taskId ||
      taskTitle === null ||
      !isCorrectionAction(action) ||
      reason === null ||
      !from ||
      !to
    ) {
      continue;
    }
    const byName = raw.byName === null ? null : readString(raw.byName, 100);
    rows.push({ id, at, by, byName, taskId, taskTitle, action, reason, from, to });
  }
  return rows.slice(-CORRECTION_LOG_MAX);
}
