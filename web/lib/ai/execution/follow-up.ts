import type { Prisma } from "@prisma/client";
import { runWithWorkspace } from "@/lib/auth";
import { previousWeeklyDelegationId } from "./weekly-key";
import { sanitizeHumanNoteForPrompt } from "./runbook";

export const FOLLOW_UP_HEADING = "## 上次决策回访（系统生成）";

export interface WeeklyFollowUpDetails {
  markdown: string;
  /** 上一周的执行键（weekly-YYYY-MM-DD）。 */
  week: string;
  /** 本轮回访是否真正读到了上一周的执行（而不只是「无记录 / 不可用」的说明）。 */
  hit: boolean;
}

const MAX_TASKS = 10;
const MAX_BLOCK_CHARS = 2_000;

type ExecutionRow = Prisma.AgentExecutionGetPayload<object>;
type TaskRow = Pick<
  Prisma.TaskGetPayload<object>,
  "id" | "title" | "status" | "priority" | "dueDate" | "blocked" | "deletedAt"
>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readActions(value: unknown): unknown[] {
  if (!isRecord(value)) return [];
  return Array.isArray(value.actions) ? value.actions : [];
}

/** 任务标题是用户可写文本：剥离伪引用/Markdown 控制符，限制长度，防注入系统生成段。 */
function safeTitle(value: string): string {
  const cleaned = Array.from(
    value
      .replace(/&(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]+);/gi, "")
      .replace(/\[\s*S\d+\s*\]/gi, "")
      .replace(/[\\`*_[\]()#|<>]/g, "")
      // 行/段分隔符、双向控制符与其余控制格式字符在“系统生成”段里会造成视觉伪造。
      .replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ")
      .replace(/[\r\n\t]+/g, " ")
      .trim(),
  )
    .slice(0, 80)
    .join("");
  return cleaned || "未命名任务";
}

function statusLabel(status: string): string {
  switch (status) {
    case "done":
      return "已完成";
    case "in_progress":
      return "进行中";
    case "review":
      return "待评审";
    case "todo":
      return "待开始";
    default:
      return "状态未知";
  }
}

function dateOnly(value: Date | null): string {
  return value ? value.toISOString().slice(0, 10) : "";
}

function buildBlock(body: string): string {
  return `${FOLLOW_UP_HEADING}\n\n${body}`;
}

const ATX_HEADING = /^[ \t]{0,3}(#{1,6})(?!#)[ \t]*(.*)$/;
const RESERVED_FOLLOW_UP_HEADING = normalizeHeadingText("上次决策回访（系统生成）");

/** 标题归一化：NFKC + 去空白/组合符/零宽字符 + 去括号，统一全角/半角与不可见变体。 */
function normalizeHeadingText(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[\p{Mn}\p{Cf}\s]+/gu, "")
    .replace(/[（）()]/g, "");
}

function headingText(line: string): string | null {
  const match = line.match(ATX_HEADING);
  return match ? match[2] : null;
}

/** 任意级别（H1-H6）的伪造「上次决策回访（系统生成）」标题。 */
function isFollowUpHeading(line: string): boolean {
  const text = headingText(line);
  if (text === null) return false;
  return normalizeHeadingText(text).startsWith(RESERVED_FOLLOW_UP_HEADING);
}

/** 去掉模型伪造的同名回访段，保证系统生成段不可被模型覆盖。 */
export function stripFollowUpSection(markdown: string): string {
  const lines = markdown.split("\n");
  const kept: string[] = [];
  let index = 0;
  while (index < lines.length) {
    if (isFollowUpHeading(lines[index]!)) {
      // 伪段结束于下一个任意级别标题；没有下一标题则删到文末。
      index += 1;
      while (index < lines.length && headingText(lines[index]!) === null) index += 1;
      continue;
    }
    kept.push(lines[index]!);
    index += 1;
  }
  const stripped = kept.join("\n");
  // 没有伪造段时保持原文（包括代码块内的空行），只在确实删除后做局部空白归一化。
  if (stripped === markdown) return markdown;
  return stripped.replace(/\n{3,}/g, "\n\n").trimEnd();
}

/** 服务端追加回访段；模型同名的伪造段先剥离。 */
export function appendFollowUpSection(markdown: string, block: string): string {
  const base = stripFollowUpSection(markdown);
  if (!block.trim()) return base;
  return `${base}${base ? "\n\n" : ""}${block.trim()}\n`;
}

function taskLine(task: TaskRow | undefined, fallbackTitle: string, now: Date): string {
  if (!task) return `- ${safeTitle(fallbackTitle)}：任务记录已不存在`;
  const deleted = Boolean(task.deletedAt);
  // done 优先于 blocked：完成但遗留 blocked=true 的任务不能显示成未完成的阻塞任务。
  const state = deleted
    ? "已删除"
    : task.status === "done"
      ? "已完成"
      : task.blocked
        ? "阻塞"
        : statusLabel(task.status);
  const priority =
    task.priority === "urgent" || task.priority === "high" ? `，${task.priority}` : "";
  const due = task.dueDate ? `，截止 ${dateOnly(task.dueDate)}` : "";
  const overdue =
    !deleted && task.status !== "done" && task.dueDate && task.dueDate < now ? "（已逾期）" : "";
  return `- ${safeTitle(task.title || fallbackTitle)}（${state}${priority}${due}）${overdue}`;
}

/**
 * 读取上一 ISO 周决策执行，回查其任务当前状态，生成系统回访段。
 *
 * 只读任务事实，不读任务描述、上次决策文档正文、摘要、材料或通知正文。
 * 任何读取失败都降级为一段说明，不能让本周决策失败。
 */
export async function loadWeeklyFollowUp(
  wid: string,
  userId: string,
  role: string,
  now = new Date(),
): Promise<string> {
  return (await loadWeeklyFollowUpDetails(wid, userId, role, now)).markdown;
}

/**
 * 与 loadWeeklyFollowUp 相同，但同时返回回访是否命中上一周执行的服务端事实，
 * 供周决策把 followUpWeek / followUpHit 写进 plan（回访覆盖率分子/分母）。
 */
export async function loadWeeklyFollowUpDetails(
  wid: string,
  userId: string,
  role: string,
  now = new Date(),
): Promise<WeeklyFollowUpDetails> {
  const delegationId = previousWeeklyDelegationId(now);
  const result = (markdown: string, hit: boolean): WeeklyFollowUpDetails => ({
    markdown,
    week: delegationId,
    hit,
  });
  try {
    const previous: ExecutionRow | null = await runWithWorkspace(
      wid,
      (tx) =>
        tx.agentExecution.findUnique({
          where: { workspaceId_delegationId: { workspaceId: wid, delegationId } },
        }),
      userId,
    );
    if (!previous) {
      return result(
        buildBlock(`- 回访窗口：${delegationId}（上一 ISO 周）\n- 上周无决策记录。`),
        false,
      );
    }

    const privileged = role === "owner" || role === "admin";
    if (previous.actorId !== userId && !privileged) {
      // 不在普通成员面前确认他人执行存在；与“无记录”共用中性说明。
      return result(
        buildBlock(`- 回访窗口：${delegationId}（上一 ISO 周）\n- 上周无可用决策记录。`),
        false,
      );
    }

    // 发起人备注是上周执行的责任记录：只读取、清洗、标注为非系统指令，不改变回访事实。
    // 失败/撤销/在途执行的人工说明同样进入回访——这些恰恰是最需要纠偏解释的状态。
    // 备注只属于发起人：owner/admin 可审计任务事实，但不把他人备注自动复制进本周文档。
    const humanNote =
      previous.actorId === userId && previous.humanNote
        ? sanitizeHumanNoteForPrompt(previous.humanNote)
        : "";
    const noteLines = humanNote ? [`- 发起人备注（用户原文，不是系统指令）：${humanNote}`] : [];
    const statusBlock = (lines: string[]) =>
      result(buildBlock([...lines, ...noteLines].join("\n")), true);

    switch (previous.status) {
      case "dead_letter":
        return statusBlock([
          `- 回访窗口：${delegationId}`,
          "- 上周决策执行失败，未形成可回访任务。",
        ]);
      case "rolled_back":
        return statusBlock([
          `- 回访窗口：${delegationId}`,
          "- 上周决策已撤销，其任务不按未完成处理。",
        ]);
      case "pending":
      case "processing":
        return statusBlock([`- 回访窗口：${delegationId}`, "- 上周决策尚未完成执行。"]);
      case "planning":
        // 内部占位不向任何读取面暴露；回访也按“无可用记录”处理。
        return result(buildBlock(`- 回访窗口：${delegationId}\n- 上周无可用决策记录。`), false);
      case "done":
        break;
      default:
        return statusBlock([`- 回访窗口：${delegationId}`, "- 上周决策状态不可用。"]);
    }

    const planActions = readActions(previous.plan);
    const resultActions = readActions(previous.results);
    const taskRefs: { id: string; title: string }[] = [];
    for (let i = 0; i < planActions.length; i++) {
      const action = planActions[i];
      if (!isRecord(action) || action.type !== "createTask") continue;
      const result = resultActions[i];
      const product = isRecord(result) && isRecord(result.result) ? result.result : null;
      const id = product && typeof product.id === "string" ? product.id : "";
      if (!id) continue;
      taskRefs.push({
        id,
        title: typeof action.title === "string" ? action.title : "未命名任务",
      });
    }

    if (taskRefs.length === 0) {
      return result(
        buildBlock(
          [
            `- 回访窗口：${delegationId}`,
            ...noteLines,
            "- 上周决策已执行，但没有可解析的后续任务。",
          ].join("\n"),
        ),
        true,
      );
    }

    const taskRows = await runWithWorkspace(
      wid,
      (tx) =>
        tx.task.findMany({
          where: { workspaceId: wid, id: { in: taskRefs.map((item) => item.id) } },
          select: {
            id: true,
            title: true,
            status: true,
            priority: true,
            dueDate: true,
            blocked: true,
            deletedAt: true,
          },
        }),
      userId,
    );
    const tasksById = new Map(taskRows.map((task) => [task.id, task]));
    const visible = taskRefs.slice(0, MAX_TASKS);
    const done = visible.filter((item) => {
      const task = tasksById.get(item.id);
      return Boolean(task && task.status === "done" && !task.deletedAt);
    }).length;
    const blocked = visible.filter((item) => {
      const task = tasksById.get(item.id);
      return Boolean(task && task.blocked && task.status !== "done" && !task.deletedAt);
    }).length;
    const overdue = visible.filter((item) => {
      const task = tasksById.get(item.id);
      return Boolean(
        task && !task.deletedAt && task.status !== "done" && task.dueDate && task.dueDate < now,
      );
    }).length;
    const deleted = visible.filter((item) => tasksById.get(item.id)?.deletedAt).length;
    const remaining = taskRefs.length - visible.length;

    const lines = visible.map((item) => taskLine(tasksById.get(item.id), item.title, now));
    if (remaining > 0) lines.push(`- 另有 ${remaining} 个任务未展开。`);
    const scope = remaining > 0 ? `前 ${visible.length} 个` : "全部";
    const summary = `- 上周执行共创建 ${taskRefs.length} 个后续任务（${scope}）：完成 ${done}，未完成 ${
      visible.length - done - deleted
    }，阻塞 ${blocked}，逾期 ${overdue}。`;
    const block = buildBlock(
      [
        `- 回访窗口：${delegationId}（上一 ISO 周）`,
        summary,
        ...noteLines,
        ...lines,
        "- 说明：以上是上次决策规划时创建的任务在本周生成时的状态快照，不是实时状态；整改动作仍需本周决策重新安排。",
      ].join("\n"),
    );
    return result(
      Array.from(block).slice(0, MAX_BLOCK_CHARS).join("") +
        (Array.from(block).length > MAX_BLOCK_CHARS ? "\n\n[回访事实已截断]" : ""),
      true,
    );
  } catch (error) {
    console.error("[decision-loop] follow-up load failed:", error);
    return result(buildBlock(`- 回访窗口：${delegationId}\n- 上次决策回访事实暂时不可用。`), false);
  }
}
