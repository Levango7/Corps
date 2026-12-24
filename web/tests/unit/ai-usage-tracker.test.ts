import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * AI 使用量跟踪与成本估算单元测试（lib/ai/usage-tracker.ts）
 *
 * 覆盖：
 *  - estimateCost：DeepSeek 定价计算（deepseek-chat / deepseek-reasoner）；未知模型返回 null
 *  - recordAiUsage：写入 AiUsageLog（totalTokens 求和、cost 估算或显式透传、字段映射）
 *
 * Mock 策略：vi.hoisted 建共享 mock tx，同时替换 @/lib/prisma 与 @/lib/auth
 * （runWithWorkspace 透传 mock tx）——2026-10-08 起写入经 GUC 事务
 * （ai_usage_logs 是 FORCE RLS 表，裸 insert 在加固模式下被策略拒绝），
 * 透传后原有 prisma.* 断言全部沿用。estimateCost 是纯函数，无需 mock。
 */

const { mockTx } = vi.hoisted(() => ({
  mockTx: {
    aiUsageLog: {
      create: vi.fn(),
    },
  },
}));

vi.mock("@/lib/prisma", () => ({ prisma: mockTx }));
vi.mock("@/lib/auth", () => ({
  runWithWorkspace: (_wid: string, fn: (tx: unknown) => unknown) => fn(mockTx),
}));

import { prisma } from "@/lib/prisma";
import {
  AI_MODEL_PRICING_ENV,
  recordAiUsage,
  estimateCost,
  modelPricingTable,
  parseModelPricing,
} from "@/lib/ai/usage-tracker";

const WORKSPACE_ID = "00000000-0000-4000-8000-000000000001";
const USER_ID = "00000000-0000-4000-8000-000000000002";

beforeEach(() => {
  vi.mocked(prisma.aiUsageLog.create).mockReset();
});

describe("estimateCost - DeepSeek 定价计算", () => {
  it("deepseek-chat：输入 $0.14/1M + 输出 $0.28/1M", () => {
    // Arrange：1M input + 1M output
    const inputTokens = 1_000_000;
    const outputTokens = 1_000_000;

    // Act
    const cost = estimateCost("deepseek-chat", inputTokens, outputTokens);

    // Assert：0.14 + 0.28 = 0.42
    expect(cost ?? NaN).toBeCloseTo(0.42, 10);
  });

  it("deepseek-reasoner：输入 $0.55/1M + 输出 $2.19/1M", () => {
    // Arrange：1M input + 1M output
    const inputTokens = 1_000_000;
    const outputTokens = 1_000_000;

    // Act
    const cost = estimateCost("deepseek-reasoner", inputTokens, outputTokens);

    // Assert：0.55 + 2.19 = 2.74
    expect(cost ?? NaN).toBeCloseTo(2.74, 10);
  });

  it("deepseek-chat 仅输入 token 时只计输入费用", () => {
    const cost = estimateCost("deepseek-chat", 500_000, 0);
    expect(cost ?? NaN).toBeCloseTo(0.07, 10); // 0.5M * 0.14/1M = 0.07
  });

  it("deepseek-chat 仅输出 token 时只计输出费用", () => {
    const cost = estimateCost("deepseek-chat", 0, 500_000);
    expect(cost ?? NaN).toBeCloseTo(0.14, 10); // 0.5M * 0.28/1M = 0.14
  });

  it("deepseek-reasoner 输入单价高于 deepseek-chat", () => {
    const chatCost = estimateCost("deepseek-chat", 1_000_000, 0);
    const reasonerCost = estimateCost("deepseek-reasoner", 1_000_000, 0);
    expect(reasonerCost ?? NaN).toBeGreaterThan(chatCost ?? NaN);
  });

  it("deepseek-reasoner 输出单价高于 deepseek-chat", () => {
    const chatCost = estimateCost("deepseek-chat", 0, 1_000_000);
    const reasonerCost = estimateCost("deepseek-reasoner", 0, 1_000_000);
    expect(reasonerCost ?? NaN).toBeGreaterThan(chatCost ?? NaN);
  });

  it("未知模型不回退到 DeepSeek 费率，返回 null（unpriced）", () => {
    expect(estimateCost("gpt-4", 1_000_000, 1_000_000)).toBeNull();
  });

  it("空字符串模型名返回 null，不按 deepseek-chat 猜测", () => {
    expect(estimateCost("", 1_000_000, 1_000_000)).toBeNull();
  });
});

