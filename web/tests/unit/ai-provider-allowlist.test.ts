// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

/**
 * G3 / 2B 模型适配层白名单（AI_PROVIDER_ALLOWLIST）—— T1–T10 单测口径。
 *
 * 规格：docs/private-delivery/W3-模型适配层规格-G3-20261231.md（表 7）。
 * 关键约束：
 *  - 未设置/空白 AI_PROVIDER_ALLOWLIST → 内置默认规则（官方四个默认模型），行为不变；
 *  - 非空即整体替换内置规则；非法 JSON / 未知字段 / 空 models / 裸 "*" → deny-all 且模块加载不抛错；
 *  - 主槽位被拒时直接走备槽位，绝不「先调主槽位失败再切备」；
 *  - 备槽位未被允许时不得调用 fallbackCall；
 *  - 拒绝日志只含 { slot, host, modelId, reason }，不含 key / 提示词。
 */

const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: log }));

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
// shared.ts 的传递依赖：与本测试无关，mock 成最小替身避免加载 auth / prisma
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession: vi.fn() } }, authenticate: vi.fn() }));
vi.mock("@/lib/api-messages", () => ({ apiMsg: () => "msg" }));
vi.mock("@/lib/ai/usage-limit", () => ({
  AiQuotaExceededError: class AiQuotaExceededError extends Error {},
}));

const ENV_KEYS = [
  "AI_PROVIDER_ALLOWLIST",
  "DEEPSEEK_API_KEY",
  "OPENAI_API_KEY",
  "DEEPSEEK_BASE_URL",
  "OPENAI_BASE_URL",
  "DEEPSEEK_CHAT_MODEL",
  "DEEPSEEK_REASONER_MODEL",
  "OPENAI_CHAT_MODEL",
  "OPENAI_REASONER_MODEL",
] as const;
const savedEnv: Record<string, string | undefined> = {};

/**
 * 清空相关 env（防宿主/CI 残留），写入本用例 env 后重新加载模块（deepseek.ts 的模型名是模块加载常量）。
 */
async function loadModules(env: Record<string, string> = {}) {
  for (const key of ENV_KEYS) delete process.env[key];
  for (const [key, value] of Object.entries(env)) process.env[key] = value;
  vi.resetModules();
  const allow = await import("@/lib/ai/provider-allowlist");
  const ds = await import("@/lib/ai/deepseek");
  const shared = await import("@/lib/ai/shared");
  return { allow, ds, shared };
}

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  log.info.mockClear();
  log.warn.mockClear();
  log.error.mockClear();
  capture.defaultCalls.length = 0;
  capture.chatCalls.length = 0;
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  vi.unstubAllGlobals();
});

