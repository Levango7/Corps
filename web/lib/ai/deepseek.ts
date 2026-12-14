import { createOpenAI } from "@ai-sdk/openai";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { logger } from "@/lib/logger";

/**
 * AI 提供商客户端与模型管理 — DeepSeek 主 + OpenAI 备。
 *
 * 架构：
 * - DeepSeek 为首选提供商（deepseek-chat / deepseek-reasoner）
 * - OpenAI 为 fallback 提供商（gpt-4o-mini / o3-mini）
 * - getDefaultModel() / getReasonerModel() 优先返回 DeepSeek，未配置时返回 OpenAI fallback
 * - withFallback() 包装 LLM 调用，运行时主提供商失败自动切换到 fallback
 *
 * 模型对应关系：
 * - deepseek-chat ↔ gpt-4o-mini（通用对话/续写/摘要/翻译/格式化）
 * - deepseek-reasoner ↔ o3-mini（推理增强/复杂问答/决策提取）
 */

// ---------------------------------------------------------------------------
// 客户端创建
// ---------------------------------------------------------------------------

/**
 * 空串视为「未配置」用 `||`，但两个 BASE_URL 的**保护范围不一样**，别一概而论：
 *
 * - DEEPSEEK_BASE_URL：下面的 `||` 就是完整兜底。compose 的 `${VAR:-}`、
 *   `.env` 里写 `VAR=`、`export VAR=""` 都会得到 ""，`??` 不会回退而 `||` 会。
 * - OPENAI_BASE_URL：**本文件的 `||` 只保护下面我们自己的 createOpenAI 调用**。
 *   @ai-sdk/openai 在**模块加载阶段**就执行 `const openai = createOpenAI()`
 *   （dist/index.js:13624），内部直接读 process.env.OPENAI_BASE_URL；若它是空串，
 *   在 import 时即抛 InvalidArgumentError: baseURL must be a non-empty string，
 *   早于本模块体执行 ⇒ 所有 import 本文件的路由加载即 500（2026-12-07 实测）。
 *   所以 env 模板（.env.example / deploy/.env.prod.example）必须给它**非空字面值**，
 *   compose 的 `${VAR:-default}` 只覆盖容器路径，本机 npm 运行靠模板值。
 *
 * apiKey 同理由 `?? ""` 改为 `|| ""`：结果等价，但保持同一语义，
 * 避免后人误读成"空串与未设置是两种不同状态"。
 */

/** DeepSeek 客户端（首选，OpenAI 兼容格式；网关地址可用 DEEPSEEK_BASE_URL 覆盖） */
export const deepseek = createOpenAI({
  baseURL: process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com/v1",
  apiKey: process.env.DEEPSEEK_API_KEY || "",
});

/** OpenAI 客户端（fallback；网关地址可用 OPENAI_BASE_URL 覆盖） */
export const openai = createOpenAI({
  baseURL: process.env.OPENAI_BASE_URL || "https://api.openai.com/v1",
  apiKey: process.env.OPENAI_API_KEY || "",
});

// ---------------------------------------------------------------------------
// 模型实例（私有，通过 getter 函数暴露）
// ---------------------------------------------------------------------------

/**
 * 模型 ID 可配置（自建/聚合网关的模型命名与官方不同，例如 OpenRouter 的
 * `nvidia/nemotron-3.5-lightning:free`）。默认值保持原有选型不变。
 */
const deepseekModelId = process.env.DEEPSEEK_CHAT_MODEL || "deepseek-chat";
const deepseekReasonerModelId = process.env.DEEPSEEK_REASONER_MODEL || "deepseek-reasoner";
const openaiModelId = process.env.OPENAI_CHAT_MODEL || "gpt-4o-mini";
const openaiReasonerModelId = process.env.OPENAI_REASONER_MODEL || "o3-mini";

/**
 * 所有模型都必须显式钉 Chat Completions 端点（`.chat(...)`）：
 * @ai-sdk/openai v4 的默认构造走 OpenAI Responses API（/v1/responses），
 * 而 DeepSeek 只有 /v1/chat/completions——默认构造实测 404（AI_APICallError: not found），
 * 主 provider 从未真正通过，全部流量被 fallback 吃掉。
 *
 * OpenAI fallback 此前保留默认构造（官方支持 /responses），但 OPENAI_BASE_URL
 * 指向自建/聚合网关时，网关通常只有 /v1/chat/completions ⇒ fallback 在所有
 * 自托管场景同样 404。官方模型也支持 chat completions，因此统一走 `.chat(...)`，
 * 让「改 BASE_URL 即可换网关」这条已文档化的配置真正成立。
 */
