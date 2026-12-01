import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import { BASE, registerUser, authHeader, wsBoundToken } from "../helpers";

/**
 * #399 全链路集成测试：真实 HTTP + 真实 PostgreSQL + 真实 Nexusloom worker。
 *
 * 运行入口是 scripts/deliverable-integration.sh（一条命令）；本文件不应独立
 * 在没有外部服务的 CI 阶段运行，否则会在 beforeAll 超时。
 *
 * 覆盖：
 *  1. 提交后 corps 落库并进入 running/queued；
 *  2. worker 真实执行并生成非空产物，轮询同步到 done；
 *  3. 下载接口返回 200、非空正文与附件头；
 *  4. 审批后详情立即回显，重复审批 409；
 *  5. 另一 workspace 用户不能读/下载/审批。
 */

interface RegisterResult {
  user: { id: string; email: string };
  workspace: { id: string; name: string };
  accessToken: string;
  cookies: string[];
}

interface DeliverableCreate {
  id: string;
  taskId: string;
  pipeline: string;
  status: string;
}

interface DeliverableDetail {
  id: string;
  taskId: string;
  status: string;
  outputPath: string | null;
  outputContent: string | null;
  approvalStatus: string | null;
  approvedAt: string | null;
}

interface OwnerBundle {
  user: RegisterResult;
  other: RegisterResult;
  deliverable: DeliverableCreate;
}

let bundle: OwnerBundle;
const pollDeadlineMs = 240_000;
const pollIntervalMs = 1_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchJson(
  url: string,
  init: RequestInit = {},
): Promise<{ status: number; body: unknown }> {
  const res = await fetch(url, init);
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}

describe("Corps 与 Nexusloom 交付全链路（真实 HTTP/DB/worker）", () => {
  beforeAll(async () => {
    const owner = await registerUser({ prefix: "deliverable-it-owner" });
    const other = await registerUser({ prefix: "deliverable-it-other" });

    const createRes = await fetch(`${BASE}/ai/deliverables`, {
      method: "POST",
      headers: {
        ...authHeader(owner.accessToken),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        wid: owner.workspace.id,
        query: "生成一份全链路集成测试交付物",
        title: "全链路集成测试交付物",
        pipeline: "docgen",
      }),
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as {
      code: number;
      data: DeliverableCreate;
    };
    expect(created.code).toBe(200);
    expect(created.data.taskId).toBeTruthy();
    expect(["running", "queued"]).toContain(created.data.status);

    const deadline = Date.now() + pollDeadlineMs;
    let detail: DeliverableDetail | null = null;
    while (Date.now() < deadline) {
      const detailRes = await fetchJson(
        `${BASE}/ai/deliverables/${created.data.id}?wid=${owner.workspace.id}`,
        { headers: authHeader(owner.accessToken) },
      );
      if (detailRes.status !== 200) {
        throw new Error(`detail failed: ${detailRes.status} ${JSON.stringify(detailRes.body)}`);
      }
      detail = (detailRes.body as { data: DeliverableDetail }).data;
      if (detail.status === "done") break;
      await sleep(pollIntervalMs);
    }

    expect(detail?.status).toBe("done");
    bundle = { user: owner, other: other, deliverable: created.data };
  }, 300_000);

  afterAll(() => {
    bundle = undefined as unknown as OwnerBundle;
  });

  it("提交后创建 delivery 记录并处于 running/queued", () => {
    expect(bundle.deliverable.id).toBeTruthy();
    expect(bundle.deliverable.taskId).toBeTruthy();
    expect(["running", "queued"]).toContain(bundle.deliverable.status);
  });

  it("worker 真实执行并生成非空产物", async () => {
    const detailRes = await fetchJson(
      `${BASE}/ai/deliverables/${bundle.deliverable.id}?wid=${bundle.user.workspace.id}`,
      { headers: authHeader(bundle.user.accessToken) },
    );
    expect(detailRes.status).toBe(200);
    const detail = (detailRes.body as { data: DeliverableDetail }).data;
    expect(detail.status).toBe("done");
    expect(detail.outputPath).toBeTruthy();

    const outputDir = process.env.NEXUSLOOM_OUTPUT_DIR;
    if (!outputDir) {
      throw new Error("NEXUSLOOM_OUTPUT_DIR 未由集成脚本注入");
    }
    const fileName = path.basename(detail.outputPath!);
    const content = await fs.readFile(path.join(outputDir, fileName), "utf-8");
    expect(content.trim().length).toBeGreaterThan(0);
  });

  it("下载接口返回 200、非空内容和正确附件头", async () => {
    const url = `${BASE}/ai/deliverables/${bundle.deliverable.id}/download?wid=${bundle.user.workspace.id}`;
    const res = await fetch(url, { headers: authHeader(bundle.user.accessToken) });
    expect(res.status).toBe(200);

    const body = await res.arrayBuffer();
    expect(body.byteLength).toBeGreaterThan(0);

    const disposition = res.headers.get("content-disposition");
    expect(disposition).toBeTruthy();
    expect(disposition).toMatch(/^attachment;/i);
  });

  it("审批后详情立即返回审批状态，重复审批返回 409", async () => {
    const approveRes = await fetchJson(
      `${BASE}/ai/deliverables/${bundle.deliverable.id}/approve?wid=${bundle.user.workspace.id}`,
      {
        method: "POST",
        headers: {
          ...authHeader(bundle.user.accessToken),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ action: "approve", note: "集成测试验收通过" }),
      },
    );
    expect(approveRes.status).toBe(200);
    expect((approveRes.body as { data: { approvalStatus: string } }).data.approvalStatus).toBe(
      "approved",
    );

    const detailRes = await fetchJson(
      `${BASE}/ai/deliverables/${bundle.deliverable.id}?wid=${bundle.user.workspace.id}`,
      { headers: authHeader(bundle.user.accessToken) },
    );
    expect(detailRes.status).toBe(200);
    const detail = (detailRes.body as { data: DeliverableDetail }).data;
    expect(detail.approvalStatus).toBe("approved");
    expect(detail.approvedAt).toBeTruthy();

    const repeatRes = await fetchJson(
      `${BASE}/ai/deliverables/${bundle.deliverable.id}/approve?wid=${bundle.user.workspace.id}`,
      {
        method: "POST",
        headers: {
          ...authHeader(bundle.user.accessToken),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ action: "approve", note: "重复审批" }),
      },
    );
    expect(repeatRes.status).toBe(409);
  });

  it("另一 workspace 用户不能读取、下载或审批该任务", async () => {
    const crossToken = await wsBoundToken(bundle.other.cookies, bundle.user.workspace.id);
    expect(crossToken).toBeTruthy();

    const headers = authHeader(crossToken!);

    const read = await fetchJson(
      `${BASE}/ai/deliverables/${bundle.deliverable.id}?wid=${bundle.user.workspace.id}`,
      { headers },
    );
    expect([401, 403, 404]).toContain(read.status);

    const download = await fetch(
      `${BASE}/ai/deliverables/${bundle.deliverable.id}/download?wid=${bundle.user.workspace.id}`,
      { headers },
    );
    expect([401, 403, 404]).toContain(download.status);

    const approve = await fetchJson(
      `${BASE}/ai/deliverables/${bundle.deliverable.id}/approve?wid=${bundle.user.workspace.id}`,
      {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ action: "approve" }),
      },
    );
    expect([401, 403, 404]).toContain(approve.status);
  });
});
