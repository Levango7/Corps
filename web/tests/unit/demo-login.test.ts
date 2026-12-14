// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 演示登录开关策略（lib/auth/demo.ts）。
 *
 * 生产默认 fail-closed：没显式开启 + 没凭据时必须关闭，避免公开写入面。
 */

beforeEach(() => {
  vi.unstubAllEnvs();
});

describe("isDemoLoginEnabled", () => {
  it("生产环境未显式开启时关闭（即使凭据齐全）", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DEMO_EMAIL", "demo@example.com");
    vi.stubEnv("DEMO_PASSWORD", "secret");
    const mod = await import("@/lib/auth-demo");
    expect(mod.isDemoLoginEnabled()).toBe(false);
  });

  it("显式 true 且凭据齐全时开启（生产也允许）", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DEMO_LOGIN_ENABLED", "true");
    vi.stubEnv("DEMO_EMAIL", "demo@example.com");
    vi.stubEnv("DEMO_PASSWORD", "secret");
    const mod = await import("@/lib/auth-demo");
    expect(mod.isDemoLoginEnabled()).toBe(true);
  });

  it("显式 false 即使凭据齐全也关闭", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("DEMO_LOGIN_ENABLED", "false");
    vi.stubEnv("DEMO_EMAIL", "demo@example.com");
    vi.stubEnv("DEMO_PASSWORD", "secret");
    const mod = await import("@/lib/auth-demo");
    expect(mod.isDemoLoginEnabled()).toBe(false);
  });

  it("非生产环境：凭据齐全才开启；缺凭据关闭", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("DEMO_EMAIL", "demo@example.com");
    vi.stubEnv("DEMO_PASSWORD", "");
    const mod = await import("@/lib/auth-demo");
    expect(mod.isDemoLoginEnabled()).toBe(false);

    vi.stubEnv("DEMO_PASSWORD", "secret");
    expect(mod.isDemoLoginEnabled()).toBe(true);
  });
});
