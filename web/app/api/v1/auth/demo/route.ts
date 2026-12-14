import { NextRequest, NextResponse } from "next/server";
import { defaultLocale, locales } from "@/lib/i18n";
import { getPathname } from "@/lib/i18n-navigation";
import { demoCredentials, demoWorkspaceId, isDemoLoginEnabled } from "@/lib/auth-demo";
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
 * 重定向基准 origin（不可信输入）。
 *
 * standalone 服务器以 HOSTNAME=0.0.0.0 启动时，NextRequest.url 的 origin 也是
 * `http://0.0.0.0:PORT`——浏览器不能导航到 0.0.0.0。优先用显式配置的公网地址；
 * 其次才用请求头，且必须严格校验（防 `X-Forwarded-Proto: https://evil.com`
 * 之类把 303 变成开放重定向）。校验不通过返回 null，调用方回退为相对 Location。
 */
function appOrigin(req: NextRequest): string | null {
  const configured = process.env.NEXT_PUBLIC_APP_URL?.trim();
  if (configured) {
    try {
      const url = new URL(configured);
      if (url.protocol === "http:" || url.protocol === "https:") return url.origin;
    } catch {
      // 配置非法：继续走请求头兜底（生产 overlay 由文档要求必须配置）
    }
  }
  const host = (req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? "")
    .split(",")[0]
    .trim();
  if (!/^[a-z0-9.-]+(:\d{1,5})?$/i.test(host)) return null;
  const rawProto = (req.headers.get("x-forwarded-proto") ?? "").split(",")[0].trim();
  const proto =
    rawProto === "https" || rawProto === "http"
      ? rawProto
      : process.env.NODE_ENV === "production"
        ? "https"
        : "http";
  return `${proto}://${host}`;
}

function redirectTo(
  req: NextRequest,
  locale: Locale,
  pathname: string,
  query: string | null = null,
  cookies: string[] = [],
) {
  const path = getPathname({ href: pathname, locale }) + (query ? `?${query}` : "");
  const origin = appOrigin(req);
  const response = origin
    ? NextResponse.redirect(new URL(path, origin), 303)
    : // 推导不出可信 origin 时用相对 Location（浏览器按当前 Host 解析，不可被头注入）
      new NextResponse(null, { status: 303, headers: { location: path } });
  cookies.forEach((c) => response.headers.append("set-cookie", c));
  return response;
}

/**
 * POST /api/v1/auth/demo — 前门「一键进入演示」。
 *
 * 原生表单提交（无需 JS）：服务端读取演示凭据并建立与正常登录完全相同的会话，
 * 然后 303 到 `DEMO_WORKSPACE_ID` 指定的演示工作区。凭据只在服务端存在；
 * 关闭时回到登录页并带 demo=off。
 *
 * 安全边界（2026-12-14 独立安全审查后收紧）：
 * - 限流先于请求体解析（未认证请求不能靠 25MB multipart 绕过限流资源保护）；
 * - 跨站表单（Sec-Fetch-Site: cross-site）直接 403，补中间件「无 Origin 放行」的缺口；
 * - 登录后强校验：主工作区与全部成员关系都必须等于 DEMO_WORKSPACE_ID，
 *   防止 DEMO_EMAIL 被误配成真实员工账号后泄露其他工作区。
 */
async function postDemoLogin(req: NextRequest) {
  const fetchSite = req.headers.get("sec-fetch-site");
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return NextResponse.json(
      { code: 403, message: "cross-site demo login is not allowed", data: null },
      { status: 403 },
    );
  }

  // 限流：单 IP 每分钟 5 次。演示登录是公开写入入口，必须比普通登录更严。
  const limited = await checkRateLimit(req, "demo-login", { windowMs: 60_000, max: 5 });
  if (limited) return limited;

  const form = await req.formData().catch(() => null);
  const locale = parseLocale(form?.get("locale") ?? null);

  const credentials = isDemoLoginEnabled() ? demoCredentials() : null;
  const expectedWid = demoWorkspaceId();
  if (!credentials || !expectedWid) {
    return redirectTo(req, locale, "/auth/login", "demo=off");
  }

  try {
    const outcome = await signInWithPassword(req, credentials);
    if (!outcome.ok) {
      console.error("[demo-login] sign-in failed:", outcome.status);
      return redirectTo(req, locale, "/auth/login", "demo=error");
    }
    const outsideDemo = outcome.workspaces.some((w) => w.id !== expectedWid);
    if (!outcome.primary || outcome.primary.id !== expectedWid || outsideDemo) {
      console.error("[demo-login] refused: demo account must belong to DEMO_WORKSPACE_ID only");
      return redirectTo(req, locale, "/auth/login", "demo=error");
    }
    return redirectTo(req, locale, `/w/${outcome.primary.id}`, null, outcome.cookies);
  } catch (error) {
    // 只记录错误类型：异常对象可能携带请求上下文，不写日志正文。
    console.error("[demo-login] error:", error instanceof Error ? error.name : typeof error);
    return redirectTo(req, locale, "/auth/login", "demo=error");
  }
}

export const POST = withRed(postDemoLogin);
