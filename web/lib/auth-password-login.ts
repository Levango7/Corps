import type { NextRequest } from "next/server";
import { auth, runWithAuthOp } from "@/lib/auth";
import { trackServerEvent } from "@/lib/analytics-server";
import { prisma } from "@/lib/prisma";
import { signAccessToken } from "@/lib/jwt";
import { apiMsg } from "@/lib/api-messages";

/**
 * 邮箱 + 密码登录的共享实现。
 *
 * 登录路由与演示入口（/api/v1/auth/demo）需要完全一致的会话行为：
 * Better Auth 会话 cookie + 本仓签发的 access_token（绑定主工作区）、
 * lastLoginAt 更新与 login_success 埋点。两边各写一份必然漂移，故抽到这里；
 * 路由只负责入参校验与响应形态（JSON / 303 重定向）。
 */

export interface LoginWorkspace {
  id: string;
  name: string;
  slug: string;
  role: string;
}

export interface PasswordLoginSuccess {
  ok: true;
  userId: string;
  user: { id: string; email: string; name: string | null };
  workspaces: LoginWorkspace[];
  primary: LoginWorkspace | null;
  /** 需要原样 append 到响应的 set-cookie 值（顺序：access_token → BA 会话）。 */
  cookies: string[];
}

export interface PasswordLoginFailure {
  ok: false;
  status: number;
  message: string;
}

export type PasswordLoginOutcome = PasswordLoginSuccess | PasswordLoginFailure;

export async function signInWithPassword(
  req: NextRequest,
  input: { email: string; password: string; wid?: string },
): Promise<PasswordLoginOutcome> {
  const baRes = await auth.api.signInEmail({
    body: { email: input.email, password: input.password },
    headers: req.headers,
    asResponse: true,
  });
  if (!baRes.ok) {
    const err = await baRes.json().catch(() => ({}));
    // 邮箱未验证（2026-10-08 起可开启 REQUIRE_EMAIL_VERIFICATION）：BA 返回
    // 403 + "Email not verified" 一类文案，统一映射成双语提示，引导先验证再登录
    const unverified =
      baRes.status === 403 &&
      (/verif/i.test(String(err?.message ?? "")) ||
        String(err?.code ?? "")
          .toUpperCase()
          .includes("VERIF"));
    return {
      ok: false,
      status: baRes.status,
      message: unverified
        ? apiMsg(req, "emailNotVerified")
        : err?.message || apiMsg(req, "invalidCredentials"),
    };
  }
  const baBody = await baRes.json();
  const baUser = baBody.user;
  if (!baUser?.id) {
    return { ok: false, status: 401, message: apiMsg(req, "invalidCredentials") };
  }

  // 解析工作区列表（含角色）。走 RLS 事务：members 表若启用行级安全，
  // 依赖策略中的 app.auth_op='login' 逃生口（按 user_id 放行）。
  const members = await runWithAuthOp(
    "login",
    (tx) =>
      tx.member.findMany({
        where: { userId: baUser.id },
        include: { workspace: true },
        // 显式按加入时间排序：登录与根路径都取「第一个工作区」，不能依赖数据库
        // 返回顺序（同一用户属于多个工作区时，绑定结果必须稳定）。
        orderBy: { joinedAt: "asc" },
      }),
    baUser.id,
  );
  const workspaces: LoginWorkspace[] = members.map((m) => ({
    id: m.workspaceId,
    name: m.workspace.name,
    slug: m.workspace.slug,
    role: m.role,
  }));

  // 指定了 wid 时校验成员资格并绑定该工作区；否则默认第一个（存量行为）
  let primary = workspaces[0] ?? null;
  if (input.wid) {
    const selected = workspaces.find((w) => w.id === input.wid);
    if (!selected) {
      return { ok: false, status: 403, message: apiMsg(req, "notMemberOfWorkspace") };
    }
    primary = selected;
  }
  const accessToken = await signAccessToken({
    sub: baUser.id,
    wid: primary?.id || "",
    role: primary?.role || "member",
  });

  await prisma.user.update({ where: { id: baUser.id }, data: { lastLoginAt: new Date() } });

  // P2 数据埋点：login_success 事件（不阻塞主流程，失败静默）
  await trackServerEvent({
    userId: baUser.id,
    workspaceId: primary?.id ?? null,
    name: "login_success",
    props: { workspaceCount: workspaces.length },
  });

  // 统一通过原始 set-cookie 头下发（先 access_token 再透传 Better Auth 会话 cookie）。
  // 不能混用 response.cookies.set()——会覆盖手工 append 的 BA 会话 cookie，
  // 导致 refresh 无法读取会话。
  const secureAttr = process.env.NODE_ENV === "production" ? "; Secure" : "";
  const cookies = [
    `access_token=${accessToken}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 15}${secureAttr}`,
  ];
  baRes.headers.getSetCookie?.().forEach((c) => cookies.push(c));
  return {
    ok: true,
    userId: baUser.id,
    user: { id: baUser.id, email: baUser.email, name: baUser.name ?? null },
    workspaces,
    primary,
    cookies,
  };
}
