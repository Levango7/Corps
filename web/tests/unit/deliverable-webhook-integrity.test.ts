// @vitest-environment node
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  tx: {
    deliverable: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      updateMany: vi.fn(),
    },
    deliverableWebhookEvent: {
      createMany: vi.fn(),
      findUnique: vi.fn(),
    },
  },
}));

vi.mock("@/lib/auth", () => ({
  runWithWorkspace: vi.fn(async (_wid: string, fn: (tx: unknown) => unknown) => fn(mocks.tx)),
}));
vi.mock("@/lib/api-messages", () => ({ apiMsg: (_req: unknown, key: string) => key }));
vi.mock("@/lib/red-metrics", () => ({ withRed: (handler: unknown) => handler }));

import { POST } from "@/app/api/v1/ai/deliverables/webhook/route";
import { runWithWorkspace } from "@/lib/auth";

const WID = "63acadde-1111-4222-8333-444455556666";
const OTHER_WID = "63acadde-1111-4222-8333-444455556667";
const TASK_ID = "loom-task-1";
const previousEnv = {
  NODE_ENV: process.env.NODE_ENV,
  DELIVERABLE_WEBHOOK_SECRET: process.env.DELIVERABLE_WEBHOOK_SECRET,
  DELIVERABLE_WEBHOOK_ALLOW_INSECURE_DEV: process.env.DELIVERABLE_WEBHOOK_ALLOW_INSECURE_DEV,
};

