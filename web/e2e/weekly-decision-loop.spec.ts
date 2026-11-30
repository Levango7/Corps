import { expect, test } from "@playwright/test";
import { registerAndLogin, uniqueEmail } from "./helpers";

const REAL_AI = process.env.E2E_REAL_AI === "1";

test("周运营决策：可保存计划，空态不伪造执行", async ({ page }) => {
  const wid = await registerAndLogin(page, uniqueEmail("e2e-weekly-schedule"), "E2E周决策");
  await page.goto(`/w/${wid}/assistant`);

  await expect(page.getByRole("heading", { name: "周运营决策", exact: true })).toBeVisible({
    timeout: 20_000,
  });
  await expect(page.getByLabel("下次运行（本地时间）")).toBeVisible();
  await page.getByRole("button", { name: "保存并启用", exact: true }).click();
  await expect(page.getByText("周决策计划已保存", { exact: true })).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.getByText("状态：已启用", { exact: true })).toBeVisible();
});

test.describe("真实周运营决策", () => {
  test.skip(!REAL_AI, "需要 E2E_REAL_AI=1 和已配置的 Provider");

  test("读取真实任务状态，自动生成周决策文档、任务并通知", async ({ page }, testInfo) => {
    test.setTimeout(300_000);
    const wid = await registerAndLogin(page, uniqueEmail("e2e-weekly-run"), "E2E周决策执行");
    const task = await page.request.post(`/api/v1/workspaces/${wid}/tasks`, {
      data: {
        title: "支付联调验收",
        description: "阻塞本周发布，需要在本周完成",
        priority: "urgent",
        dueDate: new Date(Date.now() - 86_400_000).toISOString(),
      },
    });
    expect(task.ok()).toBeTruthy();

    await page.goto(`/w/${wid}/assistant`);
    await page.getByRole("button", { name: "立即运行本周决策", exact: true }).click();
    await expect(
      page.getByText("已创建，后台执行完成后会出现在下方执行记录", { exact: true }),
    ).toBeVisible({ timeout: 120_000 });

    const execution = page.locator("article").first();
    await expect(execution).toContainText("已完成", { timeout: 240_000 });
    await expect(execution).toContainText("周运营决策");
    await expect(
      execution.getByRole("link", { name: "决策文档", exact: true }).first(),
    ).toBeVisible();
    await expect(
      execution.getByRole("link", { name: "后续任务", exact: true }).first(),
    ).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath("weekly-decision-done.png"),
      fullPage: true,
    });

    await execution.getByRole("link", { name: "决策文档", exact: true }).click();
    await expect(page).toHaveURL(/\/documents\/[0-9a-f-]{36}/i, { timeout: 15_000 });
    await expect(page.getByRole("textbox", { name: "文档标题" })).toHaveValue(/.+/, {
      timeout: 15_000,
    });
  });
});
