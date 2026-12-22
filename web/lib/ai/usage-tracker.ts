/**
 * AI 使用量跟踪与成本估算（方向 G）
 *
 * 设计要点：
 *  - recordAiUsage：每次 AI 调用结束后写入 AiUsageLog（Token / 成本 / 耗时 / 成败）
 *  - estimateCost：按模型定价表估算美元成本；未知模型返回 null（unpriced），不猜测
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

/**
 * 估算 AI 调用成本（美元）。
 *
 * DeepSeek 定价（2024 年标准）：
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
  const pricing: Record<string, { input: number; output: number }> = {
    "deepseek-chat": { input: 0.14 / 1_000_000, output: 0.28 / 1_000_000 },
    "deepseek-reasoner": { input: 0.55 / 1_000_000, output: 2.19 / 1_000_000 },
  };
  const rate = Object.hasOwn(pricing, model) ? pricing[model] : undefined;
  if (!rate) return null;
  return inputTokens * rate.input + outputTokens * rate.output;
}
