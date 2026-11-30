// @vitest-environment node
import { describe, it, expect } from "vitest";
import {
  assertNexusloomUrl,
  classifyNexusloomUrl,
  validateNexusloomConfig,
} from "@/lib/ai/nexusloom-config";

const KEY = "a".repeat(64);
const OTHER_KEY = "b".repeat(64);

function baseEnv(overrides: Record<string, string> = {}) {
  return {
    NODE_ENV: "test",
    NEXUSLOOM_URL: "http://127.0.0.1:8910",
    NEXUSLOOM_API_KEY: KEY,
    ...overrides,
  };
}

describe("Nexusloom 环境契约", () => {
  it("URL 分类覆盖回环/私网/compose/公网", () => {
    expect(classifyNexusloomUrl("http://127.0.0.1:8910")).toBe("local");
    expect(classifyNexusloomUrl("http://localhost:8910")).toBe("local");
    expect(classifyNexusloomUrl("http://10.0.0.2:8910")).toBe("private");
    expect(classifyNexusloomUrl("http://192.168.1.10:8910")).toBe("private");
    expect(classifyNexusloomUrl("http://172.16.0.2:8910")).toBe("private");
    expect(classifyNexusloomUrl("http://nexusloom-admin:8910")).toBe("private");
    expect(classifyNexusloomUrl("https://sidecar.example.com:8910")).toBe("public");
    expect(classifyNexusloomUrl("http://169.254.169.254/latest")).toBe("invalid");
    expect(classifyNexusloomUrl("http://user:pass@10.0.0.1:8910")).toBe("invalid");
    expect(classifyNexusloomUrl("not-a-url")).toBe("invalid");
  });

  it("local/private 形态接受对应 URL，public 必须 https", () => {
    expect(assertNexusloomUrl("http://127.0.0.1:8910", "local")).toBe("http://127.0.0.1:8910");
    expect(assertNexusloomUrl("http://nexusloom-admin:8910", "private")).toBe(
      "http://nexusloom-admin:8910",
    );
    expect(() => assertNexusloomUrl("http://10.0.0.1:8910", "local")).toThrow();
    expect(() => assertNexusloomUrl("http://sidecar.example.com", "public")).toThrow(/https/);
  });

  it("完整 local 配置通过", () => {
    const result = validateNexusloomConfig(baseEnv());
    expect(result.ok).toBe(true);
    expect(result.mode).toBe("local");
    expect(result.deliveryEnabled).toBe(true);
    expect(result.dailyReportEnabled).toBe(false);
    expect(result.errors).toEqual([]);
  });

  it("缺少交付密钥时返回可操作错误", () => {
    const result = validateNexusloomConfig(baseEnv({ NEXUSLOOM_API_KEY: "" }));
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.code === "missing-delivery-key")).toBe(true);
  });

  it("public 形态要求 https、Webhook 密钥与应用 URL", () => {
    const result = validateNexusloomConfig(
      baseEnv({
        NEXUSLOOM_URL: "http://sidecar.example.com",
        NEXUSLOOM_DEPLOYMENT_MODE: "public",
      }),
    );
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.code === "invalid-delivery-url")).toBe(true);

    const missing = validateNexusloomConfig(
      baseEnv({
        NEXUSLOOM_URL: "https://sidecar.example.com",
        NEXUSLOOM_DEPLOYMENT_MODE: "public",
        DELIVERABLE_WEBHOOK_SECRET: "",
        NEXT_PUBLIC_APP_URL: "",
      }),
    );
    expect(missing.ok).toBe(false);
    expect(missing.errors.some((e) => e.code === "missing-webhook-secret")).toBe(true);
    expect(missing.errors.some((e) => e.code === "missing-app-url")).toBe(true);
  });

  it("同一 sidecar 的两个调用密钥不一致时报错", () => {
    const result = validateNexusloomConfig(
      baseEnv({
        LOOM_RUNTIME_URL: "http://127.0.0.1:8910",
        LOOM_RUNTIME_API_KEY: OTHER_KEY,
        NEXUSLOOM_DEPLOYMENT_MODE: "local",
      }),
    );
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.code === "sidecar-key-mismatch")).toBe(true);
  });

  it("Webhook 密钥与调用密钥复用时报错", () => {
    const result = validateNexusloomConfig(baseEnv({ DELIVERABLE_WEBHOOK_SECRET: KEY }));
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.code === "secret-reuse")).toBe(true);
  });

  it("日报运行时只接受公网地址", () => {
    const result = validateNexusloomConfig(baseEnv({ LOOM_RUNTIME_URL: "http://10.0.0.1:8910" }));
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.code === "invalid-runtime-url")).toBe(true);
  });

  it("生产环境禁止 insecure dev 开关", () => {
    const result = validateNexusloomConfig(
      baseEnv({
        NODE_ENV: "production",
        DELIVERABLE_WEBHOOK_ALLOW_INSECURE_DEV: "true",
      }),
    );
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.code === "insecure-dev-in-production")).toBe(true);
  });
});