describe("estimateCost - 边界", () => {
  it("零 token 时成本为 0", () => {
    expect(estimateCost("deepseek-chat", 0, 0)).toBe(0);
    expect(estimateCost("deepseek-reasoner", 0, 0)).toBe(0);
    expect(estimateCost("unknown-model", 0, 0)).toBeNull();
  });

  it("超大 token 数（1B）不溢出且成本线性增长", () => {
    // Arrange：1B = 1000 * 1M
    const huge = 1_000_000_000;
    const cost = estimateCost("deepseek-chat", huge, huge);
    // 1000 * 0.14 + 1000 * 0.28 = 420
    expect(cost ?? NaN).toBeCloseTo(420, 5);
    expect(Number.isFinite(cost)).toBe(true);
  });

  it("输入与输出 token 独立计价（不混淆单价）", () => {
    // deepseek-chat: input 2M, output 0 vs input 0, output 2M
    const inputOnly = estimateCost("deepseek-chat", 2_000_000, 0);
    const outputOnly = estimateCost("deepseek-chat", 0, 2_000_000);
    // input 2M * 0.14 = 0.28; output 2M * 0.28 = 0.56
    expect(inputOnly ?? NaN).toBeCloseTo(0.28, 10);
    expect(outputOnly ?? NaN).toBeCloseTo(0.56, 10);
    expect(outputOnly ?? NaN).toBeGreaterThan(inputOnly ?? NaN);
  });
});

describe("可配置价格表 AI_MODEL_PRICING", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("自定义模型：按 env 中的单价（美元/1M tokens）计价", () => {
    vi.stubEnv(AI_MODEL_PRICING_ENV, JSON.stringify({ "qwen-max": { input: 1.2, output: 3.4 } }));
    expect(estimateCost("qwen-max", 1_000_000, 1_000_000)).toBeCloseTo(4.6, 10);
    expect(estimateCost("qwen-max", 500_000, 0)).toBeCloseTo(0.6, 10);
  });

  it("与内置表合并：同名覆盖；未被覆盖的内置模型保持默认；零价模型也是已定价（0 而非 null）", () => {
    vi.stubEnv(
      AI_MODEL_PRICING_ENV,
      JSON.stringify({
        "deepseek-chat": { input: 1, output: 2 },
        "free-model": { input: 0, output: 0 },
      }),
    );
    expect(estimateCost("deepseek-chat", 1_000_000, 1_000_000)).toBeCloseTo(3, 10);
    expect(estimateCost("deepseek-reasoner", 1_000_000, 1_000_000)).toBeCloseTo(2.74, 10);
    expect(estimateCost("free-model", 1_000_000, 1_000_000)).toBe(0);
  });

  it("既不在 env 也不在内置表里的模型仍返回 null（unpriced）", () => {
    vi.stubEnv(AI_MODEL_PRICING_ENV, JSON.stringify({ "qwen-max": { input: 1, output: 1 } }));
    expect(estimateCost("gpt-4", 1_000_000, 1_000_000)).toBeNull();
  });

  it("非法 JSON / 非对象 / 非法条目：记 warn 并忽略，不抛错也不产出 NaN 成本", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      vi.stubEnv(AI_MODEL_PRICING_ENV, "{not-json");
      expect(estimateCost("deepseek-chat", 1_000_000, 0)).toBeCloseTo(0.14, 10);

      vi.stubEnv(AI_MODEL_PRICING_ENV, JSON.stringify(["x"]));
      expect(estimateCost("deepseek-chat", 1_000_000, 0)).toBeCloseTo(0.14, 10);

      vi.stubEnv(
        AI_MODEL_PRICING_ENV,
        JSON.stringify({
          "bad-neg": { input: -1, output: 2 },
          "bad-string": { input: "0.5", output: 1 },
          "bad-missing": { input: 1 },
          "": { input: 1, output: 1 },
          good: { input: 2, output: 4 },
        }),
      );
      expect(estimateCost("bad-neg", 1_000_000, 0)).toBeNull();
      expect(estimateCost("bad-string", 1_000_000, 0)).toBeNull();
      expect(estimateCost("bad-missing", 1_000_000, 0)).toBeNull();
      expect(estimateCost("good", 1_000_000, 1_000_000)).toBeCloseTo(6, 10);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("parseModelPricing / modelPricingTable：空 env 仅返回内置表；条目值被规范化为 {input, output}", () => {
    expect(parseModelPricing("")).toEqual({
      "deepseek-chat": { input: 0.14, output: 0.28 },
      "deepseek-reasoner": { input: 0.55, output: 2.19 },
    });
    vi.stubEnv(
      AI_MODEL_PRICING_ENV,
      JSON.stringify({ " a/b ": { input: 1, output: 2, extra: 9 } }),
    );
    expect(modelPricingTable()["a/b"]).toEqual({ input: 1, output: 2 });
  });

  it("recordAiUsage：自定义模型按 env 价格落库且 costPriced=true", async () => {
    vi.stubEnv(AI_MODEL_PRICING_ENV, JSON.stringify({ "qwen-max": { input: 1, output: 2 } }));
    vi.mocked(prisma.aiUsageLog.create).mockResolvedValue({} as never);
    await recordAiUsage({
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      capability: "knowledge-qa",
      model: "qwen-max",
      inputTokens: 1_000_000,
      outputTokens: 500_000,
      durationMs: 100,
      success: true,
    });
    const arg = vi.mocked(prisma.aiUsageLog.create).mock.calls[0][0];
    expect(arg.data.cost).toBeCloseTo(2, 10);
    expect(arg.data.costPriced).toBe(true);
  });
});

