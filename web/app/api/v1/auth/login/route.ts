import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { apiMsg, apiLocale } from "@/lib/api-messages";
import { zodMessage, zodFieldErrors } from "@/lib/zod-i18n";
import { signInWithPassword } from "@/lib/auth-password-login";

import { checkRateLimit } from "@/lib/rate-limit";
import { withRed } from "@/lib/red-metrics";

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string(),
  // 可选：登录时选择的工作区（多工作区用户切换场景）。access token 的 wid 绑定
  // 到该工作区；缺省取第一个（保持存量行为）。非成员工作区返回 403。
  wid: z.string().uuid().optional(),
});

async function postAuthLogin(req: NextRequest) {
  // 限流：单 IP 每分钟最多 10 次，防撞库 / 暴力破解
  const limited = await checkRateLimit(req, "login", { windowMs: 60_000, max: 10 });
  if (limited) return limited;

  try {
    const body = await req.json();
    const validated = loginSchema.parse(body);

    // 会话签发/工作区解析/埋点集中在 lib/auth/password-login：演示入口复用同一实现。
    const outcome = await signInWithPassword(req, validated);
    if (!outcome.ok) {
      return NextResponse.json(
        { code: outcome.status, message: outcome.message, data: null },
        { status: outcome.status },
      );
    }

    const response = NextResponse.json({
      code: 200,
      data: {
        user: outcome.user,
        workspaces: outcome.workspaces,
      },
    });
    outcome.cookies.forEach((c) => response.headers.append("set-cookie", c));
    return response;
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        {
          code: 400,
          // 字段级中文提示：让用户知道"是哪个字段、错在哪"，而非笼统的"参数校验错误"
          message: zodMessage(error, apiLocale(req)),
          errors: error.issues,
          fieldErrors: zodFieldErrors(error, apiLocale(req)),
          data: null,
        },
        { status: 400 },
      );
    }
    console.error("Login error:", error);
    return NextResponse.json(
      { code: 500, message: apiMsg(req, "internalError"), data: null },
      { status: 500 },
    );
  }
}

// RED 指标接线：Rate/Duration 通过 withRed 包装器自动记录
export const POST = withRed(postAuthLogin);
