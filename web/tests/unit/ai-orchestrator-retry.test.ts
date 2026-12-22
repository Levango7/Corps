// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  generateText: vi.fn(),
  callLLM: vi.fn(),
  buildAiContext: vi.fn(),
  runWithWorkspace: vi.fn(),
}));

vi.mock("ai", () => ({ generateText: mocks.generateText }));
vi.mock("@/lib/ai/deepseek", () => ({ withCoT: (prompt: string) => prompt }));
vi.mock("@/lib/ai/llm-call", () => ({ callLLM: mocks.callLLM }));
vi.mock("@/lib/ai/context", () => ({ buildAiContext: mocks.buildAiContext }));
vi.mock("@/lib/auth", () => ({ runWithWorkspace: mocks.runWithWorkspace }));
vi.mock("@/lib/ai/executor", () => ({ executeAiActionsStrict: vi.fn() }));
vi.mock("@/lib/ai/prompts/orchestration", () => ({
  buildDecisionExecutionSystemPrompt: vi.fn(() => "execution-system"),
  buildDecisionExecutionUserPrompt: vi.fn(() => "execution-prompt"),
  buildOrchestrationSystemPrompt: vi.fn(() => "system"),
  buildOrchestrationUserPrompt: vi.fn(() => "user-prompt"),
}));

import { suggestOrchestrationWithUsage } from "@/lib/ai/orchestrator";

const validText = JSON.stringify({
  summary: "重试成功",
  reasoning: "格式修正",
  actions: [],
});

describe("suggestOrchestrationWithUsage 格式重试", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.runWithWorkspace.mockImplementation(
      async (_wid: string, fn: (tx: Record<string, never>) => Promise<unknown>) => fn({}),
    );
    mocks.buildAiContext.mockResolvedValue("context");
    mocks.callLLM.mockImplementation(
      async (
        _label: string,
        _opts: unknown,
        run: (model: unknown, signal: AbortSignal) => Promise<unknown>,
      ) => run({}, new AbortController().signal),
    );
  });

  it("非法 JSON 时重试一次，并把两次 usage 合并", async () => {
    mocks.generateText
      .mockResolvedValueOnce({
        text: "{not json",
        usage: {
          inputTokens: 10,
          outputTokens: 20,
          outputTokenDetails: { textTokens: 5, reasoningTokens: 15 },
        },
      })
      .mockResolvedValueOnce({
        text: validText,
        usage: {
          inputTokens: 12,
          outputTokens: 30,
          outputTokenDetails: { textTokens: 20, reasoningTokens: 10 },
        },
      });

    const result = await suggestOrchestrationWithUsage("wid-1", "user-1", "帮我安排");

    expect(result.plan?.summary).toBe("重试成功");
    expect(result.failure).toBeUndefined();
    expect(mocks.callLLM).toHaveBeenCalledTimes(2);
    expect(mocks.callLLM.mock.calls[0]![0]).toBe("orchestrate:suggest");
    expect(mocks.callLLM.mock.calls[1]![0]).toBe("orchestrate:suggest:format-retry");
    expect(result.usage).toEqual({
      inputTokens: 22,
      outputTokens: 50,
      textTokens: 25,
      reasoningTokens: 25,
    });
    const retryCall = mocks.generateText.mock.calls[1]![0] as { prompt?: string };
    expect(retryCall.prompt).toContain("格式更正");
  });

  it("可无损修复的 JSON 不触发模型重试", async () => {
    mocks.generateText.mockResolvedValueOnce({
      text: '{"summary":"修复","reasoning":"无需重试","actions":[],""}',
      usage: { inputTokens: 7, outputTokens: 9, outputTokenDetails: { textTokens: 9 } },
    });

    const result = await suggestOrchestrationWithUsage("wid-1", "user-1", "帮我安排");

    expect(result.plan?.summary).toBe("修复");
    expect(result.failure).toBeUndefined();
    expect(mocks.callLLM).toHaveBeenCalledTimes(1);
  });

  it("连续两次格式失败返回 format 并累计两次 usage", async () => {
    mocks.generateText.mockResolvedValue({
      text: "{not json",
      usage: {
        inputTokens: 10,
        outputTokens: 20,
        outputTokenDetails: { textTokens: 5, reasoningTokens: 15 },
      },
    });

    const result = await suggestOrchestrationWithUsage("wid-1", "user-1", "帮我安排");

    expect(result.plan).toBeNull();
    expect(result.failure?.kind).toBe("format");
    expect(mocks.callLLM).toHaveBeenCalledTimes(2);
    expect(result.usage).toEqual({
      inputTokens: 20,
      outputTokens: 40,
      textTokens: 10,
      reasoningTokens: 30,
    });
  });
});
