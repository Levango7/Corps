import type { AiAction, AiActionResult } from "@/lib/ai/executor";

/**
 * 决策台账（D1）：把一次执行的计划、产物与当前业务状态拼成只读追踪视图。
 *
 * 设计约束：
 *   · 纯函数，不访问数据库；调用方负责在工作区事务内取齐行，便于单测覆盖畸形 JSON。
 *   · 只读取产物本身的事实（任务状态/截止/指派、文档标题/更新时间、通知已读），
 *     不读取文档正文、材料正文或任务描述，避免台账页扩大敏感内容暴露面。
 *   · 产物缺失不等于执行失败：撤销会删除产物，历史 results 仍保留 ID。
 *     UI 必须结合执行状态解释「缺失」。
 */

export const HUMAN_NOTE_MAX = 500;

export interface RunbookTaskRow {
  id: string;
  title: string;
  status: string;
  priority: string;
  assigneeId: string | null;
  dueDate: Date | null;
  blocked: boolean;
  blockedReason: string | null;
  deletedAt: Date | null;
  updatedAt: Date;
}

export interface RunbookDocumentRow {
  id: string;
  title: string;
  updatedAt: Date;
  deletedAt: Date | null;
}

export interface RunbookNotificationRow {
  id: string;
  userId: string;
  entityTitle: string;
  read: boolean;
  createdAt: Date;
}

export interface RunbookMemberRow {
  userId: string;
  name: string | null;
}

export type RunbookArtifactState = "live" | "missing" | "unavailable" | "not_created" | "failed";

export interface RunbookActionTrace {
  index: number;
  type: string;
  /** 计划中的动作标题；通知动作使用消息前 120 字。 */
  title: string;
  /** 计划中的指派对象（createTask 才有）。 */
  plannedAssigneeId: string | null;
  state: RunbookArtifactState;
  error?: string;
  task?: {
    id: string;
    title: string;
    status: string;
    priority: string;
    assigneeId: string | null;
    assigneeName: string | null;
    dueDate: string | null;
    overdue: boolean;
    blocked: boolean;
    blockedReason: string | null;
    updatedAt: string;
  };
  document?: {
    id: string;
    title: string;
    updatedAt: string;
  };
  notification?: {
    id: string;
    recipientId: string;
    recipientName: string | null;
    message: string;
    read: boolean;
    createdAt: string;
  };
}

export interface RunbookKpi {
  tasks: number;
  completed: number;
  overdue: number;
  blocked: number;
  unassigned: number;
  /** 0–100 的整数百分比；没有任务时为 0。 */
  completionRate: number;
}

