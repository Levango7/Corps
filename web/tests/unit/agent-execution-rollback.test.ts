import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  executionFindFirst: vi.fn(),
  documentFindFirst: vi.fn(),
  taskFindFirst: vi.fn(),
  notificationFindFirst: vi.fn(),
  documentDeleteMany: vi.fn(),
  taskDeleteMany: vi.fn(),
  notificationDeleteMany: vi.fn(),
  executionUpdate: vi.fn(),
  authOpTx: vi.fn(),
  workspace: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  runWithWorkspace: mocks.workspace,
  runWithAuthOpTx: mocks.authOpTx,
}));

import { rollbackAgentExecution } from "@/lib/ai/execution/rollback";

const actions = [
  { type: "createDocument", title: "决策文档", markdown: "# 决策" },
  {
    type: "createTask",
    title: "跟进",
    description: "完成跟进",
    priority: "high",
    assigneeId: "member-1",
  },
  { type: "notify", userId: "member-1", message: "跟进" },
];
const execution = {
  id: "execution-1",
  actorId: "user-1",
  status: "done",
  plan: { actions },
  results: {
    actions: [
      { success: true, result: { id: "doc-1" } },
      { success: true, result: { id: "task-1" } },
      { success: true, result: { id: "notification-1" } },
    ],
  },
};

