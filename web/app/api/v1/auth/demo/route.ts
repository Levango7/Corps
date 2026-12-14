import { NextRequest, NextResponse } from "next/server";
import { defaultLocale, locales } from "@/lib/i18n";
import { getPathname } from "@/lib/i18n-navigation";
import { demoCredentials, isDemoLoginEnabled } from "@/lib/auth-demo";
import { signInWithPassword } from "@/lib/auth-password-login";
import { checkRateLimit } from "@/lib/rate-limit";
import { withRed } from "@/lib/red-metrics";

type Locale = (typeof locales)[number];

function parseLocale(raw: FormDataEntryValue | null): Locale {
  return typeof raw === "string" && (locales as readonly string[]).includes(raw)
    ? (raw as Locale)
    : defaultLocale;
}

/**
 * 重定向基准 origin。
 *
 * standalone 服务器以 HOSTNAME=0.0.0.0 启动时，NextRequest.url 的 origin 也是
 * `http://0.0.0.0:PORT`——浏览器不能导航到 0.0.0.0。优先用显式配置的公网地址，
 * 其次用请求的 Host 头（反向代理下取 x-forwarded-*），最后才回退 req.url。
 */
function appOrigin(req: NextRequest): string {
  const configured = process.env.NEXT_PUBLIC_APP_URL;
  if (configured) return configured.replace(/\/+$/, "");
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host");
  if (host) {
    const proto =
      req.headers.get("x-forwarded-proto") ??
      (process.env.NODE_ENV === "production" ? "https" : "http");
    return `${proto}://${host}`;
  }
  // 单测里可能传入普通 Request（没有 nextUrl）；用 URL 再兜一层。
  return req.nextUrl?.origin ?? new URL(req.url).origin;
}

function redirectTo(
  req: NextRequest,
  locale: Locale,
  pathname: string,
  query: string | null = null,
  cookies: string[] = [],
) {
  const url = new URL(getPathname({ href: pathname, locale }), appOrigin(req));
  if (query) url.search = query;
  const response = NextResponse.redirect(url, 303);
  cookies.forEach((c) => response.headers.append("set-cookie", c));
  return response;
}

/**
 * POST /api/v1/auth/demo — 前门「一键进入演示」。
 *
 * 原生表单提交（无需 JS）：服务端读取演示凭据并建立与正常登录完全相同的会话，
 * 然后 303 到演示工作区。凭据只在服务端存在；关闭时回到登录页并带 demo=off。
 *
 * 限流：单 IP 每分钟 5 次。演示登录是公开写入入口，必须比普通登录更严。
 */
async function postDemoLogin(req: NextRequest) {
  const form = await req.formData().catch(() => null);
  const locale = parseLocale(form?.get("locale") ?? null);
  const limited = await checkRateLimit(req, "demo-login", { windowMs: 60_000, max: 5 });
  if (limited) return limited;

  const credentials = isDemoLoginEnabled() ? demoCredentials() : null;
  if (!credentials) {
    return redirectTo(req, locale, "/auth/login", "demo=off");
  }

  try {
    const outcome = await signInWithPassword(req, credentials);
    if (!outcome.ok) {
      console.error("[demo-login] sign-in failed:", outcome.status);
      return redirectTo(req, locale, "/auth/login", "demo=error");
    }
    if (!outcome.primary) {
      return redirectTo(req, locale, "/auth/login", "demo=error");
    }
    return redirectTo(req, locale, `/w/${outcome.primary.id}`, null, outcome.cookies);
  } catch (error) {
    console.error("[demo-login] error:", error);
    return redirectTo(req, locale, "/auth/login", "demo=error");
  }
}

export const POST = withRed(postDemoLogin);
