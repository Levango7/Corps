import { expect, test } from "@playwright/test";
import { registerAndLogin, uniqueEmail } from "./helpers";
import { startStubLlmServer, type StubLlmServer } from "./stub-llm-server";

/**
 * 决策执行主旅程（stub provider，不花钱、不依赖外网/真实模型 key）。
 *
 * 运行前提（CI 的 E2E job 已配置；本地配方见 e2e/README.md）：
 *  - 被测 server 以 DEEPSEEK_API_KEY=<任意非空>、DEEPSEEK_BASE_URL=http://127.0.0.1:<port>/v1 启动；
 *  - 本进程设置 E2E_STUB_AI=1、CRON_SECRET=<与 server 相同>，可选 E2E_STUB_LLM_PORT（默认 4010）。
 *
 * stub 只负责返回一份确定性的合规执行方案（决策文档 + 指派任务 + 通知）；
 * 文档/任务/通知的落库、可追溯、撤销全部走真实 worker 与数据库。
 */

const STUB_AI = process.env.E2E_STUB_AI === "1";
const CRON_SECRET = process.env.CRON_SECRET ?? "";
const STUB_PORT = Number.parseInt(process.env.E2E_STUB_LLM_PORT ?? "4010", 10);

test.describe("决策执行（stub provider 主旅程）", () => {
  test.skip(
    !STUB_AI,
    "需要 E2E_STUB_AI=1 且 server 的 DEEPSEEK_BASE_URL 指向 stub（见 e2e/README.md）",
  );
  test.skip(!CRON_SECRET, "需要 CRON_SECRET（与 server 同值）驱动 agent-execution worker");

  let stub: StubLlmServer | null = null;

  test.beforeAll(async () => {
    if (!STUB_AI || !CRON_SECRET) return;
    stub = await startStubLlmServer(STUB_PORT);
  });

  test.afterAll(async () => {
    await stub?.close();
    stub = null;
  });

  test("委托 → 文档/任务/通知 → 决策台账 → 撤销", async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    const wid = await registerAndLogin(page, uniqueEmail("e2e-agent-stub"), "E2E决策执行Stub");
    const minutesTitle = `支付系统复盘会议纪要 ${Date.now()}`;
    const created = await page.request.post(`/api/v1/workspaces/${wid}/meeting-minutes`, {
      data: {
        title: minutesTitle,
        content:
          "支付网关在 11 月两次出现限流阈值配置错误，导致重试风暴。会议决定先回滚阈值，再由负责人验证 24 小时。",
        actionItems: [{ title: "回滚限流阈值并验证 24 小时", done: false }],
      },
    });
    expect(created.ok()).toBeTruthy();

    await page.goto(`/w/${wid}/assistant`);
    await expect(page.getByRole("heading", { name: "决策执行", exact: true })).toBeVisible({
      timeout: 20_000,
    });
    await page.getByRole("checkbox", { name: `会议纪要: ${minutesTitle}`, exact: true }).check();
    await page
      .getByLabel("委托指令")
      .fill(
        "根据所选会议纪要形成《支付系统复盘决策》，创建一个后续任务并指派给当前用户，同时通知该用户。内容保持简短，并引用来源编号。",
      );
    await page.getByRole("button", { name: "开始执行", exact: true }).click();

    const execution = page.locator("article").first();
    await expect(execution).toContainText("待执行", { timeout: 20_000 });
    expect(stub?.requests ?? 0).toBeGreaterThan(0);

    // 生产环境 pending 由 cron worker 推进；E2E 里显式触发一次（与线上同一入口）。
    const cron = await page.request.get("/api/cron/agent-execution", {
      headers: { authorization: `Bearer ${CRON_SECRET}` },
    });
    expect(cron.ok(), `cron worker failed: ${cron.status()} ${await cron.text()}`).toBeTruthy();
    const cronBody = (await cron.json()) as { data?: { completed?: number } };
    expect(cronBody.data?.completed ?? 0).toBeGreaterThanOrEqual(1);

    await expect(execution).toContainText("已完成", { timeout: 30_000 });
    await expect(execution.getByRole("link", { name: "决策文档", exact: true })).toBeVisible();
    await expect(execution.getByRole("link", { name: "后续任务", exact: true })).toBeVisible();
    await expect(execution.getByText("已通知成员", { exact: true })).toBeVisible();
    await expect(
      execution.getByRole("link", { name: `[S1] ${minutesTitle}`, exact: true }),
    ).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath("agent-execution-stub-done.png"),
      fullPage: true,
    });

    // 决策台账：KPI / 产物链接 / 人工备注持久化。
    await execution.getByRole("link", { name: "查看决策台账", exact: true }).click();
    await expect(page).toHaveURL(/\/assistant\/executions\/[0-9a-f-]{36}/i, {
      timeout: 15_000,
    });
    await expect(page.getByRole("heading", { name: "决策台账", exact: true })).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.getByText("任务 KPI", { exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "打开任务", exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "打开文档", exact: true })).toBeVisible();
    const note = page.getByLabel("人工纠偏备注");
    await note.fill("E2E stub 备注：下周复核阈值口径");
    await page.getByRole("button", { name: "保存备注", exact: true }).click();
    await expect(page.getByText("备注已保存", { exact: true })).toBeVisible({ timeout: 20_000 });
    await page.reload();
    await expect(page.getByLabel("人工纠偏备注")).toHaveValue("E2E stub 备注：下周复核阈值口径", {
      timeout: 20_000,
    });

    // 决策文档：标题与服务端追加的依据段真实落地。
    await page.goto(`/w/${wid}/assistant`);
    await expect(execution).toContainText("已完成", { timeout: 20_000 });
    await execution.getByRole("link", { name: "决策文档", exact: true }).click();
    await expect(page).toHaveURL(/\/documents\/[0-9a-f-]{36}/i, { timeout: 15_000 });
    await expect(page.getByRole("textbox", { name: "文档标题" })).toHaveValue("支付系统复盘决策", {
      timeout: 15_000,
    });
    await expect(page.locator("body")).toContainText("材料依据（系统生成）");

    // 撤销：未改动的产物被删除，记录保留且不再给活跃链接。
    await page.goto(`/w/${wid}/assistant`);
    const rollback = page.getByRole("button", { name: "撤销本次执行", exact: true });
    await expect(rollback).toBeVisible({ timeout: 20_000 });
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
      path: testInfo.outputPath("agent-execution-stub-rollback.png"),
      fullPage: true,
    });
  });
});