describe("recordAiUsage - 记录 AI 调用使用量", () => {
  it("写入 AiUsageLog 并返回记录", async () => {
    // Arrange
    const mockRecord = {
      id: "log-1",
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      capability: "knowledge-qa",
      model: "deepseek-chat",
      inputTokens: 1000,
      outputTokens: 500,
      totalTokens: 1500,
      cost: 0.00028,
      durationMs: 1200,
      success: true,
    };
    vi.mocked(prisma.aiUsageLog.create).mockResolvedValue(mockRecord as never);

    // Act
    const result = await recordAiUsage({
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      capability: "knowledge-qa",
      model: "deepseek-chat",
      inputTokens: 1000,
      outputTokens: 500,
      durationMs: 1200,
      success: true,
    });

    // Assert
    expect(result).toEqual(mockRecord);
    expect(prisma.aiUsageLog.create).toHaveBeenCalledTimes(1);
  });

  it("totalTokens = inputTokens + outputTokens", async () => {
    // Arrange
    vi.mocked(prisma.aiUsageLog.create).mockResolvedValue({} as never);

    // Act
    await recordAiUsage({
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      capability: "knowledge-qa",
      model: "deepseek-chat",
      inputTokens: 3000,
      outputTokens: 2000,
      durationMs: 500,
      success: true,
    });

    // Assert
    const arg = vi.mocked(prisma.aiUsageLog.create).mock.calls[0][0];
    expect(arg.data.totalTokens).toBe(5000);
  });

  it("未传 cost 时按 estimateCost 估算", async () => {
    // Arrange
    vi.mocked(prisma.aiUsageLog.create).mockResolvedValue({} as never);

    // Act
    await recordAiUsage({
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      capability: "knowledge-qa",
      model: "deepseek-chat",
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      durationMs: 500,
      success: true,
    });

    // Assert：估算成本 = 0.14 + 0.28 = 0.42
    const arg = vi.mocked(prisma.aiUsageLog.create).mock.calls[0][0];
    expect(arg.data.cost).toBeCloseTo(0.42, 10);
    expect(arg.data.costPriced).toBe(true);
  });

  it("显式传 cost 时透传不估算", async () => {
    // Arrange
    vi.mocked(prisma.aiUsageLog.create).mockResolvedValue({} as never);

    // Act
    await recordAiUsage({
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      capability: "knowledge-qa",
      model: "deepseek-chat",
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cost: 0.99,
      durationMs: 500,
      success: true,
    });

    // Assert
    const arg = vi.mocked(prisma.aiUsageLog.create).mock.calls[0][0];
    expect(arg.data.cost).toBe(0.99);
    expect(arg.data.costPriced).toBe(true);
  });

  it("写入字段完整映射（workspaceId/userId/capability/model/tokens/duration/success）", async () => {
    // Arrange
    vi.mocked(prisma.aiUsageLog.create).mockResolvedValue({} as never);

    // Act
    await recordAiUsage({
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      capability: "daily-report",
      model: "deepseek-reasoner",
      inputTokens: 200,
      outputTokens: 300,
      durationMs: 8000,
      success: false,
    });

    // Assert
    const arg = vi.mocked(prisma.aiUsageLog.create).mock.calls[0][0];
    expect(arg.data).toMatchObject({
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      capability: "daily-report",
      model: "deepseek-reasoner",
      inputTokens: 200,
      outputTokens: 300,
      totalTokens: 500,
      costPriced: true,
      durationMs: 8000,
      success: false,
    });
  });

  it("未知模型记为 unpriced：cost=0 且 costPriced=false", async () => {
    // Arrange
    vi.mocked(prisma.aiUsageLog.create).mockResolvedValue({} as never);

    // Act
    await recordAiUsage({
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      capability: "knowledge-qa",
      model: "unknown-model",
      inputTokens: 1_000_000,
      outputTokens: 0,
      durationMs: 100,
      success: true,
    });

    // Assert：不得按 deepseek-chat input 0.14/1M 估值
    const arg = vi.mocked(prisma.aiUsageLog.create).mock.calls[0][0];
    expect(arg.data.cost).toBe(0);
    expect(arg.data.costPriced).toBe(false);
    expect(arg.data.totalTokens).toBe(1_000_000);
  });
});

