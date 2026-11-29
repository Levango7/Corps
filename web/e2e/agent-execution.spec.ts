import { expect, test } from "@playwright/test";
import { registerAndLogin, uniqueEmail } from "./helpers";

const REAL_AI = process.env.E2E_REAL_AI === "1";

test("决策执行：纯空白委托不能开始", async ({ page }) => {
  const wid = await registerAndLogin(page, uniqueEmail("e2e-agent-blank"), "E2E执行边界");
  await page.goto(`/w/${wid}/assistant`);
  await expect(page.getByRole("heading", { name: "决策执行", exact: true })).toBeVisible({
    timeout: 20_000,
  });
  await expect(page.getByRole("button", { name: "开始执行", exact: true })).toBeDisabled();
  await page.getByLabel("委托任务").fill("   ");
  await expect(page.getByRole("button", { name: "开始执行", exact: true })).toBeDisabled();
});

test.describe("真实决策执行", () => {
  test.skip(!REAL_AI, "需要 E2E_REAL_AI=1 和已配置的 Provider");

  test("一次委托自动完成文档、任务、通知并支持撤销", async ({ page }, testInfo) => {
    test.setTimeout(300_000);
    const wid = await registerAndLogin(page, uniqueEmail("e2e-agent-run"), "E2E决策执行");
    await page.goto(`/w/${wid}/assistant`);
    await page
      .getByLabel("委托任务")
      .fill(
        "创建一份《支付系统复盘决策》文档，创建一个后续任务并指派给当前用户，同时通知该用户。内容保持简短。",
      );
    await page.getByRole("button", { name: "开始执行", exact: true }).click();

    const execution = page.locator("article").first();
    await expect(execution).toContainText("已完成", { timeout: 240_000 });
    await expect(execution.getByRole("link", { name: "决策文档", exact: true })).toBeVisible();
    await expect(execution.getByRole("link", { name: "后续任务", exact: true })).toBeVisible();
    await expect(execution.getByText("已通知成员", { exact: true })).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath("agent-execution-done.png"),
      fullPage: true,
    });

    await execution.getByRole("link", { name: "决策文档", exact: true }).click();
    await expect(page).toHaveURL(/\/documents\/[0-9a-f-]{36}/i, { timeout: 15_000 });
    await expect(page.getByText("支付系统复盘决策", { exact: false }).first()).toBeVisible({
      timeout: 15_000,
    });

    await page.goto(`/w/${wid}/assistant`);
    const rollback = page.getByRole("button", { name: "撤销本次执行", exact: true });
    page.once("dialog", (dialog) => dialog.accept());
    await rollback.click();
    await expect(page.locator("article").first()).toContainText("已撤销", { timeout: 20_000 });
    await expect(
      page.locator("article").first().getByRole("link", { name: "决策文档", exact: true }),
    ).toHaveCount(0);
    await expect(
      page.locator("article").first().getByRole("link", { name: "后续任务", exact: true }),
    ).toHaveCount(0);
    await page.screenshot({
      path: testInfo.outputPath("agent-execution-rollback.png"),
      fullPage: true,
    });
  });
});