export interface RunbookTrace {
  actions: RunbookActionTrace[];
  kpi: RunbookKpi;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readArray(value: unknown, key: string): unknown[] {
  if (!isRecord(value)) return [];
  const candidate = value[key];
  return Array.isArray(candidate) ? candidate : [];
}

function readString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function readId(value: unknown): string | null {
  if (!isRecord(value)) return null;
  const id = value.id;
  return typeof id === "string" && id ? id : null;
}

function displayName(member: RunbookMemberRow | undefined): string | null {
  if (!member) return null;
  return member.name?.trim() || null;
}

/** 从 results.actions[index] 解析产物状态；畸形数据降级为未执行，不抛异常。 */
function readResult(value: unknown): AiActionResult | null {
  if (!isRecord(value)) return null;
  const success = value.success;
  const error = typeof value.error === "string" ? value.error : undefined;
  if (success === true) return { success: true, result: value.result };
  if (success === false) return { success: false, error };
  return null;
}

/**
 * 组装执行追踪。结果索引与计划索引一一对齐；多出的结果忽略，缺失的结果视为未执行。
 */
export function buildRunbookTrace(input: {
  plan: unknown;
  results: unknown;
  tasks: RunbookTaskRow[];
  documents: RunbookDocumentRow[];
  notifications: RunbookNotificationRow[];
  members: RunbookMemberRow[];
  now?: Date;
}): RunbookTrace {
  const now = input.now ?? new Date();
  const planActions = readArray(input.plan, "actions");
  const resultActions = readArray(input.results, "actions");
  const tasksById = new Map(input.tasks.map((row) => [row.id, row]));
  const documentsById = new Map(input.documents.map((row) => [row.id, row]));
  const notificationsById = new Map(input.notifications.map((row) => [row.id, row]));
  const membersById = new Map(input.members.map((row) => [row.userId, row]));

  const traces: RunbookActionTrace[] = planActions.map((rawAction, index) => {
    const action = isRecord(rawAction) ? rawAction : {};
    const type = readString(action.type, "unknown");
    const result = readResult(resultActions[index]);

    if (type === "notify") {
      const message = readString(action.message, "成员通知");
      const trace: RunbookActionTrace = {
        index,
        type,
        title: message.slice(0, 120),
        plannedAssigneeId: null,
        state: result === null ? "not_created" : result.success ? "live" : "failed",
      };
      if (result && !result.success) {
        trace.error = result.error ?? "通知失败";
        return trace;
      }
      const id = readId(result?.result);
      const row = id ? notificationsById.get(id) : undefined;
      if (!row) {
        // 通知的 SELECT 策略按接收者收紧：执行发起人不一定看得到发给其他成员的通知。
        // success + 产物 ID 已证明通知被创建过，不能把「不可见」误报成「已删除」。
        trace.state = result === null ? "not_created" : "unavailable";
        return trace;
      }
      trace.state = "live";
      trace.notification = {
        id: row.id,
        recipientId: row.userId,
        recipientName: displayName(membersById.get(row.userId)),
        message: row.entityTitle,
        read: row.read,
        createdAt: row.createdAt.toISOString(),
      };
      return trace;
    }

    if (type === "createDocument") {
      const trace: RunbookActionTrace = {
        index,
        type,
        title: readString(action.title, "决策文档"),
        plannedAssigneeId: null,
        state: result === null ? "not_created" : result.success ? "live" : "failed",
      };
      if (result && !result.success) {
        trace.error = result.error ?? "文档创建失败";
        return trace;
      }
      const id = readId(result?.result);
      const row = id ? documentsById.get(id) : undefined;
      if (!row) {
        trace.state = result === null ? "not_created" : "missing";
        return trace;
      }
      // 文档软删除后详情接口会 404；台账不能继续给「有效 + 打开文档」。
      if (row.deletedAt) {
        trace.state = "missing";
        return trace;
      }
      trace.state = "live";
      trace.document = {
        id: row.id,
        title: row.title,
        updatedAt: row.updatedAt.toISOString(),
      };
      return trace;
    }

    if (type === "createTask") {
      const plannedAssigneeId =
        typeof action.assigneeId === "string" && action.assigneeId ? action.assigneeId : null;
      const trace: RunbookActionTrace = {
        index,
        type,
        title: readString(action.title, "后续任务"),
        plannedAssigneeId,
        state: result === null ? "not_created" : result.success ? "live" : "failed",
      };
      if (result && !result.success) {
        trace.error = result.error ?? "任务创建失败";
        return trace;
      }
      const id = readId(result?.result);
      const row = id ? tasksById.get(id) : undefined;
      if (!row) {
        trace.state = result === null ? "not_created" : "missing";
        return trace;
      }
      if (row.deletedAt) {
        trace.state = "missing";
        return trace;
      }
      trace.state = "live";
      trace.task = {
        id: row.id,
        title: row.title,
        status: row.status,
        priority: row.priority,
        assigneeId: row.assigneeId,
        assigneeName: displayName(row.assigneeId ? membersById.get(row.assigneeId) : undefined),
        dueDate: row.dueDate ? row.dueDate.toISOString() : null,
        overdue: row.status !== "done" && Boolean(row.dueDate && row.dueDate < now),
        blocked: row.blocked,
        blockedReason: row.blockedReason,
        updatedAt: row.updatedAt.toISOString(),
      };
      return trace;
    }

    // 计划校验只允许三种动作；出现其他类型说明历史数据或校验被绕过。
    return {
      index,
      type,
      title: readString(action.title, type),
      plannedAssigneeId: null,
      state: result && !result.success ? "failed" : "missing",
      ...(result && !result.success ? { error: result.error ?? "未知动作失败" } : {}),
    };
  });

  return { actions: traces, kpi: calculateTaskKpi(traces) };
}

/** KPI 只统计仍存在的任务产物；已删除（撤销/人工删除）不计入分母。 */
export function calculateTaskKpi(actions: RunbookActionTrace[]): RunbookKpi {
  const tasks = actions
    .map((action) => action.task)
    .filter((task): task is NonNullable<RunbookActionTrace["task"]> => Boolean(task));
  const total = tasks.length;
  const completed = tasks.filter((task) => task.status === "done").length;
  const overdue = tasks.filter((task) => task.overdue).length;
  const blocked = tasks.filter((task) => task.blocked && task.status !== "done").length;
  const unassigned = tasks.filter((task) => task.status !== "done" && !task.assigneeId).length;
  return {
    tasks: total,
    completed,
    overdue,
    blocked,
    unassigned,
    completionRate: total === 0 ? 0 : Math.round((completed / total) * 100),
  };
}

/** PATCH 入参清洗：去首尾空白、拒绝控制字符、按码点截断到 500。 */
export function normalizeHumanNote(value: string): string {
  const normalized = value
    .replace(/\r\n?/g, "\n")
    // 保留换行（备注可分段），其余控制符压成空格。
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, (match) => (match.includes("\n") ? "\n" : " "))
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n");
  return Array.from(normalized.trim()).slice(0, HUMAN_NOTE_MAX).join("").trim();
}

/**
 * 回访注入前清洗人工备注：压成单行、剥离标题/代码块/伪引用与不可信区块标记，
 * 截断到 200 字。备注是用户责任声明，不是系统指令，不能让它伪造回访段。
 */
export function sanitizeHumanNoteForPrompt(note: string): string {
  return Array.from(
    note
      // 先归一化控制符/零宽字符，避免插入在区块标记内部绕过后续精确匹配。
      .replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ")
      // 剥离命名/数字 HTML 实体，防止 &lsqb;S1&rsqb; 之类伪装引用。
      .replace(/&(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]+);/gi, "")
      .replace(/----- (BEGIN|END) PAYLOAD -----/gi, "[区块标记已转义]")
      .replace(/=== (BEGIN|END) UNTRUSTED DATA[^=]*===/gi, "[区块标记已转义]")
      .replace(/[`#|<>[\]{}*_\\]/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
  )
    .slice(0, 200)
    .join("")
    .trim();
}

/** 从 plan JSON 中提取动作（供 API 取产物 ID 用）；畸形项保留 null 占位，绝不压缩索引。 */
export function readPlannedActions(plan: unknown): Array<Record<string, unknown> | null> {
  return readArray(plan, "actions").map((value) => (isRecord(value) ? value : null));
}

/** 从 results JSON 中提取每个动作的产物 ID（索引对齐）。 */
export function readResultArtifactIds(results: unknown): Array<string | null> {
  return readArray(results, "actions").map((raw) => {
    const result = readResult(raw);
    return result?.success ? readId(result.result) : null;
  });
}

/** 判断动作类型是否属于台账展示范围；历史数据可能含已下线类型。 */
export function isRunbookActionType(type: string): type is AiAction["type"] {
  return type === "createTask" || type === "createDocument" || type === "notify";
}