function request(body: unknown, token?: string, wid = WID) {
  return new NextRequest(`http://localhost/api/v1/ai/deliverables/webhook?wid=${wid}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { "x-deliverable-secret": token } : {}),
    },
    body: JSON.stringify(body),
  });
}

function envelope(status: "task.completed" | "task.failed" | "task.started", eventId?: string) {
  return {
    event: status,
    ...(eventId ? { event_id: eventId } : {}),
    payload: { task_id: TASK_ID, pipeline: "docgen" },
    hook_id: "hook-1",
    timestamp: 1760000000,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("NODE_ENV", "production");
  process.env.DELIVERABLE_WEBHOOK_SECRET = "unit-webhook-secret";
  process.env.DELIVERABLE_WEBHOOK_ALLOW_INSECURE_DEV = "false";
  mocks.tx.deliverable.findFirst.mockResolvedValue({ id: "deliverable-1", status: "running" });
  mocks.tx.deliverable.findUnique.mockResolvedValue({ id: "deliverable-1", status: "running" });
  mocks.tx.deliverable.updateMany.mockResolvedValue({ count: 1 });
  mocks.tx.deliverableWebhookEvent.createMany.mockResolvedValue({ count: 1 });
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("deliverable webhook integrity", () => {
  it("生产缺密钥 fail-closed，且不进入数据库事务", async () => {
    delete process.env.DELIVERABLE_WEBHOOK_SECRET;
    process.env.DELIVERABLE_WEBHOOK_ALLOW_INSECURE_DEV = "true";

    const response = await POST(request(envelope("task.completed")));

    expect(response.status).toBe(401);
    expect(runWithWorkspace).not.toHaveBeenCalled();
  });

  it("开发无密钥也默认拒绝，只有显式开关才放行", async () => {
    delete process.env.DELIVERABLE_WEBHOOK_SECRET;
    vi.stubEnv("NODE_ENV", "development");

    expect((await POST(request(envelope("task.completed")))).status).toBe(401);

    process.env.DELIVERABLE_WEBHOOK_ALLOW_INSECURE_DEV = "true";
    expect((await POST(request(envelope("task.completed")))).status).toBe(200);
  });

  it("错误密钥返回 401 且数据库零写入", async () => {
    const response = await POST(request(envelope("task.completed"), "wrong-secret"));

    expect(response.status).toBe(401);
    expect(runWithWorkspace).not.toHaveBeenCalled();
    expect(mocks.tx.deliverableWebhookEvent.createMany).not.toHaveBeenCalled();
    expect(mocks.tx.deliverable.updateMany).not.toHaveBeenCalled();
  });

  it("兼容 Nexusloom 真实信封并从事件名派生状态", async () => {
    mocks.tx.deliverable.findUnique.mockResolvedValue({ id: "deliverable-1", status: "completed" });

    const response = await POST(
      request(envelope("task.completed", "evt-1"), "unit-webhook-secret"),
    );

    expect(response.status).toBe(200);
    expect(mocks.tx.deliverableWebhookEvent.createMany).toHaveBeenCalledWith({
      data: expect.objectContaining({
        workspaceId: WID,
        eventKey: "id:evt-1",
        taskId: TASK_ID,
        fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
        status: "completed",
      }),
      skipDuplicates: true,
    });
    expect(mocks.tx.deliverable.updateMany).toHaveBeenCalledWith({
      where: {
        id: "deliverable-1",
        workspaceId: WID,
        status: { notIn: ["done", "completed", "failed", "error", "cancelled"] },
      },
      data: { status: "completed" },
    });
  });

  it("兼容旧扁平事件并保留输出字段", async () => {
    const response = await POST(
      request(
        {
          task_id: TASK_ID,
          status: "done",
          output_path: "/tmp/report.md",
          output_content: "# report",
          finished_at: "2026-11-27T00:00:00.000Z",
        },
        "unit-webhook-secret",
      ),
    );

    expect(response.status).toBe(200);
    expect(mocks.tx.deliverable.updateMany).toHaveBeenCalledWith({
      where: expect.any(Object),
      data: {
        status: "done",
        outputPath: "/tmp/report.md",
        outputSummary: "# report",
        finishedAt: new Date("2026-11-27T00:00:00.000Z"),
      },
    });
  });

  it("重复指纹返回成功但不再次更新交付物", async () => {
    const event = envelope("task.completed");
    expect((await POST(request(event, "unit-webhook-secret"))).status).toBe(200);
    const firstWrite = mocks.tx.deliverableWebhookEvent.createMany.mock.calls[0][0].data;

    mocks.tx.deliverableWebhookEvent.createMany.mockResolvedValue({ count: 0 });
    mocks.tx.deliverableWebhookEvent.findUnique.mockResolvedValue({
      taskId: TASK_ID,
      fingerprint: firstWrite.fingerprint,
    });
    mocks.tx.deliverable.findUnique.mockResolvedValue({ id: "deliverable-1", status: "completed" });

    const response = await POST(request(event, "unit-webhook-secret"));

    expect(response.status).toBe(200);
    expect((await response.json()).data).toEqual({
      id: "deliverable-1",
      status: "completed",
      duplicate: true,
    });
    expect(mocks.tx.deliverable.updateMany).toHaveBeenCalledTimes(1);
  });

  it("同一任务续跑再次发送同状态事件时不被幂等账吞掉", async () => {
    const first = envelope("task.started");
    const resumed = { ...first, timestamp: Number(first.timestamp) + 1 };

    expect((await POST(request(first, "unit-webhook-secret"))).status).toBe(200);
    expect((await POST(request(resumed, "unit-webhook-secret"))).status).toBe(200);

    const writes = mocks.tx.deliverableWebhookEvent.createMany.mock.calls.map(([arg]) => arg.data);
    expect(writes).toHaveLength(2);
    expect(writes[0].eventKey).not.toBe(writes[1].eventKey);
    expect(mocks.tx.deliverable.updateMany).toHaveBeenCalledTimes(2);
  });

  it("复用显式事件 ID 但内容不同返回 409", async () => {
    mocks.tx.deliverableWebhookEvent.createMany.mockResolvedValue({ count: 0 });
    mocks.tx.deliverableWebhookEvent.findUnique.mockResolvedValue({
      taskId: TASK_ID,
      fingerprint: "a".repeat(64),
    });

    const response = await POST(
      request(envelope("task.completed", "same-id"), "unit-webhook-secret"),
    );

    expect(response.status).toBe(409);
    expect(mocks.tx.deliverable.updateMany).not.toHaveBeenCalled();
  });

  it.each(["done", "completed", "failed", "error", "cancelled"])(
    "终态 %s 不被较早的 running 事件覆盖",
    async (status) => {
      mocks.tx.deliverable.findFirst.mockResolvedValue({ id: "deliverable-1", status });
      mocks.tx.deliverable.findUnique.mockResolvedValue({ id: "deliverable-1", status });

      const response = await POST(request(envelope("task.started"), "unit-webhook-secret"));

      expect(response.status).toBe(200);
      expect(mocks.tx.deliverable.updateMany).not.toHaveBeenCalled();
    },
  );

  it("并发下条件更新未命中时回显最新终态，不回退", async () => {
    mocks.tx.deliverable.updateMany.mockResolvedValue({ count: 0 });
    mocks.tx.deliverable.findUnique.mockResolvedValue({ id: "deliverable-1", status: "completed" });

    const response = await POST(request(envelope("task.started"), "unit-webhook-secret"));

    expect(response.status).toBe(200);
    expect((await response.json()).data.status).toBe("completed");
  });

  it("非法 workspace 在事务前拒绝", async () => {
    const response = await POST(
      request(envelope("task.completed"), "unit-webhook-secret", "not-a-uuid"),
    );

    expect(response.status).toBe(400);
    expect(runWithWorkspace).not.toHaveBeenCalled();
  });

  it("任务映射不存在时拒绝且不写幂等账", async () => {
    mocks.tx.deliverable.findFirst.mockResolvedValue(null);

    const response = await POST(request(envelope("task.completed"), "unit-webhook-secret"));

    expect(response.status).toBe(404);
    expect(mocks.tx.deliverableWebhookEvent.createMany).not.toHaveBeenCalled();
  });

  it("跨 workspace 任务按当前 workspace 查询，查不到即拒绝", async () => {
    mocks.tx.deliverable.findFirst.mockResolvedValue(null);

    const response = await POST(
      request(envelope("task.completed"), "unit-webhook-secret", OTHER_WID),
    );

    expect(response.status).toBe(404);
    expect(mocks.tx.deliverable.findFirst).toHaveBeenCalledWith({
      where: { workspaceId: OTHER_WID, taskId: TASK_ID },
      select: { id: true, status: true },
    });
    expect(mocks.tx.deliverableWebhookEvent.createMany).not.toHaveBeenCalled();
  });
});
