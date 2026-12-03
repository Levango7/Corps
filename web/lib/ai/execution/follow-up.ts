import type { Prisma } from "@prisma/client";
import { runWithWorkspace } from "@/lib/auth";
import { previousWeeklyDelegationId } from "./weekly-key";

export const FOLLOW_UP_HEADING = "## 上次决策回访（系统生成）";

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

/** 去掉模型伪造的同名回访段，保证系统生成段不可被模型覆盖。 */
export function stripFollowUpSection(markdown: string): string {
  // 伪段结束于下一个同级/更高级标题（H1/H2）；H3 及以下视为伪段内容一并删除。
  const pattern =
    /(?:^|\n)[ \t]{0,3}##\s*上次决策回访（系统生成）[\s\S]*?(?=\n[ \t]{0,3}#{1,2}\s|$)/g;
  const stripped = markdown.replace(pattern, "");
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
  const delegationId = previousWeeklyDelegationId(now);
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
      return buildBlock(`- 回访窗口：${delegationId}（上一 ISO 周）\n- 上周无决策记录。`);
    }

    const privileged = role === "owner" || role === "admin";
    if (previous.actorId !== userId && !privileged) {
      // 不在普通成员面前确认他人执行存在；与“无记录”共用中性说明。
      return buildBlock(`- 回访窗口：${delegationId}（上一 ISO 周）\n- 上周无可用决策记录。`);
    }

    switch (previous.status) {
      case "dead_letter":
        return buildBlock(`- 回访窗口：${delegationId}\n- 上周决策执行失败，未形成可回访任务。`);
      case "rolled_back":
        return buildBlock(`- 回访窗口：${delegationId}\n- 上周决策已撤销，其任务不按未完成处理。`);
      case "pending":
      case "processing":
      case "planning":
        return buildBlock(`- 回访窗口：${delegationId}\n- 上周决策尚未完成执行。`);
      case "done":
        break;
      default:
        return buildBlock(`- 回访窗口：${delegationId}\n- 上周决策状态不可用。`);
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
      return buildBlock(`- 回访窗口：${delegationId}\n- 上周决策已执行，但没有可解析的后续任务。`);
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
        ...lines,
        "- 说明：以上是上次决策规划时创建的任务在本周生成时的状态快照，不是实时状态；整改动作仍需本周决策重新安排。",
      ].join("\n"),
    );
    return (
      Array.from(block).slice(0, MAX_BLOCK_CHARS).join("") +
      (Array.from(block).length > MAX_BLOCK_CHARS ? "\n\n[回访事实已截断]" : "")
    );
  } catch (error) {
    console.error("[decision-loop] follow-up load failed:", error);
    return buildBlock(`- 回访窗口：${delegationId}\n- 上次决策回访事实暂时不可用。`);
  }
}