const deepseekDefaultModel = deepseek.chat(deepseekModelId);

/** DeepSeek 推理模型（复杂问答/决策提取等需要深度推理的场景） */
const deepseekReasonerModel = deepseek.chat(deepseekReasonerModelId);

/** OpenAI fallback 通用模型（与 deepseek-chat 对应） */
const fallbackDefaultModel = openai.chat(openaiModelId);

/** OpenAI fallback 推理模型（与 deepseek-reasoner 对应） */
const fallbackReasonerModel = openai.chat(openaiReasonerModelId);

// ---------------------------------------------------------------------------
// 提供商可用性检查
// ---------------------------------------------------------------------------

/** DeepSeek API key 是否已配置 */
export function isDeepSeekConfigured(): boolean {
  return !!process.env.DEEPSEEK_API_KEY;
}

/** OpenAI API key 是否已配置 */
export function isOpenAIConfigured(): boolean {
  return !!process.env.OPENAI_API_KEY;
}

// ---------------------------------------------------------------------------
// 模型 getter 函数
// ---------------------------------------------------------------------------

/**
 * 获取通用模型 — 优先 DeepSeek，未配置时返回 OpenAI fallback，都未配置返回 null。
 *
 * 调用方应在 isAiConfigured() 检查通过后使用，或使用 requireDefaultModel()。
 */
export function getDefaultModel(): LanguageModelV4 | null {
  if (isDeepSeekConfigured()) return deepseekDefaultModel;
  if (isOpenAIConfigured()) return fallbackDefaultModel;
  return null;
}

/**
 * 获取推理模型 — 优先 DeepSeek，未配置时返回 OpenAI fallback，都未配置返回 null。
 *
 * 调用方应在 isAiConfigured() 检查通过后使用，或使用 requireReasonerModel()。
 */
export function getReasonerModel(): LanguageModelV4 | null {
  if (isDeepSeekConfigured()) return deepseekReasonerModel;
  if (isOpenAIConfigured()) return fallbackReasonerModel;
  return null;
}

/**
 * 获取 fallback 模型 — callLLM/withFallback 的第二调用使用（2026-11-07 接线）。
 *
 * 与 getDefaultModel/getReasonerModel 不同：**不判断 DeepSeek 是否已配置**，
 * 恒返回 OpenAI 侧模型（withFallback 内部已保证仅在主备都配置时才会用到它）。
 */
export function getFallbackModel(reasoner = false): LanguageModelV4 {
  return reasoner ? fallbackReasonerModel : fallbackDefaultModel;
}

/**
 * 获取通用模型 — 未配置任何提供商时抛出异常。
 *
 * 适用于在 isAiConfigured() 检查之后直接使用，避免 null 处理样板代码。
 */
export function requireDefaultModel(): LanguageModelV4 {
  const model = getDefaultModel();
  if (!model)
    throw new Error("No AI provider configured (DEEPSEEK_API_KEY or OPENAI_API_KEY required)");
  return model;
}

/**
 * 获取推理模型 — 未配置任何提供商时抛出异常。
 *
 * 适用于在 isAiConfigured() 检查之后直接使用，避免 null 处理样板代码。
 */
export function requireReasonerModel(): LanguageModelV4 {
  const model = getReasonerModel();
  if (!model)
    throw new Error("No AI provider configured (DEEPSEEK_API_KEY or OPENAI_API_KEY required)");
  return model;
}

// ---------------------------------------------------------------------------
// 推理模型识别
// ---------------------------------------------------------------------------

/**
 * 判断模型是否为推理模型（需要保留 CoT 段落）。
 *
 * 通过 modelId 判断：deepseek-reasoner / o3-mini 均为推理模型。
 */
export function isReasonerModel(model: LanguageModelV4): boolean {
  return model.modelId.includes("reasoner") || model.modelId.includes("o3");
}

// ---------------------------------------------------------------------------
// withCoT — 推理步骤段落控制
// ---------------------------------------------------------------------------

/**
 * 根据模型类型决定是否保留 CoT（推理步骤）段落。
 *
 * 推理模型（deepseek-reasoner / o3-mini）有内置 reasoning_content 机制，CoT 引导有帮助；
 * 非推理模型不需要 CoT，移除以节省 token。
 *
 * @param systemPrompt 原始 system prompt（可能含 ## 推理步骤 段落）
 * @param model 模型实例（LanguageModel）
 * @returns 处理后的 system prompt（非推理模型移除 CoT 段落）
 */