describe("recordAiUsage - 边界", () => {
  it("零 token 时 totalTokens=0 且 cost=0", async () => {
    // Arrange
    vi.mocked(prisma.aiUsageLog.create).mockResolvedValue({} as never);

    // Act
    await recordAiUsage({
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      capability: "knowledge-qa",
      model: "deepseek-chat",
      inputTokens: 0,
      outputTokens: 0,
      durationMs: 0,
      success: true,
    });

    // Assert
    const arg = vi.mocked(prisma.aiUsageLog.create).mock.calls[0][0];
    expect(arg.data.totalTokens).toBe(0);
    expect(arg.data.cost).toBe(0);
  });

  it("超大 token 数不溢出", async () => {
    // Arrange
    vi.mocked(prisma.aiUsageLog.create).mockResolvedValue({} as never);
    const huge = 1_000_000_000;

    // Act
    await recordAiUsage({
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      capability: "knowledge-qa",
      model: "deepseek-chat",
      inputTokens: huge,
      outputTokens: huge,
      durationMs: 100,
      success: true,
    });

    // Assert
    const arg = vi.mocked(prisma.aiUsageLog.create).mock.calls[0][0];
    expect(arg.data.totalTokens).toBe(2_000_000_000);
    expect(Number.isFinite(arg.data.cost)).toBe(true);
  });

  it("失败调用（success=false）仍记录使用量", async () => {
    // Arrange
    vi.mocked(prisma.aiUsageLog.create).mockResolvedValue({} as never);

    // Act
    await recordAiUsage({
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      capability: "knowledge-qa",
      model: "deepseek-chat",
      inputTokens: 100,
      outputTokens: 50,
      durationMs: 300,
      success: false,
    });

    // Assert
    const arg = vi.mocked(prisma.aiUsageLog.create).mock.calls[0][0];
    expect(arg.data.success).toBe(false);
    expect(arg.data.totalTokens).toBe(150);
  });
});
