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
    mocks.executionUpdate.mockResolvedValue({ ...execution, status: "rolled_back" });
  });

  it("原始产物可撤销，按逆序删除并保留回滚证据", async () => {
    const result = await rollbackAgentExecution("wid-1", "execution-1", "user-1");
    expect(result.status).toBe("rolled_back");
    expect(mocks.notificationDeleteMany).toHaveBeenCalledWith({
      where: { id: "notification-1", workspaceId: "wid-1" },
    });
    expect(mocks.taskDeleteMany).toHaveBeenCalledWith({
      where: { id: "task-1", workspaceId: "wid-1" },
    });
    expect(mocks.documentDeleteMany).toHaveBeenCalledWith({
      where: { id: "doc-1", workspaceId: "wid-1" },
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
    });
    expect(mocks.documentDeleteMany).not.toHaveBeenCalled();
    expect(mocks.taskDeleteMany).not.toHaveBeenCalled();
    expect(mocks.notificationDeleteMany).not.toHaveBeenCalled();
    expect(mocks.executionUpdate).not.toHaveBeenCalled();
  });
});