describe("AI_PROVIDER_ALLOWLIST（G3）", () => {
  it("T1 默认双槽位行为不变（不设 AI_PROVIDER_ALLOWLIST）", async () => {
    const { allow, ds, shared } = await loadModules({ DEEPSEEK_API_KEY: "sk-ds" });

    expect(allow.checkProviderAllowed("deepseek", "chat").allowed).toBe(true);
    expect(allow.checkProviderAllowed("deepseek", "reasoner").allowed).toBe(true);
    expect(allow.checkProviderAllowed("openai", "chat").allowed).toBe(true);
    expect(allow.checkProviderAllowed("openai", "reasoner").allowed).toBe(true);
    expect(ds.getDefaultModel()?.modelId).toBe("deepseek-chat");
    expect(ds.getReasonerModel()?.modelId).toBe("deepseek-reasoner");
    expect(shared.isAiConfigured()).toBe(true);

    // 放行路径 info 只记一次（重复判定不刷日志）
    const allowlistInfos = log.info.mock.calls.filter((c) =>
      String(c[0]).includes("[ai-allowlist]"),
    );
    expect(allowlistInfos).toHaveLength(1);

    // 主备都配置且都放行：主失败仍切备
    process.env.OPENAI_API_KEY = "sk-oa";
    expect(shared.isAiConfigured()).toBe(true);
    const fb = await ds.withFallback(
      () => Promise.reject(new Error("primary down")),
      () => Promise.resolve("fallback-ok"),
      "t1",
      "chat",
    );
    expect(fb).toBe("fallback-ok");
  });

  it("T2 allowlist 命中（精确）：自定义 host + 模型放行", async () => {
    const { allow, ds } = await loadModules({
      DEEPSEEK_API_KEY: "sk-ds",
      DEEPSEEK_BASE_URL: "https://gateway.example/v1",
      DEEPSEEK_CHAT_MODEL: "qwen-plus",
      AI_PROVIDER_ALLOWLIST: JSON.stringify([{ host: "gateway.example", models: ["qwen-plus"] }]),
    });

    const decision = allow.checkProviderAllowed("deepseek", "chat");
    expect(decision.allowed).toBe(true);
    if (decision.allowed) expect(decision.rule.host).toBe("gateway.example");
    expect(ds.getDefaultModel()?.modelId).toBe("qwen-plus");
  });

  it("T3 allowlist 命中：前缀 qwen-*、host 大小写不敏感、端口/路径不影响 host 匹配", async () => {
    const { allow } = await loadModules({
      DEEPSEEK_API_KEY: "sk-ds",
      DEEPSEEK_BASE_URL: "https://GATEWAY.example:8443/custom/v1",
      DEEPSEEK_CHAT_MODEL: "qwen-plus",
      AI_PROVIDER_ALLOWLIST: JSON.stringify([{ host: "Gateway.Example", models: ["qwen-*"] }]),
    });

    expect(allow.checkProviderAllowed("deepseek", "chat").allowed).toBe(true);
    expect(allow.checkProviderAllowed("deepseek", "reasoner").allowed).toBe(false);
  });

  it("T4 allowlist 未命中 host：拒绝、不返回模型、若只有该槽位配 key 则 isAiConfigured=false 且不发请求", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const { allow, ds, shared } = await loadModules({
      DEEPSEEK_API_KEY: "sk-ds",
      DEEPSEEK_BASE_URL: "https://evil.example/v1",
    });

    expect(allow.checkProviderAllowed("deepseek", "chat")).toEqual({
      allowed: false,
      reason: "host-not-allowed",
    });
    expect(ds.getDefaultModel()).toBeNull();
    expect(() => ds.requireDefaultModel()).toThrow(allow.AiProviderNotAllowedError);
    try {
      ds.requireDefaultModel();
      expect.unreachable("requireDefaultModel 应当抛错");
    } catch (error) {
      expect(error).toBeInstanceOf(allow.AiProviderNotAllowedError);
      const err = error as InstanceType<typeof allow.AiProviderNotAllowedError>;
      expect(err.code).toBe("AI_PROVIDER_NOT_ALLOWED");
      expect(err.slot).toBe("deepseek");
      expect(err.host).toBe("evil.example");
      expect(err.modelId).toBe("deepseek-chat");
      expect(err.reason).toBe("host-not-allowed");
    }
    expect(shared.isAiConfigured()).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("T5 allowlist 未命中模型：host 命中但模型不在 models 内 → model-not-allowed；另一档位独立判定", async () => {
    const { allow } = await loadModules({
      DEEPSEEK_API_KEY: "sk-ds",
      DEEPSEEK_CHAT_MODEL: "unknown-model",
    });

    expect(allow.checkProviderAllowed("deepseek", "chat")).toEqual({
      allowed: false,
      reason: "model-not-allowed",
    });
    expect(allow.checkProviderAllowed("deepseek", "reasoner").allowed).toBe(true);
  });

  it.each([
    ["非 JSON", "not-json"],
    ["非数组", JSON.stringify({ host: "api.deepseek.com", models: ["deepseek-chat"] })],
    [
      "未知字段 protocol",
      JSON.stringify([
        { host: "api.deepseek.com", models: ["deepseek-chat"], protocol: "anthropic" },
      ]),
    ],
    ["空 models", JSON.stringify([{ host: "api.deepseek.com", models: [] }])],
    ["裸 *", JSON.stringify([{ host: "api.deepseek.com", models: ["*"] }])],
    ["中间 *", JSON.stringify([{ host: "api.deepseek.com", models: ["deep*seek"] }])],
    [
      "host 带协议",
      JSON.stringify([{ host: "https://api.deepseek.com", models: ["deepseek-chat"] }]),
    ],
  ])("T6 非法 allowlist（%s）→ invalid-allowlist、deny-all 且模块加载不抛", async (_label, raw) => {
    const { allow, ds, shared } = await loadModules({
      DEEPSEEK_API_KEY: "sk-ds",
      AI_PROVIDER_ALLOWLIST: raw,
    });

    expect(allow.checkProviderAllowed("deepseek", "chat")).toEqual({
      allowed: false,
      reason: "invalid-allowlist",
    });
    expect(ds.getDefaultModel()).toBeNull();
    expect(shared.isAiConfigured()).toBe(false);
    expect(log.error).toHaveBeenCalled();
  });

  it("T6 [] 是合法 JSON 数组但允许集为空 → deny-all（host-not-allowed）", async () => {
    const { allow, shared } = await loadModules({
      DEEPSEEK_API_KEY: "sk-ds",
      AI_PROVIDER_ALLOWLIST: "[]",
    });

    expect(allow.checkProviderAllowed("deepseek", "chat")).toEqual({
      allowed: false,
      reason: "host-not-allowed",
    });
    expect(shared.isAiConfigured()).toBe(false);
  });

  it("T7 env 空串语义：key 空=未配置；model 空回落默认；baseURL 空回落官方；allowlist 空白=内置规则", async () => {
    const { allow, ds, shared } = await loadModules({
      DEEPSEEK_API_KEY: "sk-ds",
      DEEPSEEK_BASE_URL: "",
      DEEPSEEK_CHAT_MODEL: "",
      AI_PROVIDER_ALLOWLIST: "   ",
    });

    expect(ds.getDefaultModel()?.modelId).toBe("deepseek-chat");
    expect(allow.checkProviderAllowed("deepseek", "chat").allowed).toBe(true);

    process.env.DEEPSEEK_API_KEY = "";
    process.env.OPENAI_API_KEY = "";
    expect(ds.isDeepSeekConfigured()).toBe(false);
    expect(shared.isAiConfigured()).toBe(false);
  });

  it("T7 模板静态断言：OPENAI_BASE_URL 为非空字面值，AI_PROVIDER_ALLOWLIST 已登记", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const repoRoot = join(here, "..", "..", "..");
    for (const rel of [".env.example", "deploy/.env.prod.example"]) {
      const text = readFileSync(join(repoRoot, rel), "utf8");
      expect(text, `${rel}: OPENAI_BASE_URL 必须是非空字面值`).toMatch(/^OPENAI_BASE_URL=\S+/m);
      expect(text, `${rel}: 缺 AI_PROVIDER_ALLOWLIST 声明`).toMatch(/^AI_PROVIDER_ALLOWLIST=/m);
    }
  });

  it("T8 备槽未放行：主调用失败不切 fallback；callLLMStream 同口径不切", async () => {
    const { ds } = await loadModules({
      DEEPSEEK_API_KEY: "sk-ds",
      OPENAI_API_KEY: "sk-oa",
      OPENAI_BASE_URL: "https://openai.evil.example/v1",
    });

    const fallbackSpy = vi.fn(async () => "fb");
    await expect(
      ds.withFallback(
        async () => {
          throw new Error("primary down");
        },
        fallbackSpy,
        "t8a",
        "chat",
      ),
    ).rejects.toThrow("primary down");
    expect(fallbackSpy).not.toHaveBeenCalled();

    const { callLLMStream } = await import("@/lib/ai/llm-call");
    const runSpy = vi.fn(() => {
      throw new Error("primary boom");
    });
    expect(() => callLLMStream("t8a-stream", { reasoner: false }, runSpy)).toThrow("primary boom");
    expect(runSpy).toHaveBeenCalledTimes(1);
  });

  it("T8 主槽位被拒、备槽位放行：直接使用备槽位模型（不先调主槽位）", async () => {
    const { ds } = await loadModules({
      DEEPSEEK_API_KEY: "sk-ds",
      DEEPSEEK_BASE_URL: "https://evil.example/v1",
      OPENAI_API_KEY: "sk-oa",
    });

    const primary = ds.requireDefaultModel();
    expect(primary.modelId).toBe("gpt-4o-mini");
    const fallbackSpy = vi.fn(async () => "should-not-run");
    const out = await ds.withFallback(async () => primary.modelId, fallbackSpy, "t8b", "chat");
    expect(out).toBe("gpt-4o-mini");
    expect(fallbackSpy).not.toHaveBeenCalled();
  });

  it("T8 推理档位独立判定：chat 拒绝但 reasoner 放行时，requireDefaultModel 走备槽位、requireReasonerModel 用主槽位", async () => {
    const { ds } = await loadModules({
      DEEPSEEK_API_KEY: "sk-ds",
      OPENAI_API_KEY: "sk-oa",
      AI_PROVIDER_ALLOWLIST: JSON.stringify([
        { host: "api.deepseek.com", models: ["deepseek-reasoner"] },
        { host: "api.openai.com", models: ["gpt-4o-mini"] },
      ]),
    });

    expect(ds.requireDefaultModel().modelId).toBe("gpt-4o-mini");
    expect(ds.requireReasonerModel().modelId).toBe("deepseek-reasoner");
  });

  it("T9 env 指定即整体替换：只设 gateway 规则时内置的 api.deepseek.com 被拒", async () => {
    const { allow } = await loadModules({
      DEEPSEEK_API_KEY: "sk-ds",
      DEEPSEEK_BASE_URL: "https://api.deepseek.com/v1",
      AI_PROVIDER_ALLOWLIST: JSON.stringify([{ host: "gateway.example", models: ["qwen-plus"] }]),
    });

    expect(allow.checkProviderAllowed("deepseek", "chat")).toEqual({
      allowed: false,
      reason: "host-not-allowed",
    });
  });

  it("T10 拒绝日志脱敏：含 slot/host/modelId/reason，不含 key 值", async () => {
    const secretKey = "sk-super-secret-key-value";
    const { allow } = await loadModules({
      DEEPSEEK_API_KEY: secretKey,
      AI_PROVIDER_ALLOWLIST: JSON.stringify([
        { host: "api.deepseek.com", models: ["other-model"] },
      ]),
    });

    expect(allow.checkProviderAllowed("deepseek", "chat")).toEqual({
      allowed: false,
      reason: "model-not-allowed",
    });
    const warnCall = log.warn.mock.calls.find((c) => String(c[0]).includes("拒绝模型调用"));
    expect(warnCall).toBeTruthy();
    expect(warnCall?.[1]).toMatchObject({
      slot: "deepseek",
      host: "api.deepseek.com",
      modelId: "deepseek-chat",
      reason: "model-not-allowed",
    });
    const allLogged = JSON.stringify([
      ...log.info.mock.calls,
      ...log.warn.mock.calls,
      ...log.error.mock.calls,
    ]);
    expect(allLogged).not.toContain(secretKey);
  });

  it("getFallbackModel：备槽放行返回备模型；备槽被拒抛 AiProviderNotAllowedError（不调用）", async () => {
    const ok = await loadModules({ DEEPSEEK_API_KEY: "sk-ds", OPENAI_API_KEY: "sk-oa" });
    expect(ok.ds.getFallbackModel(false).modelId).toBe("gpt-4o-mini");

    const denied = await loadModules({
      DEEPSEEK_API_KEY: "sk-ds",
      OPENAI_API_KEY: "sk-oa",
      OPENAI_BASE_URL: "https://openai.evil.example/v1",
    });
    expect(() => denied.ds.getFallbackModel(false)).toThrow(denied.allow.AiProviderNotAllowedError);
  });

  it("invalid-base-url：baseURL 无法解析 → 拒绝并抛 AiProviderNotAllowedError(reason=invalid-base-url)", async () => {
    const { allow, ds } = await loadModules({
      DEEPSEEK_API_KEY: "sk-ds",
      DEEPSEEK_BASE_URL: "not a url",
    });

    expect(allow.checkProviderAllowed("deepseek", "chat")).toEqual({
      allowed: false,
      reason: "invalid-base-url",
    });
    try {
      ds.requireDefaultModel();
      expect.unreachable("requireDefaultModel 应当抛错");
    } catch (error) {
      expect(error).toBeInstanceOf(allow.AiProviderNotAllowedError);
      expect((error as InstanceType<typeof allow.AiProviderNotAllowedError>).reason).toBe(
        "invalid-base-url",
      );
    }
  });

  it("both keys 缺失：requireDefaultModel 仍抛原有泛化 Error（不误报为 allowlist 拒绝）", async () => {
    const { ds, shared } = await loadModules({});
    expect(shared.isAiConfigured()).toBe(false);
    expect(() => ds.requireDefaultModel()).toThrow(/No AI provider configured/);
  });
});
