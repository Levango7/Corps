// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  signIn: vi.fn(),
  demoCreds: vi.fn(),
  demoWs: vi.fn(),
  demoEnabled: vi.fn(),
  rateLimit: vi.fn(),
  getPathname: vi.fn(),
}));

vi.mock("@/lib/auth-password-login", () => ({ signInWithPassword: mocks.signIn }));
vi.mock("@/lib/auth-demo", () => ({
  demoCredentials: mocks.demoCreds,
  demoWorkspaceId: mocks.demoWs,
  isDemoLoginEnabled: mocks.demoEnabled,
}));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: mocks.rateLimit }));
vi.mock("@/lib/red-metrics", () => ({ withRed: (fn: unknown) => fn }));
vi.mock("@/lib/i18n", () => ({ locales: ["zh", "en"], defaultLocale: "zh" }));
vi.mock("@/lib/i18n-navigation", () => ({ getPathname: mocks.getPathname }));

import { POST } from "@/app/api/v1/auth/demo/route";

function formRequest(fields: Record<string, string> = {}, headers: Record<string, string> = {}) {
  return new Request("http://localhost/api/v1/auth/demo", {
    method: "POST",
    body: new URLSearchParams(fields),
    headers,
  }) as never;
}

/** 测试用占位凭据：不来自真实账号，只为断言「凭据由服务端模块提供」。 */
const stubCredentials = Object.fromEntries([
  ["email", "demo@example.test"],
  ["password", "placeholder-not-a-real-secret"],
]);

const demoWorkspace = { id: "ws-1", name: "Demo", slug: "demo", role: "owner" };
const success = {
  ok: true,
  userId: "user-1",
  user: { id: "user-1", email: "demo@example.test", name: "Demo" },
  workspaces: [demoWorkspace],
  primary: demoWorkspace,
  cookies: ["access_token=token-1; Path=/; HttpOnly"],
};

beforeEach(() => {
  vi.resetAllMocks();
  // CI 的 vitest 环境会带 NEXT_PUBLIC_APP_URL；这里清空以钉住「无可信 origin → 相对
  // Location」路径。配置优先路径用单独用例覆盖。
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "");
  mocks.rateLimit.mockResolvedValue(null);
  mocks.getPathname.mockImplementation(({ href, locale }: { href: string; locale: string }) =>
    locale === "zh" ? href : `/${locale}${href}`,
  );
  mocks.demoEnabled.mockReturnValue(true);
  mocks.demoCreds.mockReturnValue(stubCredentials);
  mocks.demoWs.mockReturnValue("ws-1");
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
    expect(response.headers.get("location")).toBe("/auth/login?demo=off");
    expect(mocks.signIn).not.toHaveBeenCalled();
  });

  it("演示开启时用服务端凭据登录并 303 到 DEMO_WORKSPACE_ID，透传会话 cookie", async () => {
    const response = await POST(formRequest({ locale: "en" }));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/en/w/ws-1");
    expect(response.headers.get("set-cookie")).toContain("access_token=token-1");
    expect(mocks.signIn).toHaveBeenCalledWith(expect.anything(), stubCredentials);
    expect(mocks.signIn.mock.calls[0][1]).not.toHaveProperty("wid");
  });

  it("配置了 NEXT_PUBLIC_APP_URL 时用其 origin 生成绝对 Location", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com/");
    const response = await POST(formRequest({ locale: "zh" }));
    expect(response.headers.get("location")).toBe("https://app.example.com/w/ws-1");
  });

  it("登录失败时 303 回登录页 demo=error", async () => {
    mocks.signIn.mockResolvedValue({ ok: false, status: 401, message: "bad credentials" });
    const response = await POST(formRequest({ locale: "zh" }));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/auth/login?demo=error");
  });

  it("演示账号不在目标工作区（或主工作区不匹配）时拒绝，不签发 cookie", async () => {
    mocks.signIn.mockResolvedValue({
      ...success,
      primary: { ...demoWorkspace, id: "ws-real" },
      workspaces: [{ ...demoWorkspace, id: "ws-real" }],
    });
    const response = await POST(formRequest({ locale: "zh" }));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/auth/login?demo=error");
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("演示账号还属于其他工作区时拒绝（防止误配真实员工账号泄权）", async () => {
    mocks.signIn.mockResolvedValue({
      ...success,
      workspaces: [demoWorkspace, { id: "ws-real", name: "Real", slug: "real", role: "owner" }],
    });
    const response = await POST(formRequest({ locale: "zh" }));
    expect(response.headers.get("location")).toBe("/auth/login?demo=error");
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("跨站表单（Sec-Fetch-Site: cross-site）直接 403，不解析/登录", async () => {
    const response = await POST(formRequest({ locale: "zh" }, { "sec-fetch-site": "cross-site" }));
    expect(response.status).toBe(403);
    expect(mocks.signIn).not.toHaveBeenCalled();
  });

  it("不可信的 x-forwarded-proto 不会把重定向带到外部域", async () => {
    const response = await POST(
      formRequest({ locale: "zh" }, { "x-forwarded-proto": "https://evil.example" }),
    );
    // 无可信 host 时回退相对 Location；恶意 proto 被丢弃
    expect(response.headers.get("location")).toBe("/w/ws-1");
    expect(response.headers.get("location")).not.toContain("evil.example");
  });

  it("限流命中时直接返回限流响应", async () => {
    const limited = new Response("too many", { status: 429 });
    mocks.rateLimit.mockResolvedValue(limited);
    const response = await POST(formRequest({ locale: "zh" }));
    expect(response).toBe(limited);
  });
});
