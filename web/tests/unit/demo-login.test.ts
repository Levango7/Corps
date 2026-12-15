// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 演示登录开关策略（lib/auth-demo.ts）。
 *
 * 2026-12-14 安全审查后：所有环境都必须显式 opt-in，且凭据 + DEMO_WORKSPACE_ID
 * 三者齐全才开放；任一环境变量缺失都 fail-closed。
 */

const WID = "00000000-0000-4000-8000-000000000001";

beforeEach(() => {
  vi.unstubAllEnvs();
});

function stubCompleteConfig() {
  vi.stubEnv("DEMO_LOGIN_ENABLED", "true");
  vi.stubEnv("DEMO_EMAIL", "demo@example.com");
  vi.stubEnv("DEMO_PASSWORD", "placeholder-not-a-real-secret");
  vi.stubEnv("DEMO_WORKSPACE_ID", WID);
}

describe("isDemoLoginEnabled", () => {
  it("生产环境未显式开启时关闭（即使凭据与工作区齐全）", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DEMO_EMAIL", "demo@example.com");
    vi.stubEnv("DEMO_PASSWORD", "placeholder-not-a-real-secret");
    vi.stubEnv("DEMO_WORKSPACE_ID", WID);
    const mod = await import("@/lib/auth-demo");
    expect(mod.isDemoLoginEnabled()).toBe(false);
  });

  it("非生产环境同样必须显式 true（不再默认开启）", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("DEMO_EMAIL", "demo@example.com");
    vi.stubEnv("DEMO_PASSWORD", "placeholder-not-a-real-secret");
    vi.stubEnv("DEMO_WORKSPACE_ID", WID);
    const mod = await import("@/lib/auth-demo");
    expect(mod.isDemoLoginEnabled()).toBe(false);
  });

  it("显式 true 且凭据与工作区齐全时开启（生产也允许）", async () => {
    vi.stubEnv("NODE_ENV", "production");
    stubCompleteConfig();
    const mod = await import("@/lib/auth-demo");
    expect(mod.isDemoLoginEnabled()).toBe(true);
  });

  it("显式 false 即使配置齐全也关闭", async () => {
    stubCompleteConfig();
    vi.stubEnv("DEMO_LOGIN_ENABLED", "false");
    const mod = await import("@/lib/auth-demo");
    expect(mod.isDemoLoginEnabled()).toBe(false);
  });

  it("缺凭据或缺工作区都关闭", async () => {
    stubCompleteConfig();
    vi.stubEnv("DEMO_PASSWORD", "");
    const mod = await import("@/lib/auth-demo");
    expect(mod.isDemoLoginEnabled()).toBe(false);

    stubCompleteConfig();
    vi.stubEnv("DEMO_WORKSPACE_ID", "");
    expect(mod.isDemoLoginEnabled()).toBe(false);
  });

  it("DEMO_WORKSPACE_ID 非 UUID 时关闭（防止误填路径/名称）", async () => {
    stubCompleteConfig();
    vi.stubEnv("DEMO_WORKSPACE_ID", "demo");
    const mod = await import("@/lib/auth-demo");
    expect(mod.isDemoLoginEnabled()).toBe(false);
    expect(mod.demoWorkspaceId()).toBeNull();
  });
});
