// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * DeepSeek 模型构造形态防回归（lib/ai/deepseek.ts）
 *
 * 背景（2026-11-22 AI 域实机验收抓到的头号 bug）：@ai-sdk/openai v4 的默认
 * provider 调用走 OpenAI Responses API（/v1/responses），而 DeepSeek 只有
 * /v1/chat/completions——`deepseek("deepseek-chat")` 默认构造在真实 HTTP 下
 * 404（AI_APICallError: not found），主 provider 从未通过，全部流量被
 * OpenAI fallback 吃掉。DeepSeek 侧模型必须显式 `.chat(...)` 钉 Chat Completions。
 *
 * 本测试用 mock provider 捕获两种构造路径：默认调用（=Responses）与 .chat 调用，
 * 断言四个模型（含 OpenAI fallback）都只走 .chat，并覆盖模型 ID 的 env 覆盖。
 */

const capture = vi.hoisted(() => ({
  defaultCalls: [] as string[],
  chatCalls: [] as string[],
}));

vi.mock("@ai-sdk/openai", () => {
  const makeProvider = () => {
    const provider = (modelId: string) => {
      capture.defaultCalls.push(modelId);
      return { __kind: "responses", modelId };
    };
    provider.chat = (modelId: string) => {
      capture.chatCalls.push(modelId);
      return { __kind: "chat", modelId };
    };
    provider.responses = (modelId: string) => ({ __kind: "responses", modelId });
    return provider;
  };
  return { createOpenAI: vi.fn(() => makeProvider()) };
});

vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

beforeEach(() => {
  capture.defaultCalls.length = 0;
  capture.chatCalls.length = 0;
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("deepseek 模型构造形态", () => {
  it("四个模型全部显式走 .chat（Chat Completions）", async () => {
    await import("@/lib/ai/deepseek");

    expect(capture.chatCalls.sort()).toEqual([
      "deepseek-chat",
      "deepseek-reasoner",
      "gpt-4o-mini",
      "o3-mini",
    ]);
    // 默认构造（=Responses API）不得出现在任何模型上
    expect(
      capture.defaultCalls,
      "默认构造会打 /v1/responses，DeepSeek 与多数自建/聚合网关无此端点（404）",
    ).toEqual([]);
  });

  it("模型 ID 可用 env 覆盖（自建/聚合网关命名不同）", async () => {
    vi.stubEnv("DEEPSEEK_CHAT_MODEL", "vendor/deepseek-chat");
    vi.stubEnv("DEEPSEEK_REASONER_MODEL", "vendor/deepseek-reasoner");
    vi.stubEnv("OPENAI_CHAT_MODEL", "vendor/gpt-mini");
    vi.stubEnv("OPENAI_REASONER_MODEL", "vendor/reasoner-mini");
    await import("@/lib/ai/deepseek");

    expect(capture.chatCalls.sort()).toEqual([
      "vendor/deepseek-chat",
      "vendor/deepseek-reasoner",
      "vendor/gpt-mini",
      "vendor/reasoner-mini",
    ]);
  });

  it("空字符串 key 视为未配置（!!'' 为 false，按钮置灰语义）", async () => {
    vi.stubEnv("DEEPSEEK_API_KEY", "");
    vi.stubEnv("OPENAI_API_KEY", "");
    const mod = await import("@/lib/ai/deepseek");
    const shared = await import("@/lib/ai/shared");

    expect(mod.isDeepSeekConfigured()).toBe(false);
    expect(mod.isOpenAIConfigured()).toBe(false);
    expect(shared.isAiConfigured()).toBe(false);
  });
});
