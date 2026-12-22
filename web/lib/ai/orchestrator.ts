// AI 跨能力联动编排引擎——聚合全量上下文 → LLM 建议联动方案 → 用户确认后执行。
//
// 设计要点：
// - suggestOrchestrationWithUsage：在 runWithWorkspace 事务内聚合全量上下文（所有 scope），
//   传给 reasonerModel 生成联动方案 JSON，经 cleanJsonResponse + normalizePlan 校验规范化，透出 usage 供计量
// - executeOrchestration：委托 executeAiActions 在 RLS 事务内原子执行（任一失败全部回滚）
// - normalizePlan：校验 summary/reasoning 长度 + actions 数量（≤5）+ 每个 action 的 type 和必填字段
// - 安全约束：suggestOrchestration 仅"建议"不执行；执行须经用户确认后调用 executeOrchestration

import { generateText } from "ai";
import { withCoT } from "@/lib/ai/deepseek";
import { callLLM } from "@/lib/ai/llm-call";
import { buildAiContext, type AiContextScope } from "@/lib/ai/context";
import {
  executeAiActionsStrict,
  type AiAction,
  type AiActionResult,
  type AiDecisionBinding,
} from "@/lib/ai/executor";
import { runWithWorkspace } from "@/lib/auth";
import {
  buildDecisionExecutionSystemPrompt,
  buildDecisionExecutionUserPrompt,
  buildOrchestrationSystemPrompt,
  buildOrchestrationUserPrompt,
} from "@/lib/ai/prompts/orchestration";
import {
  sumExecutionTokenUsage,
  toExecutionTokenUsage,
  type ExecutionTokenUsage,
} from "@/lib/ai/execution/plan";

/**
 * 联动编排方案——LLM 生成的建议结果。
 *
 * @property summary 方案摘要（≤100 字符）
 * @property reasoning 推理过程（≤500 字符）
 * @property actions 建议的操作序列（≤5 个），空数组表示无需联动
 */
export interface OrchestrationPlan {
  summary: string;
  reasoning: string;
  actions: AiAction[];
}

/**
 * 方案生成失败类别。
 *
 * 此前两类失败都只返回 `plan: null`，API 层一律映射为「AI 输出无法解析」（502）。
 * 实测把「DeepSeek 余额不足」也显示成解析失败——用户以为重试就好，实际是
 * 服务端配置/账户问题；且失败后占位被删除，事后没有可审计的执行记录。
 * 现在显式区分：
 * - provider：模型服务调用本身失败（额度不足/限流/网络/鉴权），不是输出格式问题；
 * - format：模型返回了内容但无法解析或不符合方案结构，可重试。
 */
export type OrchestrationFailure =
  { kind: "provider"; message: string } | { kind: "format"; message: string };

/** 一次模型调用的计量；reasoning 与可见答案分开，输出预算只看可见答案。 */
export type OrchestrationUsage = ExecutionTokenUsage;

/** 联动方案生成结果（带计量）：plan + LLM usage（供 withUsageTracking 记账）。 */
export interface OrchestrationWithUsage {
  plan: OrchestrationPlan | null;
  usage?: OrchestrationUsage;
  /** plan 为 null 时的失败类别与原因（供 API 层映射错误语义、落审计记录）。 */
  failure?: OrchestrationFailure;
}

export interface SuggestOrchestrationOptions {
  /** execution 模式使用专用系统提示词，限制为决策文档/任务/通知。 */
  mode?: "advisory" | "execution";
  /** 已由服务端读取并截断的材料提示，不来自客户端。 */
  sourcesMarkdown?: string;
  /** 上一周决策的回访事实；只读数据，与材料来源严格分开，不触发 [S#] 强制引用。 */
  followUpMarkdown?: string;
}

/**
 * 全量上下文 scope——聚合工作区所有维度的数据供 LLM 分析。
 *
 * 共 20 种 scope（AiContextScope 类型定义的全部值）：
 * 13 个基础 scope + 7 个细粒度 v2 扩展 scope。
 */
