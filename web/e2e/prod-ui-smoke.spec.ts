import { expect, test } from "@playwright/test";

/**
 * 生产公共页面 Playwright 浏览器冒烟（只读：不登录、不做任何写操作）。
 *
 * 为什么单独一条 spec：常规 E2E 都在本机/CI 对 localhost 的生产构建跑；生产部署
 *（`https://corps-five.vercel.app`）此前只做过 HTTP /api/health 与 API 级登录态 E2E，
 * 没有真实浏览器渲染证据。本机网络到 `*.vercel.app` 的 TLS 会被重置，而 GitHub Actions
 * runner 可直达生产（见 docs/audit/PROD-GUC-HEALTH-2026-12-25.md），因此由
 * `.github/workflows/prod-ui-smoke.yml` 以 workflow_dispatch 在 runner 上运行。
 *
 * 只在 `PROD_UI_SMOKE=1` 时执行；常规 E2E 套件（对 localhost）自动 skip。
 */

const ENABLED = process.env.PROD_UI_SMOKE === "1";

test.describe("生产公共页面浏览器冒烟", () => {
  test.skip(
    !ENABLED,
    "需要 PROD_UI_SMOKE=1 且 PLAYWRIGHT_BASE_URL 指向生产（见 prod-ui-smoke.yml）",
  );

  test("首页：未登录访问 / 渲染前门（/ 或语言前缀）", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    const response = await page.goto("/");
    expect(response?.status()).toBeLessThan(400);
    // 生产实测（run 51979585464）：未登录访问 / 直接渲染在 `/`（html lang=zh-CN），
    // 由中间件按语言改写而非 307 跳转；接受 `/`、`/zh`、`/en` 三种形态。
    await expect(page).toHaveURL(/\/((zh|en)\/?)?$/);
    await expect(page.locator("html")).toHaveAttribute("lang", /^(zh|en)/);
    await expect(page.locator("h1")).toBeVisible();
    await expect(page.locator("h1")).not.toBeEmpty();
    // 前门必须给未登录访客提供登录入口（页头导航或主要 CTA）
    await expect(page.getByRole("link", { name: /登录|Sign in/i }).first()).toBeVisible();
    expect(pageErrors, `page errors: ${pageErrors.join(" | ")}`).toEqual([]);
  });

  test("英文前门 /en 与定价页 /en/pricing 可渲染", async ({ page }) => {
    const home = await page.goto("/en");
    expect(home?.status()).toBeLessThan(400);
    await expect(page.locator("h1")).toContainText("AI");

    const pricing = await page.goto("/en/pricing");
    expect(pricing?.status()).toBeLessThan(400);
    await expect(page.locator("h1").first()).toBeVisible();
  });

  test("登录页与注册页可渲染，表单字段可见", async ({ page }) => {
    await page.goto("/auth/login");
    await expect(page.getByLabel("邮箱")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByLabel("密码")).toBeVisible();
    await expect(page.getByRole("button", { name: "登录" })).toBeVisible();

    await page.goto("/auth/signup");
    await expect(page.getByLabel("工作区名称")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByLabel("邮箱")).toBeVisible();
    await expect(page.getByLabel("密码")).toBeVisible();
    await expect(page.getByRole("button", { name: "创建并进入" })).toBeVisible();
  });

  test("GET /api/health 返回 200 且 db=up", async ({ request }) => {
    const response = await request.get("/api/health");
    expect(response.status()).toBe(200);
    const body = (await response.json()) as {
      code?: number;
      data?: { status?: string; db?: string };
    };
    expect(body.code).toBe(200);
    expect(body.data?.status).toBe("ok");
    expect(body.data?.db).toBe("up");
  });
});
