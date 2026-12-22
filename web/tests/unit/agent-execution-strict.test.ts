import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  runWithWorkspace: vi.fn(),
  documentCreate: vi.fn(),
  documentFindFirst: vi.fn(),
  taskCreate: vi.fn(),
  taskFindFirst: vi.fn(),
  notificationCreate: vi.fn(),
  notificationCreateMany: vi.fn(),
  executionTouch: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ runWithWorkspace: mocks.runWithWorkspace }));

import { executeAiActionsStrict, executionArtifactId } from "@/lib/ai/executor";

const LEASE = new Date(Date.now() + 60_000);

describe("strict decision executor", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.runWithWorkspace.mockImplementation(async (_wid, fn) =>
      fn({
        document: { create: mocks.documentCreate, findFirst: mocks.documentFindFirst },
        task: { create: mocks.taskCreate, findFirst: mocks.taskFindFirst },
        notification: {
          create: mocks.notificationCreate,
          createMany: mocks.notificationCreateMany,
        },
        agentExecution: {
          updateMany: mocks.executionTouch,
        },
        member: { findFirst: vi.fn().mockResolvedValue({ userId: "member-1" }) },
      }),
    );
    mocks.executionTouch.mockResolvedValue({ count: 1 });
    mocks.documentFindFirst.mockResolvedValue(null);
    mocks.taskFindFirst.mockResolvedValue(null);
    mocks.documentCreate.mockImplementation(async ({ data }) => ({
      id: data.id ?? "doc-1",
      title: data.title,
    }));
    mocks.taskCreate.mockImplementation(async ({ data }) => ({
      id: data.id ?? "task-1",
      title: data.title,
    }));
    mocks.notificationCreate.mockResolvedValue({ id: "notification-1" });
    mocks.notificationCreateMany.mockResolvedValue({ count: 1 });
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
    const expected = [
      executionArtifactId("execution-1", 0, "createDocument"),
      executionArtifactId("execution-1", 1, "createTask"),
      executionArtifactId("execution-1", 2, "notify"),
    ];
    expect(results.map((r) => (r.result as { id: string }).id)).toEqual(expected);
    for (const id of expected) {
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    }
    expect(mocks.documentCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ id: expected[0], workspaceId: "wid-1" }),
    });
    expect(mocks.taskCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ id: expected[1], workspaceId: "wid-1" }),
    });
    expect(mocks.notificationCreateMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ id: expected[2], workspaceId: "wid-1" })],
      skipDuplicates: true,
    });
    // 锚点条件必须钉住租户/actor/状态/精确租约；只 mock 返回 count=1 不算通过。
    expect(mocks.executionTouch).toHaveBeenCalledWith({
      where: {
        id: "execution-1",
        workspaceId: "wid-1",
        actorId: "user-1",
        status: "processing",
        leaseUntil: { gte: LEASE, lt: new Date(LEASE.getTime() + 1) },
      },
      data: { leaseUntil: LEASE },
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

  it("同一 execution/action 重放时复用已有产物，不再 create 文档、任务或通知", async () => {
    const expected = [
      executionArtifactId("execution-1", 0, "createDocument"),
      executionArtifactId("execution-1", 1, "createTask"),
      executionArtifactId("execution-1", 2, "notify"),
    ];
    mocks.documentFindFirst.mockResolvedValue({ id: expected[0], title: "决策文档" });
    mocks.taskFindFirst.mockResolvedValue({ id: expected[1], title: "跟进" });
    // 通知对非接收者的 worker 不可 SELECT；INSERT ... ON CONFLICT DO NOTHING 返回 count=0
    // 即表示该确定性主键已存在。
    mocks.notificationCreateMany.mockResolvedValue({ count: 0 });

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

    expect(results.every((r) => r.success)).toBe(true);
    expect(results.map((r) => (r.result as { id: string }).id)).toEqual(expected);
    expect(mocks.documentCreate).not.toHaveBeenCalled();
    expect(mocks.taskCreate).not.toHaveBeenCalled();
    expect(mocks.notificationCreate).not.toHaveBeenCalled();
  });

  it("产物 UUID 稳定且同一 execution 的不同动作索引互不相同", () => {
    expect(executionArtifactId("e-1", 0, "createTask")).toBe(
      executionArtifactId("e-1", 0, "createTask"),
    );
    expect(executionArtifactId("e-1", 0, "createTask")).not.toBe(
      executionArtifactId("e-1", 1, "createTask"),
    );
    expect(executionArtifactId("e-1", 0, "createTask")).not.toBe(
      executionArtifactId("e-2", 0, "createTask"),
    );
  });
});
