// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  signInEmail: vi.fn(),
  runWithAuthOp: vi.fn(),
  updateUser: vi.fn(),
  track: vi.fn(),
  sign: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  auth: { api: { signInEmail: mocks.signInEmail } },
  runWithAuthOp: mocks.runWithAuthOp,
}));
vi.mock("@/lib/analytics-server", () => ({ trackServerEvent: mocks.track }));
vi.mock("@/lib/prisma", () => ({ prisma: { user: { update: mocks.updateUser } } }));
vi.mock("@/lib/jwt", () => ({ signAccessToken: mocks.sign }));
vi.mock("@/lib/api-messages", () => ({ apiMsg: (_req: unknown, key: string) => key }));

import { signInWithPassword } from "@/lib/auth-password-login";

const req = { headers: new Headers() } as never;

/** 测试用占位凭据（不是真实账号/密钥）。 */
function credentials(wid?: string) {
  const base = Object.fromEntries([
    ["email", "demo@example.test"],
    ["password", "placeholder-not-a-real-secret"],
  ]);
  return (wid ? { ...base, wid } : base) as { email: string; password: string; wid?: string };
}

function baOk(user: { id: string; email: string; name: string | null } | null) {
  return {
    ok: true,
    status: 200,
    json: async () => ({ user }),
    headers: { getSetCookie: () => ["better-auth.session_token=abc; Path=/; HttpOnly"] },
  };
}

function baError(status: number, body: Record<string, unknown> = {}) {
  return {
    ok: false,
    status,
    json: async () => body,
    headers: { getSetCookie: () => [] },
  };
}

function member(workspaceId: string, role = "member") {
  return {
    workspaceId,
    role,
    workspace: { name: `WS ${workspaceId}`, slug: workspaceId },
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  mocks.signInEmail.mockResolvedValue(
    baOk({ id: "user-1", email: "demo@example.test", name: "Demo" }),
  );
  mocks.runWithAuthOp.mockResolvedValue([member("ws-1", "owner"), member("ws-2")]);
  mocks.updateUser.mockResolvedValue({ id: "user-1" });
  mocks.track.mockResolvedValue(undefined);
  mocks.sign.mockResolvedValue("jwt-token-1");
});

describe("signInWithPassword（登录与演示共用）", () => {
  it("成功时返回主工作区、access_token 与 BA 会话 cookie，并更新登录时间/埋点", async () => {
    const outcome = await signInWithPassword(req, credentials());

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.primary?.id).toBe("ws-1");
    expect(outcome.workspaces).toHaveLength(2);
    expect(outcome.cookies[0]).toContain("access_token=jwt-token-1");
    expect(outcome.cookies[1]).toContain("better-auth.session_token=abc");
    expect(mocks.sign).toHaveBeenCalledWith({ sub: "user-1", wid: "ws-1", role: "owner" });
    expect(mocks.updateUser).toHaveBeenCalledWith({
      where: { id: "user-1" },
      data: { lastLoginAt: expect.any(Date) },
    });
    expect(mocks.track).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user-1", workspaceId: "ws-1", name: "login_success" }),
    );
    // 显式按 joinedAt 排序，避免依赖数据库返回顺序
    expect(mocks.runWithAuthOp).toHaveBeenCalledWith("login", expect.any(Function), "user-1");
  });

  it("指定 wid 时绑定该工作区；非成员返回 403 且不签发 token", async () => {
    const selected = await signInWithPassword(req, credentials("ws-2"));
    expect(selected.ok).toBe(true);
    if (selected.ok) {
      expect(selected.primary?.id).toBe("ws-2");
      expect(selected.primary?.role).toBe("member");
    }

    const denied = await signInWithPassword(req, credentials("ws-9"));
    expect(denied).toEqual({ ok: false, status: 403, message: "notMemberOfWorkspace" });
    expect(mocks.sign).toHaveBeenCalledTimes(1);
  });

  it("凭据错误时透传 BA 状态与文案，不解析工作区", async () => {
    mocks.signInEmail.mockResolvedValue(baError(401, { message: "invalid credentials" }));
    const outcome = await signInWithPassword(req, credentials());

    expect(outcome).toEqual({ ok: false, status: 401, message: "invalid credentials" });
    expect(mocks.runWithAuthOp).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
  });

  it("邮箱未验证的 403 映射为 emailNotVerified", async () => {
    mocks.signInEmail.mockResolvedValue(baError(403, { message: "Email not verified" }));
    const outcome = await signInWithPassword(req, credentials());
    expect(outcome).toEqual({ ok: false, status: 403, message: "emailNotVerified" });
  });

  it("BA 返回 ok 但没有 user 时按无效凭据处理", async () => {
    mocks.signInEmail.mockResolvedValue(baOk(null));
    const outcome = await signInWithPassword(req, credentials());
    expect(outcome).toEqual({ ok: false, status: 401, message: "invalidCredentials" });
  });

  it("生产环境 access_token cookie 带 Secure", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const outcome = await signInWithPassword(req, credentials());
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.cookies[0]).toContain("; Secure");
  });
});