describe("decision execution rollback", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.workspace.mockImplementation(async (_wid, fn) =>
      fn({
        agentExecution: { findFirst: mocks.executionFindFirst },
        document: { findFirst: mocks.documentFindFirst, deleteMany: mocks.documentDeleteMany },
        task: { findFirst: mocks.taskFindFirst, deleteMany: mocks.taskDeleteMany },
        notification: {
          findFirst: mocks.notificationFindFirst,
          deleteMany: mocks.notificationDeleteMany,
        },
      }),
    );
    mocks.authOpTx.mockImplementation(async (_tx, _op, fn) =>
      fn({
        document: { deleteMany: mocks.documentDeleteMany },
        task: { deleteMany: mocks.taskDeleteMany },
        notification: { deleteMany: mocks.notificationDeleteMany },
        agentExecution: { update: mocks.executionUpdate },
      }),
    );
    mocks.executionFindFirst.mockResolvedValue(execution);
    mocks.documentFindFirst.mockResolvedValue({ id: "doc-1" });
    mocks.taskFindFirst.mockResolvedValue({ id: "task-1" });
    mocks.notificationFindFirst.mockResolvedValue({ id: "notification-1" });
    mocks.documentDeleteMany.mockResolvedValue({ count: 1 });
    mocks.taskDeleteMany.mockResolvedValue({ count: 1 });
    mocks.notificationDeleteMany.mockResolvedValue({ count: 1 });
    mocks.executionUpdate.mockResolvedValue({ ...execution, status: "rolled_back" });
  });

  it("原始产物可撤销，按逆序删除并保留回滚证据", async () => {
    const result = await rollbackAgentExecution("wid-1", "execution-1", "user-1");
    expect(result.status).toBe("rolled_back");
    expect(mocks.notificationDeleteMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: "notification-1",
        workspaceId: "wid-1",
        type: "ai_notify",
        userId: "member-1",
        entityId: "member-1",
        entityTitle: "跟进",
      }),
    });
    expect(mocks.taskDeleteMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: "task-1",
        workspaceId: "wid-1",
        title: "跟进",
        description: "完成跟进",
        status: "todo",
        priority: "high",
        assigneeId: "member-1",
        dueDate: null,
        createdBy: "user-1",
      }),
    });
    expect(mocks.documentDeleteMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: "doc-1",
        workspaceId: "wid-1",
        title: "决策文档",
        markdown: "# 决策",
        authorId: "user-1",
        visibility: "private",
        currentVersion: 0,
      }),
    });
    expect(mocks.executionUpdate).toHaveBeenCalledWith({
      where: { id: "execution-1" },
      data: expect.objectContaining({ status: "rolled_back" }),
    });
  });

  it("文档被后续编辑时 409，不能删除任何产物", async () => {
    mocks.documentFindFirst.mockResolvedValue(null);
    await expect(rollbackAgentExecution("wid-1", "execution-1", "user-1")).rejects.toMatchObject({
      status: 409,
      reason: "document_changed",
    });
    expect(mocks.documentDeleteMany).not.toHaveBeenCalled();
    expect(mocks.taskDeleteMany).not.toHaveBeenCalled();
    expect(mocks.notificationDeleteMany).not.toHaveBeenCalled();
    expect(mocks.executionUpdate).not.toHaveBeenCalled();
  });

  it("撤销预检要求任务仍是执行时的原样（改派/改期/改描述/被分享都不可删）", async () => {
    await rollbackAgentExecution("wid-1", "execution-1", "user-1");
    expect(mocks.taskFindFirst).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: "task-1",
        workspaceId: "wid-1",
        title: "跟进",
        description: "完成跟进",
        status: "todo",
        priority: "high",
        assigneeId: "member-1",
        dueDate: null,
        sortOrder: 0,
        createdBy: "user-1",
        milestoneId: null,
        parentId: null,
        blocked: false,
        blockedReason: null,
        shareToken: null,
        deletedAt: null,
      }),
      select: { id: true },
    });
    expect(mocks.taskDeleteMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: "task-1",
        workspaceId: "wid-1",
        status: "todo",
        assigneeId: "member-1",
        dueDate: null,
      }),
    });
  });

  it("D3 改派后的任务不满足 pristine 条件时整笔 409，不删除任何产物", async () => {
    // 预检的 where 已不再匹配被改派的任务，模拟 findFirst 按条件返回 null。
    mocks.taskFindFirst.mockResolvedValue(null);
    await expect(rollbackAgentExecution("wid-1", "execution-1", "user-1")).rejects.toMatchObject({
      status: 409,
      reason: "task_changed",
    });
    expect(mocks.documentDeleteMany).not.toHaveBeenCalled();
    expect(mocks.taskDeleteMany).not.toHaveBeenCalled();
    expect(mocks.notificationDeleteMany).not.toHaveBeenCalled();
    expect(mocks.executionUpdate).not.toHaveBeenCalled();
  });

  it("文档发布、分享或移动后不再保持原样，预检包含这些状态条件", async () => {
    mocks.documentFindFirst.mockResolvedValue(null);
    await expect(rollbackAgentExecution("wid-1", "execution-1", "user-1")).rejects.toMatchObject({
      status: 409,
      reason: "document_changed",
    });
    expect(mocks.documentFindFirst).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: "doc-1",
        workspaceId: "wid-1",
        title: "决策文档",
        markdown: "# 决策",
        authorId: "user-1",
        visibility: "private",
        currentVersion: 0,
        publishedMarkdown: null,
        publishedAt: null,
        shareToken: null,
        spaceId: null,
        folderId: null,
        deletedAt: null,
      }),
      select: { id: true },
    });
    expect(mocks.taskDeleteMany).not.toHaveBeenCalled();
  });

  it("预检与删除之间被并发修改时 deleteMany count=0 → 409 且不写 rolled_back", async () => {
    // 逆序先删通知；通知在预检后被改（这里用 count=0 模拟），事务必须整体失败。
    mocks.notificationDeleteMany.mockResolvedValue({ count: 0 });
    await expect(rollbackAgentExecution("wid-1", "execution-1", "user-1")).rejects.toMatchObject({
      status: 409,
      reason: "artifact_changed",
    });
    // 删除条件仍带完整 pristine 约束，而不是只按 id 删除。
    expect(mocks.notificationDeleteMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: "notification-1",
        workspaceId: "wid-1",
        type: "ai_notify",
        userId: "member-1",
        entityId: "member-1",
        entityTitle: "跟进",
      }),
    });
    expect(mocks.executionUpdate).not.toHaveBeenCalled();
  });

  it("owner/admin 代撤销时仍按原执行 actor 校验产物归属，而不是按当前操作人", async () => {
    await rollbackAgentExecution("wid-1", "execution-1", "admin-1", { allowProxy: true });
    // 代撤销必须清空 app.user_id，否则 notifications 的 SELECT 策略看不到他人的通知。
    expect(mocks.workspace).toHaveBeenCalledWith("wid-1", expect.any(Function), "");
    expect(mocks.documentFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ authorId: "user-1" }),
      }),
    );
    expect(mocks.taskFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ createdBy: "user-1" }),
      }),
    );
  });

  it("未显式声明 allowProxy 时不能代他人撤销，且在访问任何产物前 403", async () => {
    await expect(rollbackAgentExecution("wid-1", "execution-1", "admin-1")).rejects.toMatchObject({
      status: 403,
    });
    expect(mocks.documentFindFirst).not.toHaveBeenCalled();
    expect(mocks.taskFindFirst).not.toHaveBeenCalled();
    expect(mocks.notificationFindFirst).not.toHaveBeenCalled();
    expect(mocks.executionUpdate).not.toHaveBeenCalled();
  });
});
