import { describe, expect, it } from "vitest";
import { classifyExecutionFailure } from "@/lib/ai/execution/failure-display";

describe("classifyExecutionFailure - 执行失败原因分类", () => {
  it("provider：模型服务失败（额度/限流/网络/鉴权）归为 provider", () => {
    expect(classifyExecutionFailure("AI provider error: Insufficient Balance")).toBe("provider");
    expect(classifyExecutionFailure("AI provider error: 401 Invalid API key")).toBe("provider");
    expect(classifyExecutionFailure("APICallError: rate limit reached")).toBe("provider");
    expect(classifyExecutionFailure("connect ECONNREFUSED 127.0.0.1:4010")).toBe("provider");
  });

  it("format：模型输出不是合法 JSON 或不符合计划 schema 归为 format", () => {
    expect(classifyExecutionFailure("model output is not valid JSON")).toBe("format");
    expect(classifyExecutionFailure("model output does not match the plan schema")).toBe("format");
    expect(classifyExecutionFailure("AI output could not be parsed")).toBe("format");
  });

  it("recipient：指派对象/通知对象无法解析或不是成员归为 recipient", () => {
    expect(classifyExecutionFailure("execution recipient cannot be resolved")).toBe("recipient");
    expect(classifyExecutionFailure("execution recipient is not a workspace member")).toBe(
      "recipient",
    );
    expect(classifyExecutionFailure("指派对象不属于当前工作区")).toBe("recipient");
    expect(classifyExecutionFailure("目标用户不属于当前工作区")).toBe("recipient");
  });

  it("plan：计划动作数量/白名单/必需动作校验失败归为 plan", () => {
    expect(classifyExecutionFailure("execution plan contains a disallowed action")).toBe("plan");
    expect(classifyExecutionFailure("execution action count is outside the allowed range")).toBe(
      "plan",
    );
    expect(classifyExecutionFailure("execution plan requires a decision document")).toBe("plan");
  });

  it("大小写与首尾空白不敏感", () => {
    expect(classifyExecutionFailure("  AI PROVIDER ERROR: timeout  ")).toBe("provider");
    expect(classifyExecutionFailure("Model Output Is Not Valid JSON")).toBe("format");
  });

  it("未知/空/未识别错误归为 unknown（不猜测原因）", () => {
    expect(classifyExecutionFailure("some unexpected Prisma failure")).toBe("unknown");
    expect(classifyExecutionFailure("")).toBe("unknown");
    expect(classifyExecutionFailure("   ")).toBe("unknown");
    expect(classifyExecutionFailure(null)).toBe("unknown");
    expect(classifyExecutionFailure(undefined)).toBe("unknown");
  });
});