export const ORCHESTRATION_SCOPES: AiContextScope[] = [
  // ─── 基础 scope ───
  "tasks:completed:today",
  "tasks:blocked",
  "tasks:overdue",
  "documents:edited:today",
  "meetings:today",
  "approvals:handled:today",
  "approvals:pending",
  "okr:progress",
  "time:today",
  "time:week",
  "wiki:edited:today",
  "decisions:recent",
  "im:recent",
  // ─── 细粒度 scope（v2 扩展）───
  "tasks:created:today",
  "tasks:high:priority",
  "meetings:upcoming",
  "okr:at:risk",
  "approvals:overdue",
  "im:unread",
  "members:active",
];

/**
 * 决策执行只取与决策和派发直接相关的工作区事实。
 *
 * 刻意不读取最近文档、IM、wiki 等通用摘要：这些 scope 会绕过文档级可见性，
 * 把一个无关成员的私有内容带进第三方模型；指定材料已经由服务端逐条鉴权。
 */
export const DECISION_EXECUTION_SCOPES: AiContextScope[] = [
  "tasks:completed:today",
  "tasks:created:today",
  "tasks:blocked",
  "tasks:overdue",
  "tasks:high:priority",
  "meetings:today",
  "meetings:upcoming",
  "okr:progress",
  "okr:at:risk",
  "approvals:pending",
  "approvals:overdue",
  "decisions:recent",
  "members:assignable",
];

/** AiAction 的 7 种有效 type 枚举（linkToOkr 已于 2026-11-07 移除，见 executor.ts） */
const VALID_ACTION_TYPES = new Set([
  "createTask",
  "notify",
  "createDocument",
  "scheduleMeeting",
  "updateTaskStatus",
  "createDecision",
  "sendAnnouncement",
]);

/** createTask.priority 有效枚举（与 executor.ts executeAction 保持一致） */
const VALID_PRIORITIES = new Set(["low", "medium", "high", "urgent"]);
/** updateTaskStatus.status 有效枚举（与 executor.ts executeAction 保持一致） */
const VALID_TASK_STATUSES = new Set(["todo", "in_progress", "review", "done"]);
/** sendAnnouncement.announcementType 有效枚举（与 executor.ts executeAction 保持一致） */
const VALID_ANNOUNCEMENT_TYPES = new Set(["info", "warning", "urgent"]);

/** summary 最大长度 */
const MAX_SUMMARY_LEN = 100;
/** reasoning 最大长度 */
const MAX_REASONING_LEN = 500;
/** actions 最大数量 */
const MAX_ACTIONS = 5;

/**
 * 按 Unicode 码点安全截断字符串（避免截断代理对，如 emoji）。
 *
 * String.prototype.slice 按 UTF-16 code unit 截断，遇到 emoji（由两个 code unit 组成的
 * 代理对）时可能从中间截断产生乱码。Array.from 按 Unicode 码点拆分，避免此问题。
 */
function safeSlice(s: string, max: number): string {
  return Array.from(s).slice(0, max).join("");
}

/**
 * 清理 LLM 返回的 JSON 文本：去掉 ```json ... ``` 代码块包裹。
 *
 * @param text LLM 原始输出
 * @returns 去除代码块标记后的 JSON 字符串
 */
