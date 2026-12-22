import type { Prisma } from "@prisma/client";
import type { AiAction } from "@/lib/ai/executor";
import type { OrchestrationPlan } from "@/lib/ai/orchestrator";

export const EXECUTION_MAX_ACTIONS = 5;
export const EXECUTION_MAX_INPUT_TOKENS = 8_000;
export const EXECUTION_MAX_OUTPUT_TOKENS = 2_000;

/** 模型返回的 usage 拆分（字段缺省表示 provider 没有回报该明细）。 */
export interface ExecutionTokenUsage {
  inputTokens: number;
  outputTokens: number;
  /** 用户可见的答案文本 token（不含 reasoning）。 */
  textTokens?: number;
  /** 模型内部推理 token。 */
  reasoningTokens?: number;
}

/** 从 AI SDK 的 usage（可选带 reasoning 明细）提取执行预算需要的统一结构。 */
export function toExecutionTokenUsage(
  usage:
    | {
        inputTokens?: number;
        outputTokens?: number;
        outputTokenDetails?: { textTokens?: number; reasoningTokens?: number };
      }
    | undefined,
): ExecutionTokenUsage {
  const details = usage?.outputTokenDetails;
  return {
    inputTokens: usage?.inputTokens ?? 0,
    outputTokens: usage?.outputTokens ?? 0,
    ...(typeof details?.textTokens === "number" ? { textTokens: details.textTokens } : {}),
    ...(typeof details?.reasoningTokens === "number"
      ? { reasoningTokens: details.reasoningTokens }
      : {}),
  };
}

/**
 * 用于 EXECUTION_MAX_OUTPUT_TOKENS 的可见答案 token。
 *
 * reasoning 是模型内部思考，不应让用户等完后被「输出超限」驳回——它仍然计入
 * usage 日志和配额（见 usage-tracker / usage-limit），但不占这个输出预算。
 * provider 不回报拆分时回退到 outputTokens，保持旧的保守口径。
 */
export function executionAnswerTokens(usage: ExecutionTokenUsage | undefined): number {
  if (!usage) return 0;
  if (typeof usage.textTokens === "number") return usage.textTokens;
  if (typeof usage.reasoningTokens === "number") {
    return Math.max(0, usage.outputTokens - usage.reasoningTokens);
  }
  return usage.outputTokens;
}

/** 合并多次模型调用（例如格式重试）的 usage，预算与计费都按总消耗。 */
export function sumExecutionTokenUsage(...usages: ExecutionTokenUsage[]): ExecutionTokenUsage {
  const inputTokens = usages.reduce((sum, usage) => sum + usage.inputTokens, 0);
  const outputTokens = usages.reduce((sum, usage) => sum + usage.outputTokens, 0);
  const hasBreakdown = usages.some(
    (usage) => usage.textTokens !== undefined || usage.reasoningTokens !== undefined,
  );
  if (!hasBreakdown) return { inputTokens, outputTokens };
  const textTokens = usages.reduce((sum, usage) => sum + executionAnswerTokens(usage), 0);
  const hasReasoning = usages.some((usage) => usage.reasoningTokens !== undefined);
  return {
    inputTokens,
    outputTokens,
    textTokens,
    ...(hasReasoning
      ? {
          reasoningTokens: usages.reduce((sum, usage) => sum + (usage.reasoningTokens ?? 0), 0),
        }
      : {}),
  };
}

const ALLOWED_TYPES = new Set(["createDocument", "createTask", "notify"]);

export class ExecutionPlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExecutionPlanError";
  }
}

/** 只接受楔子流程：决策文档 + 分配给真实成员的任务 + 内部通知。
 * 不允许模型扩展到会议、公告、状态修改、支付或其他写面。
 */
export function assertExecutionPlan(plan: OrchestrationPlan): AiAction[] {
  const actions = plan.actions;
  if (actions.length < 2 || actions.length > EXECUTION_MAX_ACTIONS) {
    throw new ExecutionPlanError("execution action count is outside the allowed range");
  }
  if (actions.some((action) => !ALLOWED_TYPES.has(action.type))) {
    throw new ExecutionPlanError("execution plan contains a disallowed action");
  }
  if (!actions.some((action) => action.type === "createDocument")) {
    throw new ExecutionPlanError("execution plan requires a decision document");
  }
  if (!actions.some((action) => action.type === "createTask" && Boolean(action.assigneeId))) {
    throw new ExecutionPlanError("execution plan requires an assigned task");
  }

  const withNotification = [...actions];
  if (!withNotification.some((action) => action.type === "notify")) {
    const assigned = withNotification.find(
      (action) => action.type === "createTask" && Boolean(action.assigneeId),
    );
    if (!assigned || assigned.type !== "createTask" || !assigned.assigneeId) {
      throw new ExecutionPlanError("execution plan requires a notification recipient");
    }
    withNotification.push({
      type: "notify",
      userId: assigned.assigneeId,
      message: `决策执行：${assigned.title}`,
    });
  }
  if (withNotification.length > EXECUTION_MAX_ACTIONS) {
    throw new ExecutionPlanError("execution action count exceeds the allowed maximum");
  }
  // 文档作者是服务端拥有的授权字段：执行器会默认使用发起人。
  // 模型即使被材料注入，也不能把私有决策文档署到其他成员名下。
  return withNotification.map((action) =>
    action.type === "createDocument" ? { ...action, authorId: undefined } : action,
  );
}

/** 将模型常用的邮箱/邮箱本地部分规范为当前工作区成员 UUID。
 * UUID 原样保留，最终仍由 assertExecutionMembers 做租户边界校验。
 */
export async function resolveExecutionRecipients(
  tx: Prisma.TransactionClient,
  wid: string,
  actions: AiAction[],
): Promise<AiAction[]> {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  async function resolve(identifier: string): Promise<string> {
    if (uuid.test(identifier)) return identifier;
    const member = await tx.member.findFirst({
      where: {
        workspaceId: wid,
        user: {
          email: identifier.includes("@")
            ? { equals: identifier, mode: "insensitive" }
            : { startsWith: `${identifier}@`, mode: "insensitive" },
        },
      },
      select: { userId: true },
    });
    if (!member) throw new ExecutionPlanError("execution recipient cannot be resolved");
    return member.userId;
  }

  const resolved: AiAction[] = [];
  for (const action of actions) {
    if (action.type === "createTask") {
      resolved.push({
        ...action,
        ...(action.assigneeId ? { assigneeId: await resolve(action.assigneeId) } : {}),
      });
    } else if (action.type === "notify") {
      resolved.push({ ...action, userId: await resolve(action.userId) });
    } else if (action.type === "createDocument") {
      resolved.push({
        ...action,
        ...(action.authorId ? { authorId: await resolve(action.authorId) } : {}),
      });
    } else {
      throw new ExecutionPlanError("execution plan contains a disallowed action");
    }
  }
  return resolved;
}

/** 成员校验必须在创建工作区记录前完成，不能只依赖外键允许给非成员派任务。 */
export async function assertExecutionMembers(
  tx: Prisma.TransactionClient,
  wid: string,
  actions: AiAction[],
): Promise<void> {
  const ids = new Set<string>();
  for (const action of actions) {
    if (action.type === "createTask" && action.assigneeId) ids.add(action.assigneeId);
    if (action.type === "notify") ids.add(action.userId);
  }
  const members = await tx.member.findMany({
    where: { workspaceId: wid, userId: { in: [...ids] } },
    select: { userId: true },
  });
  if (members.length !== ids.size) {
    throw new ExecutionPlanError("execution recipient is not a workspace member");
  }
}
