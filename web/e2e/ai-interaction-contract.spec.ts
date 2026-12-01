import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { registerAndLogin, uniqueEmail } from "./helpers";

const REAL_AI = process.env.E2E_REAL_AI === "1";

test.describe("真实 AI 交互契约（显式启用模型）", () => {
  test.skip(!REAL_AI, "需要 E2E_REAL_AI=1、真实 Provider 与 NexusLoom sidecar");

  test("交付：提交→人工审批→完成→下载", async ({ page }, testInfo) => {
    test.setTimeout(360_000);
    const wid = await registerAndLogin(page, uniqueEmail("e2e-real-deliv"), "E2E真实交付");
    const title = `短简报：UI契约${Date.now()}`;

    await page.goto(`/w/${wid}/deliverables`);
    await page.getByLabel("主题或需求").fill(title);
    await page.getByLabel("流水线").selectOption("docgen-review");
    await page.getByRole("button", { name: "提交任务", exact: true }).click();

    const taskButton = page.getByRole("button", { name: new RegExp(title) });
    await expect(taskButton).toContainText("等待人工审批", { timeout: 240_000 });
    await taskButton.click();
    await page.getByRole("link", { name: "查看审批", exact: true }).click();

    await page.getByRole("button", { name: "同意", exact: true }).click();
    const approvalResponsePromise = page.waitForResponse(
      (response) =>
        response.url().includes("/approvals/instances/") &&
        response.url().endsWith("/approve") &&
        response.request().method() === "POST",
    );
    await page.getByRole("dialog").getByRole("button", { name: "确认", exact: true }).click();
    const approvalResponse = await approvalResponsePromise;
    expect(approvalResponse.status()).toBe(200);
    await expect(page.getByText("已通过", { exact: true }).first()).toBeVisible({
      timeout: 20_000,
    });

    await page.goto(`/w/${wid}/deliverables`);
    await expect(taskButton).toContainText("已完成", { timeout: 180_000 });
    await taskButton.click();
    await expect(page.getByText("已通过", { exact: true }).last()).toBeVisible({
      timeout: 20_000,
    });
    await page.screenshot({ path: testInfo.outputPath("delivery-approved.png"), fullPage: true });

    const downloadEvent = page.waitForEvent("download");
    await page.getByRole("link", { name: "下载", exact: true }).click();
    const download = await downloadEvent;
    expect(download.suggestedFilename()).toMatch(/\.md$/i);
    const path = await download.path();
    expect(path).not.toBeNull();
    const content = await readFile(path!, "utf-8");
    expect(content.length).toBeGreaterThan(50);
  });

  test("助理：短问题→响应→历史对话回读", async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    const wid = await registerAndLogin(page, uniqueEmail("e2e-real-assistant"), "E2E真实助理");
    const prompt = "请只回复四个字：验收通过";

    await page.goto(`/w/${wid}/assistant/chat`);
    await page.getByPlaceholder("输入你的需求...").fill(prompt);
    const responsePromise = page.waitForResponse(
      (response) =>
        response.url().includes("/api/v1/ai/assistant/chat") &&
        response.request().method() === "POST",
      { timeout: 120_000 },
    );
    await page.getByRole("button", { name: "发送", exact: true }).click();
    const response = await responsePromise;
    expect(response.status()).toBe(200);
    const payload = await response.json();
    const content = String(payload.data?.content ?? "").trim();
    expect(content.length).toBeGreaterThan(0);
    await expect(page.getByText(content, { exact: false }).last()).toBeVisible({
      timeout: 20_000,
    });

    await page.getByRole("button", { name: "历史对话", exact: true }).click();
    const history = page.getByText("2 条消息", { exact: true });
    await expect(history).toBeVisible({ timeout: 20_000 });
    await history.click();
    await expect(page.getByText(prompt, { exact: true })).toBeVisible();
    await expect(page.getByText(content, { exact: false }).last()).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("assistant-history.png"), fullPage: true });
  });
});

test("AI 输入边界：纯空白不能提交", async ({ page }) => {
  const wid = await registerAndLogin(page, uniqueEmail("e2e-ai-blank"), "E2E输入边界");

  await page.goto(`/w/${wid}/assistant/chat`);
  const send = page.getByRole("button", { name: "发送", exact: true });
  await expect(send).toBeDisabled();
  await page.getByPlaceholder("输入你的需求...").fill("   ");
  await expect(send).toBeDisabled();

  await page.goto(`/w/${wid}/deliverables`);
  const submit = page.getByRole("button", { name: "提交任务", exact: true });
  await expect(submit).toBeDisabled();
  await page.getByLabel("主题或需求").fill("   ");
  await expect(submit).toBeDisabled();
});