export function cleanJsonResponse(text: string): string {
  let t = text.trim();
  const fenceMatch = t.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```\s*$/);
  if (fenceMatch && fenceMatch[1]) {
    t = fenceMatch[1].trim();
  }
  return t;
}

/**
 * 对严格 JSON.parse 失败的输出做保守的语法修复（仍会经 normalizePlan 重新校验）。
 * 只处理模型常见且无歧义的噪声：说明文字包裹、尾部悬空空字符串成员、尾逗号。
 */
export function repairJsonText(text: string): string {
  let t = cleanJsonResponse(text);
  const first = t.indexOf("{");
  const last = t.lastIndexOf("}");
  if (first >= 0 && last > first) t = t.slice(first, last + 1);
  // 例如 ...依据。",""}：真实模型在 markdown 字段后多写了一个空字符串成员。
  t = t.replace(/,\s*""\s*(?=[}\]])/g, "");
  // 尾逗号：{"a":1,} / [1,]
  t = t.replace(/,\s*(?=[}\]])/g, "");
  return t;
}

/**
 * 校验单个 action 的必填字段 + 枚举值。
 *
 * 枚举校验与 executor.ts executeAction 中的白名单保持一致，
 * 确保通过校验的 action 能被成功执行（不会校验通过但执行失败）。
 *
 * @returns true 表示必填字段齐全且枚举值合法，false 表示缺失或非法
 */
export function validateActionFields(a: Record<string, unknown>): boolean {
  switch (a.type) {
    case "createTask":
      return (
        typeof a.title === "string" &&
        a.title.trim() !== "" &&
        typeof a.description === "string" &&
        typeof a.priority === "string" &&
        VALID_PRIORITIES.has(a.priority) &&
        // 可选字段类型校验：assigneeId/dueDate 传入时须为 string
        (a.assigneeId === undefined || typeof a.assigneeId === "string") &&
        (a.dueDate === undefined || typeof a.dueDate === "string")
      );
    case "notify":
      return typeof a.userId === "string" && typeof a.message === "string";
    case "createDocument":
      return (
        typeof a.title === "string" &&
        typeof a.markdown === "string" &&
        // 可选字段：authorId 传入时须为 string
        (a.authorId === undefined || typeof a.authorId === "string")
      );
    case "scheduleMeeting":
      return (
        typeof a.title === "string" &&
        typeof a.scheduledAt === "string" &&
        // 可选字段：description 传入时须为 string；participantIds 传入时须为 string 数组
        (a.description === undefined || typeof a.description === "string") &&
        (a.participantIds === undefined ||
          (Array.isArray(a.participantIds) && a.participantIds.every((p) => typeof p === "string")))
      );
    case "updateTaskStatus":
      return (
        typeof a.taskId === "string" &&
        typeof a.status === "string" &&
        VALID_TASK_STATUSES.has(a.status)
      );
    case "createDecision":
      return typeof a.taskId === "string" && typeof a.markdown === "string";
    case "sendAnnouncement":
      return (
        typeof a.title === "string" &&
        typeof a.content === "string" &&
        // announcementType 可选，传入时必须是合法枚举
        (a.announcementType === undefined ||
          (typeof a.announcementType === "string" &&
            VALID_ANNOUNCEMENT_TYPES.has(a.announcementType))) &&
        // targetAudience 可选，传入时须为可序列化对象（非 null 基本类型/数组/对象）
        (a.targetAudience === undefined ||
          (a.targetAudience !== null && typeof a.targetAudience === "object"))
      );
    default:
      return false;
  }
}

/**
 * 校验并规范化 LLM 返回的联动方案。
 *
 * 校验规则：
 * - summary：必填字符串，截断至 100 字符
 * - reasoning：必填字符串，截断至 500 字符
 * - actions：数组，最多 5 个，每个 action 的 type 必须在 8 种枚举内且必填字段齐全
 *
 * @param raw JSON.parse 后的原始对象
 * @returns 规范化后的 OrchestrationPlan，校验失败返回 null
 */
export function normalizePlan(raw: unknown): OrchestrationPlan | null {
  if (raw == null || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;

  // summary：必填字符串，按码点安全截断至 100（避免截断 emoji 代理对）
  if (typeof obj.summary !== "string" || !obj.summary.trim()) return null;
  const summary = safeSlice(obj.summary, MAX_SUMMARY_LEN);

  // reasoning：必填字符串，按码点安全截断至 500
  if (typeof obj.reasoning !== "string" || !obj.reasoning.trim()) return null;
  const reasoning = safeSlice(obj.reasoning, MAX_REASONING_LEN);

  // actions：数组，最多 5 个
  if (!Array.isArray(obj.actions)) return null;
  const actions: AiAction[] = [];
  for (const item of obj.actions) {
    if (actions.length >= MAX_ACTIONS) break; // 超出 5 个截断
    if (item == null || typeof item !== "object") {
      console.warn("[orchestrator] normalizePlan 跳过非对象 action:", item);
      continue;
    }
    const a = item as Record<string, unknown>;
    if (typeof a.type !== "string" || !VALID_ACTION_TYPES.has(a.type)) {
      console.warn("[orchestrator] normalizePlan 跳过非法 type action, type:", a.type);
      continue;
    }
    if (!validateActionFields(a)) {
      console.warn(
        "[orchestrator] normalizePlan 跳过必填字段/枚举校验失败的 action, type:",
        a.type,
      );
      continue;
    }
    // validateActionFields 已校验必填字段 + 枚举值 + 可选字段类型，断言安全
    actions.push(a as AiAction);
  }

  return { summary, reasoning, actions };
}

/** 解析一次模型文本：严格 JSON 失败后尝试保守修复，再走 normalizePlan。 */
export function parsePlanFromText(text: string): {
  plan: OrchestrationPlan | null;
  error?: string;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleanJsonResponse(text));
  } catch {
    try {
      parsed = JSON.parse(repairJsonText(text));
    } catch {
      return { plan: null, error: "model output is not valid JSON" };
    }
  }
  const plan = normalizePlan(parsed);
  if (!plan) {
    return { plan: null, error: "model output does not match the plan schema" };
  }
  return { plan };
}

function buildFormatRetryPrompt(prompt: string, error: string): string {
  return `${prompt}\n\n【格式更正】\n上一次输出未通过服务端校验：${error}。请重新只输出一个合法 JSON 对象，遵守上面的全部规则。不要解释，不要 markdown 代码块。请检查英文双引号是否转义、字段之间是否有多余引号或逗号，以及是否只包含允许的字段。`;
}

/**
 * 聚合全量上下文 → LLM 建议联动方案（非流式，reasonerModel）。
 *
 * 流程：
 *  1. 在 runWithWorkspace 事务内聚合全量上下文（ORCHESTRATION_SCOPES，受 RLS 约束）
 *  2. generateText（reasonerModel + withCoT）生成联动方案 JSON
 *  3. cleanJsonResponse 去除代码块标记 → JSON.parse → normalizePlan 校验规范化
 *
 * @param wid 工作区 ID
 * @param userId 当前用户 ID
 * @param userRequest 用户可选的关注点（如"重点关注OKR风险"）
 * @returns 联动方案 OrchestrationPlan；LLM 输出无法解析时返回 null
 */
/**
 * 联动方案生成（带计量）：聚合全量上下文 → reasoner 生成方案 → 规范化。
 * 返回 plan 与 LLM usage（2026-11-07 计量修复：此前 usage 被丢弃，
 * orchestrate 计量为 0 token，限额可被该路径绕过——审计 agent.md ④-P1-3）。
 * LLM 失败/解析失败时返回 { plan: null }（降级不抛异常）。
 */
export async function suggestOrchestrationWithUsage(
  wid: string,
  userId: string,
  userRequest?: string,
  options: SuggestOrchestrationOptions = {},
): Promise<OrchestrationWithUsage> {
  const executionMode = options.mode === "execution";

  // 1) 在 RLS 事务内聚合上下文；执行模式只取与决策/派发相关的 scopes。
  const scopes = executionMode ? DECISION_EXECUTION_SCOPES : ORCHESTRATION_SCOPES;
  const context = await runWithWorkspace(
    wid,
    (tx) => buildAiContext(wid, userId, scopes, tx),
    userId,
  );

  const systemPrompt = executionMode
    ? buildDecisionExecutionSystemPrompt(
        Boolean(options.sourcesMarkdown),
        Boolean(options.followUpMarkdown),
      )
    : buildOrchestrationSystemPrompt();
  const prompt = executionMode
    ? buildDecisionExecutionUserPrompt(
        context,
        userRequest ?? "",
        options.sourcesMarkdown ?? "",
        userId,
        options.followUpMarkdown ?? "",
      )
    : buildOrchestrationUserPrompt(context, userRequest);

  // 2) LLM 生成联动方案（非流式，推理模型）
  //    try-catch 包裹：LLM 调用可能因网络/限流/模型异常失败，catch 记录错误并
  //    降级返回无方案。callLLM：补超时防护（reasoner 60s）+ 主备切换。
  let llmResult;
  try {
    llmResult = await callLLM("orchestrate:suggest", { reasoner: true }, (model, signal) =>
      generateText({
        model,
        system: withCoT(systemPrompt, model),
        prompt,
        abortSignal: signal,
      }),
    );
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error("[orchestrator] generateText 调用失败:", message);
    return { plan: null, failure: { kind: "provider", message } };
  }

  // 3) 解析 + 校验规范化；格式失败只重试一次，避免无限循环或额外费用。
  let usage = toExecutionTokenUsage(llmResult.usage);
  let parsed = parsePlanFromText(llmResult.text);
  if (!parsed.plan) {
    console.warn("[orchestrator] 首次输出格式无效，重试一次:", parsed.error);
    try {
      const retryResult = await callLLM(
        "orchestrate:suggest:format-retry",
        { reasoner: true },
        (model, signal) =>
          generateText({
            model,
            system: withCoT(systemPrompt, model),
            prompt: buildFormatRetryPrompt(prompt, parsed.error ?? "invalid format"),
            abortSignal: signal,
          }),
      );
      usage = sumExecutionTokenUsage(usage, toExecutionTokenUsage(retryResult.usage));
      const retried = parsePlanFromText(retryResult.text);
      if (retried.plan) return { plan: retried.plan, usage };
      parsed = retried;
    } catch (e) {
      console.error("[orchestrator] 格式重试调用失败:", e instanceof Error ? e.message : String(e));
    }
    console.error("[orchestrator] 模型输出格式无效:", parsed.error);
    return {
      plan: null,
      usage,
      failure: { kind: "format", message: parsed.error ?? "model output format invalid" },
    };
  }
  // LLM 已真实消耗（即使格式重试失败也要记账），usage 规范化同 assistant/orchestrator 口径
  return { plan: parsed.plan, usage };
}

/**
 * 执行联动方案——委托 executeAiActionsStrict 在 RLS 事务内原子执行。
 *
 * 所有操作在单个事务内顺序执行，任一失败即抛错并整体回滚（不允许部分成功后
 * 把方案标成 rejected——那会留下"写了一半且不可重试"的中间态）。
 * 安全约束（2026-12-02）：
 *   · 调用方（API 路由）必须已经过"服务端持有的方案"校验——本函数**不接受客户端传来的
 *     动作**，动作来自服务端落库的方案；
 *   · binding 携带决策锚点：含业务写动作的方案没有决策锚点时，执行会被 executor 拒绝。
 *
 * @param wid 工作区 ID
 * @param userId 操作发起人 ID
 * @param actions 服务端持有的动作（用户已确认的子集）
 * @param binding 决策锚点（可空：仅当动作全部是 createDecision）
 * @returns 与 actions 等长的结果数组；任一动作失败抛出并回滚
 */
export async function executeOrchestration(
  wid: string,
  userId: string,
  actions: AiAction[],
  binding: AiDecisionBinding,
): Promise<AiActionResult[]> {
  return executeAiActionsStrict(wid, userId, actions, binding);
}