export function withCoT(systemPrompt: string, model: LanguageModelV4): string {
  // 推理模型保留 CoT
  if (isReasonerModel(model)) return systemPrompt;
  // 非推理模型移除 ## 推理步骤 段落（到下一个 ## 或字符串末尾）
  //
  // 假设：每个 prompt 字符串中只有一个 "## 推理步骤" 段落。
  // 当前所有 prompt 构造函数（buildOrchestrationSystemPrompt 等）均只注入一段 CoT，
  // 因此 String.replace（仅替换第一个匹配）足够。若未来 prompt 改为多段 CoT 结构，
  // 需改用 replaceAll 或循环替换。
  return systemPrompt.replace(/\n## 推理步骤\n[\s\S]*?(?=\n## |$)/, "");
}

// ---------------------------------------------------------------------------
// withFallback — 运行时提供商切换
// ---------------------------------------------------------------------------

/**
 * 包装 LLM 调用，主提供商失败时自动切换到 fallback 提供商。
 *
 * 使用方式：
 * ```ts
 * const result = await withFallback(
 *   () => generateText({ model: requireDefaultModel(), ... }),
 *   () => generateText({ model: fallbackDefaultModel, ... }),
 *   "recognizeIntent",
 * );
 * ```
 *
 * 仅当主提供商与 fallback 提供商不同时才会切换（即 DeepSeek 已配置时才会触发 fallback）。
 *
 * @param primaryCall 主提供商调用函数
 * @param fallbackCall fallback 提供商调用函数
 * @param label 日志标签（如 "recognizeIntent" / "runAssistant:task_breakdown"）
 * @returns 主提供商或 fallback 提供商的调用结果
 */
export async function withFallback<T>(
  primaryCall: () => Promise<T>,
  fallbackCall: () => Promise<T>,
  label: string,
): Promise<T> {
  try {
    return await primaryCall();
  } catch (error) {
    // 仅当 DeepSeek 已配置（主提供商与 fallback 不同）时才尝试 fallback
    if (isDeepSeekConfigured() && isOpenAIConfigured()) {
      logger.warn("[ai] 主提供商调用失败，切换到 fallback", {
        label,
        error: error instanceof Error ? error.message : String(error),
      });
      return await fallbackCall();
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// LLM 调用超时防护
//
// DeepSeek API 偶发长尾请求会拖垮 AI 助理响应。通过 AbortController 给每次
// generateText 调用加超时：
//   - 普通模型（deepseek-chat / gpt-4o-mini）：30s
//   - 推理模型（deepseek-reasoner / o3-mini）：60s（推理任务耗时更长）
// 超时后 abort signal，generateText 抛 AbortError，调用方 catch 后降级处理。
// ---------------------------------------------------------------------------

/** 普通模型调用超时（30s） */
export const DEFAULT_TIMEOUT_MS = 30_000;

/** 推理模型调用超时（60s，推理任务需要更长时间） */
export const REASONER_TIMEOUT_MS = 60_000;

/** createAbortTimeout 返回类型 */
export interface AbortTimeout {
  /** 传给 generateText 的 abortSignal 参数 */
  signal: AbortSignal;
  /** 清除超时定时器，调用方必须在 finally 中调用以避免内存泄漏 */
  cleanup: () => void;
}

/**
 * 创建带超时的 AbortSignal，供 LLM 调用（generateText 的 abortSignal 参数）使用。
 *
 * 超时时 abort signal 并用 logger 记录事件。调用方必须在 finally 中调用 cleanup()
 * 清除定时器，否则定时器会残留到超时才释放。
 *
 * 用法：
 * ```ts
 * const { signal, cleanup } = createAbortTimeout(DEFAULT_TIMEOUT_MS, "recognizeIntent");
 * try {
 *   const result = await generateText({ ..., abortSignal: signal });
 *   return result;
 * } finally {
 *   cleanup();
 * }
 * ```
 *
 * @param timeoutMs 超时毫秒数
 * @param label 日志标签（如 "recognizeIntent" / "runAssistant:task_breakdown"）
 * @returns { signal, cleanup }
 */
export function createAbortTimeout(timeoutMs: number, label: string): AbortTimeout {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    logger.warn("[ai] LLM 调用超时，已中止", { label, timeoutMs });
    controller.abort();
  }, timeoutMs);
  return {
    signal: controller.signal,
    cleanup: () => clearTimeout(timer),
  };
}
