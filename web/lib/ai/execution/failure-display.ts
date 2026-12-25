/**
 * 执行失败原因（agent_executions.lastError / agent_decision_loops.lastError）的用户可读分类。
 *
 * 后端把原始错误（模型 provider 失败、输出格式不合格、负责人解析失败、计划校验失败等）
 * 落库为字符串。UI 不应直接把英文原文甩给用户，而应先归类成「发生了什么 + 下一步怎么办」，
 * 原始错误作为二级细节保留（便于排障）。
 *
 * 分类只依赖已稳定的错误文案前缀/关键词；未识别的错误归入 unknown，不猜测原因。
 */

export type ExecutionFailureKind = "provider" | "format" | "recipient" | "plan" | "unknown";

/** 模型服务本身失败（额度/限流/网络/鉴权），对应 execution 路由的 `AI provider error:`。 */
const PROVIDER_PATTERNS = [
  "ai provider error",
  "apicallerror",
  "invalid api key",
  "insufficient balance",
  "rate limit",
  "too many requests",
  "econnrefused",
  "etimedout",
  "fetch failed",
];

/** 模型返回了内容但不符合计划 JSON/schema（含自动重试后仍失败）。 */
const FORMAT_PATTERNS = [
  "model output is not valid json",
  "model output does not match the plan schema",
  "model output format invalid",
  "ai output could not be parsed",
];

/** 任务负责人 / 通知对象无法解析或不是工作区成员（执行阶段校验失败）。 */
const RECIPIENT_PATTERNS = [
  "execution recipient cannot be resolved",
  "execution recipient is not a workspace member",
  "指派对象不属于当前工作区",
  "目标用户不属于当前工作区",
];

/** 执行计划未通过白名单/数量/结构校验。 */
const PLAN_PATTERNS = [
  "execution plan contains a disallowed action",
  "execution action count is outside the allowed range",
  "execution plan requires a decision document",
  "execution plan requires an assigned task",
  "execution plan requires a notification recipient",
  "execution action count exceeds the allowed maximum",
];

function matches(text: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => text.includes(pattern));
}

/** 把 lastError 归类为可本地化展示的失败类型；空值/未识别均为 unknown。 */
export function classifyExecutionFailure(
  lastError: string | null | undefined,
): ExecutionFailureKind {
  const text = (lastError ?? "").trim().toLowerCase();
  if (!text) return "unknown";
  if (matches(text, PROVIDER_PATTERNS)) return "provider";
  if (matches(text, FORMAT_PATTERNS)) return "format";
  if (matches(text, RECIPIENT_PATTERNS)) return "recipient";
  if (matches(text, PLAN_PATTERNS)) return "plan";
  return "unknown";
}
