/**
 * AI 使用量跟踪与成本估算（方向 G）
 *
 * 设计要点：
 *  - recordAiUsage：每次 AI 调用结束后写入 AiUsageLog（Token / 成本 / 耗时 / 成败）
 *  - estimateCost：按模型定价表估算美元成本；未知模型返回 null（unpriced），不猜测
 *  - 定价表 = 内置 DeepSeek 标准价 + 环境变量 AI_MODEL_PRICING（JSON，美元/1M tokens）
 *    覆盖/扩展，私有网关或国产模型按实际合同价配置即可计入成本（不再全是 unpriced）
 *  - 写入失败不抛异常：调用方在 finally 中异步调用并 .catch()，避免影响主流程
 *
 * 来源：方向 G 任务 1（usage-tracker.ts）
 */

import { runWithWorkspace } from "@/lib/auth";

/** recordAiUsage 入参 */
export interface RecordAiUsageParams {
  workspaceId: string;
  userId: string;
  /** AI 能力标识，如 "knowledge-qa" / "daily-report" */
  capability: string;
  /** 模型名，如 "deepseek-chat" / "deepseek-reasoner" */
  model: string;
  inputTokens: number;
  outputTokens: number;
  /** 显式成本（美元）；不传则按 estimateCost 估算，未知模型标为 unpriced */
  cost?: number;
  /** 调用耗时（毫秒） */
  durationMs: number;
  success: boolean;
}

/**
 * 记录一次 AI 调用的使用量。
 *
 * 2026-10-08：写入改为 runWithWorkspace 注入 GUC——ai_usage_logs 是 FORCE RLS
 * 表，裸 insert 在加固模式（生产默认）下被策略拒绝且静默吞掉，用量从未落库
 *（连带限额判定永远读到 0）。写入失败仍由调用方 catch，本函数不吞异常。
 */
export async function recordAiUsage(params: RecordAiUsageParams) {
  const totalTokens = params.inputTokens + params.outputTokens;
  const estimated =
    params.cost === undefined
      ? estimateCost(params.model, params.inputTokens, params.outputTokens)
      : null;
  // 没有显式成本且未命中定价表：unpriced，不以其他模型费率冒充估值。
  const costPriced = params.cost !== undefined || estimated !== null;
  const cost = params.cost ?? estimated ?? 0;

  return runWithWorkspace(params.workspaceId, (tx) =>
    tx.aiUsageLog.create({
      data: {
        workspaceId: params.workspaceId,
        userId: params.userId,
        capability: params.capability,
        model: params.model,
        inputTokens: params.inputTokens,
        outputTokens: params.outputTokens,
        totalTokens,
        cost,
        costPriced,
        durationMs: params.durationMs,
        success: params.success,
      },
    }),
  );
}

/** 模型单价：美元 / 1M tokens。 */
export interface ModelPricingRate {
  input: number;
  output: number;
}

/** 覆盖 / 扩展内置定价表的环境变量名（JSON 对象：{ "model": { "input": 0.5, "output": 1.5 } }）。 */
export const AI_MODEL_PRICING_ENV = "AI_MODEL_PRICING";

/** 内置默认价格（DeepSeek 2024 年标准，单位：美元 / 1M tokens）。 */
export const DEFAULT_MODEL_PRICING: Readonly<Record<string, ModelPricingRate>> = Object.freeze({
  "deepseek-chat": { input: 0.14, output: 0.28 },
  "deepseek-reasoner": { input: 0.55, output: 2.19 },
});

function isValidPricingRate(value: unknown): value is ModelPricingRate {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rate = value as { input?: unknown; output?: unknown };
  return (
    typeof rate.input === "number" &&
    Number.isFinite(rate.input) &&
    rate.input >= 0 &&
    typeof rate.output === "number" &&
    Number.isFinite(rate.output) &&
    rate.output >= 0
  );
}

/**
 * 解析 AI_MODEL_PRICING（JSON，美元 / 1M tokens），合并到内置价格表（同名覆盖）。
 *
 * 只采纳合法条目：非法 JSON、非对象、条目缺 input/output、负数或非有限数都记 warn
 * 并忽略——用量记账不能因为一处配置笔误而中断或写出 NaN 成本。
 */
export function parseModelPricing(raw: string | undefined): Record<string, ModelPricingRate> {
  const merged: Record<string, ModelPricingRate> = { ...DEFAULT_MODEL_PRICING };
  if (!raw || !raw.trim()) return merged;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.warn(`[ai-pricing] ${AI_MODEL_PRICING_ENV} 不是合法 JSON，已忽略并沿用内置价格表`);
    return merged;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    console.warn(`[ai-pricing] ${AI_MODEL_PRICING_ENV} 必须是 JSON 对象，已忽略并沿用内置价格表`);
    return merged;
  }
  for (const [model, value] of Object.entries(parsed as Record<string, unknown>)) {
    const key = model.trim();
    if (!key) {
      console.warn("[ai-pricing] 忽略模型名为空的条目");
      continue;
    }
    if (!isValidPricingRate(value)) {
      console.warn(
        `[ai-pricing] 忽略非法价格条目 model=${key}（需 { input, output } 且均为非负数）`,
      );
      continue;
    }
    merged[key] = { input: value.input, output: value.output };
  }
  return merged;
}

/** 当前生效的定价表：内置默认价 + AI_MODEL_PRICING 覆盖（每次读取 env，重启/测试 stubEnv 即生效）。 */
export function modelPricingTable(): Record<string, ModelPricingRate> {
  // 字面读取 process.env.AI_MODEL_PRICING：compose-env-coverage 静态检查要能看到该键
  // （compose app.environment 已透传；只写 process.env[常量] 会让扫描器漏检）。
  return parseModelPricing(process.env.AI_MODEL_PRICING);
}

/**
 * 估算 AI 调用成本（美元）。
 *
 * 定价表 = 内置默认价（下方 DeepSeek 2024 标准）∪ AI_MODEL_PRICING 配置（同名覆盖）：
 *   deepseek-chat:     输入 $0.14/1M tokens, 输出 $0.28/1M tokens
 *   deepseek-reasoner: 输入 $0.55/1M tokens, 输出 $2.19/1M tokens
 *
 * 未命中定价表的模型返回 null（unpriced）：调用方必须显式列为未定价，绝不能
 * 用另一个模型的费率假装是估算成本。
 */
export function estimateCost(
  model: string,
  inputTokens: number,
  outputTokens: number,
): number | null {
  const table = modelPricingTable();
  const rate = Object.hasOwn(table, model) ? table[model] : undefined;
  if (!rate) return null;
  return (inputTokens * rate.input + outputTokens * rate.output) / 1_000_000;
}
