import { headers } from "next/headers";
import { auth, runWithAuthOp } from "@/lib/auth";
import { redirect } from "@/lib/i18n-navigation";
import { LandingPage } from "@/components/marketing/LandingPage";

/**
 * 根路径 —— 公开前门（P0-A）。
 *
 * 既有行为是直接 redirect 到登录页，访客看不到产品是什么、也无法体验；
 * 现在：
 *  - 已登录且属于某个工作区 → 直接进该工作区首屏；
 *  - 未登录 → 渲染公开首页（价值说明 + 一键演示 + 登录入口）。
 *
 * 首页是服务端组件；演示登录由 /api/v1/auth/demo 在服务端建立会话，
 * 演示凭据不进入前端 bundle 或页面 HTML。
 */
export default async function RootPage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;

  const session = await auth.api.getSession({ headers: await headers() }).catch(() => null);
  if (session?.user?.id) {
    const member = await runWithAuthOp(
      "login",
      (tx) =>
        tx.member.findFirst({
          where: { userId: session.user!.id },
          orderBy: { joinedAt: "asc" },
          select: { workspaceId: true },
        }),
      session.user.id,
    ).catch(() => null);
    if (member) redirect({ href: `/w/${member.workspaceId}`, locale });
  }

  return <LandingPage locale={locale} />;
}
