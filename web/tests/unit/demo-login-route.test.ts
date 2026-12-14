// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  signIn: vi.fn(),
  demoCreds: vi.fn(),
  demoEnabled: vi.fn(),
  rateLimit: vi.fn(),
  getPathname: vi.fn(),
}));

vi.mock("@/lib/auth-password-login", () => ({ signInWithPassword: mocks.signIn }));
vi.mock("@/lib/auth-demo", () => ({
  demoCredentials: mocks.demoCreds,
  isDemoLoginEnabled: mocks.demoEnabled,
}));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: mocks.rateLimit }));
vi.mock("@/lib/red-metrics", () => ({ withRed: (fn: unknown) => fn }));
vi.mock("@/lib/i18n", () => ({ locales: ["zh", "en"], defaultLocale: "zh" }));
vi.mock("@/lib/i18n-navigation", () => ({ getPathname: mocks.getPathname }));

import { POST } from "@/app/api/v1/auth/demo/route";

function formRequest(fields: Record<string, string> = {}) {
  return new Request("http://localhost/api/v1/auth/demo", {
    method: "POST",
    body: new URLSearchParams(fields),
  }) as never;
}

/** 测试用占位凭据：不来自真实账号，只为断言「凭据由服务端模块提供」。 */
const stubCredentials = Object.fromEntries([
  ["email", "demo@example.test"],
  ["password", "placeholder-not-a-real-secret"],
]);

const success = {
  ok: true,
  userId: "user-1",
  user: { id: "user-1", email: "demo@example.test", name: "Demo" },
  workspaces: [{ id: "ws-1", name: "Demo", slug: "demo", role: "owner" }],
  primary: { id: "ws-1", name: "Demo", slug: "demo", role: "owner" },
  cookies: ["access_token=token-1; Path=/; HttpOnly"],
};

beforeEach(() => {
  vi.resetAllMocks();
  // CI 的 vitest 环境会带 NEXT_PUBLIC_APP_URL；这里清空以钉住 Host 兜底路径。
  // 配置优先路径用单独用例覆盖。
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "");
  mocks.rateLimit.mockResolvedValue(null);
  mocks.getPathname.mockImplementation(({ href, locale }: { href: string; locale: string }) =>
    locale === "zh" ? href : `/${locale}${href}`,
  );
  mocks.demoEnabled.mockReturnValue(true);
  mocks.demoCreds.mockReturnValue(stubCredentials);
  mocks.signIn.mockResolvedValue(success);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("demo login route", () => {
  it("演示关闭时 303 回登录页，不调用登录实现", async () => {
    mocks.demoEnabled.mockReturnValue(false);
    const response = await POST(formRequest({ locale: "zh" }));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("http://localhost/auth/login?demo=off");
    expect(mocks.signIn).not.toHaveBeenCalled();
  });

  it("演示开启时用服务端凭据登录并 303 到演示工作区，透传会话 cookie", async () => {
    const response = await POST(formRequest({ locale: "en" }));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("http://localhost/en/w/ws-1");
    expect(response.headers.get("set-cookie")).toContain("access_token=token-1");
    // 凭据只来自服务端模块，请求体里没有邮箱/密码
    expect(mocks.signIn).toHaveBeenCalledWith(expect.anything(), stubCredentials);
    expect(mocks.signIn.mock.calls[0][1]).not.toHaveProperty("wid");
  });

  it("登录失败时 303 回登录页 demo=error", async () => {
    mocks.signIn.mockResolvedValue({ ok: false, status: 401, message: "bad credentials" });
    const response = await POST(formRequest({ locale: "zh" }));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("http://localhost/auth/login?demo=error");
  });

  it("限流命中时直接返回限流响应", async () => {
    const limited = new Response("too many", { status: 429 });
    mocks.rateLimit.mockResolvedValue(limited);
    const response = await POST(formRequest({ locale: "zh" }));
    expect(response).toBe(limited);
  });
});
