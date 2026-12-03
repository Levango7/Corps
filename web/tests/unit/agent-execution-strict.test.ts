import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  runWithWorkspace: vi.fn(),
  documentCreate: vi.fn(),
  taskCreate: vi.fn(),
  notificationCreate: vi.fn(),
  executionFindFirst: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ runWithWorkspace: mocks.runWithWorkspace }));

import { executeAiActionsStrict } from "@/lib/ai/executor";

const LEASE = new Date("2026-01-01T00:00:00Z");

describe("strict decision executor", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.runWithWorkspace.mockImplementation(async (_wid, fn) =>
      fn({
        document: { create: mocks.documentCreate },
        task: { create: mocks.taskCreate },
        notification: { create: mocks.notificationCreate },
        agentExecution: {
          findFirst: mocks.executionFindFirst,
        },
        member: { findFirst: vi.fn().mockResolvedValue({ userId: "member-1" }) },
      }),
    );
    mocks.executionFindFirst.mockResolvedValue({ id: "execution-1" });
    mocks.documentCreate.mockResolvedValue({ id: "doc-1", title: "决策文档" });
    mocks.taskCreate.mockResolvedValue({ id: "task-1", title: "跟进" });
    mocks.notificationCreate.mockResolvedValue({ id: "notification-1" });
  });

  it("合法动作返回真实文档、任务和通知 ID", async () => {
    const results = await executeAiActionsStrict(
      "wid-1",
      "user-1",
      [
        { type: "createDocument", title: "决策文档", markdown: "# 决策" },
        {
          type: "createTask",
          title: "跟进",
          description: "完成跟进",
          priority: "high",
          assigneeId: "member-1",
        },
        { type: "notify", userId: "member-1", message: "跟进" },
      ],
      { executionId: "execution-1", leaseUntil: LEASE },
    );
    expect(results.map((r) => (r.result as { id: string }).id)).toEqual([
      "doc-1",
      "task-1",
      "notification-1",
    ]);
    // 锚点条件必须钉住租户/actor/状态/精确租约；只 mock 返回非 null 不算通过。
    expect(mocks.executionFindFirst).toHaveBeenCalledWith({
      where: {
        id: "execution-1",
        workspaceId: "wid-1",
        actorId: "user-1",
        status: "processing",
        leaseUntil: { gte: LEASE, lt: new Date(LEASE.getTime() + 1) },
      },
      select: { id: true },
    });
  });

  it("任一动作失败立即抛错，不能返回部分成功", async () => {
    await expect(
      executeAiActionsStrict(
        "wid-1",
        "user-1",
        [
          { type: "createDocument", title: "决策文档", markdown: "# 决策" },
          {
            type: "createTask",
            title: "跟进",
            description: "完成跟进",
            priority: "high",
            dueDate: "not-a-date",
          },
        ],
        { executionId: "execution-1", leaseUntil: LEASE },
      ),
    ).rejects.toThrow("无效的截止日期");
    expect(mocks.documentCreate).toHaveBeenCalledOnce();
    expect(mocks.taskCreate).not.toHaveBeenCalled();
    expect(mocks.notificationCreate).not.toHaveBeenCalled();
  });
});
