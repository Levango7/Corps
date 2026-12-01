import { describe, expect, it, vi } from "vitest";
import {
  assertExecutionMembers,
  assertExecutionPlan,
  resolveExecutionRecipients,
  ExecutionPlanError,
} from "@/lib/ai/execution/plan";
import type { AiAction } from "@/lib/ai/executor";

const basePlan = {
  summary: "形成决策并分派任务",
  reasoning: "根据项目材料生成执行计划",
  actions: [
    { type: "createDocument", title: "决策文档", markdown: "# 决策" },
    {
      type: "createTask",
      title: "跟进",
      description: "完成跟进",
      priority: "high",
      assigneeId: "member-1",
    },
  ] as AiAction[],
};

describe("decision execution plan", () => {
  it("缺通知时从被指派成员补齐，不扩大动作面", () => {
    const actions = assertExecutionPlan(basePlan);
    expect(actions).toHaveLength(3);
    expect(actions.at(-1)).toMatchObject({ type: "notify", userId: "member-1" });
  });

  it("没有文档或真实指派时 fail-closed", () => {
    expect(() =>
      assertExecutionPlan({
        ...basePlan,
        actions: [basePlan.actions[0]],
      }),
    ).toThrow(ExecutionPlanError);
    expect(() =>
      assertExecutionPlan({
        ...basePlan,
        actions: [
          basePlan.actions[0],
          {
            ...(basePlan.actions[1] as Extract<AiAction, { type: "createTask" }>),
            assigneeId: undefined,
          },
        ],
      }),
    ).toThrow("requires an assigned task");
  });

  it("文档作者是服务端字段，模型指定的 authorId 必须被清除", () => {
    const actions = assertExecutionPlan({
      ...basePlan,
      actions: [
        {
          type: "createDocument",
          title: "决策文档",
          markdown: "# 决策",
          authorId: "member-2",
        },
        basePlan.actions[1]!,
      ],
    });
    const document = actions[0] as Extract<AiAction, { type: "createDocument" }>;
    expect(document.authorId).toBeUndefined();
  });

  it("任何非白名单动作都不能进入执行器", () => {
    expect(() =>
      assertExecutionPlan({
        ...basePlan,
        actions: [
          ...basePlan.actions,
          { type: "updateTaskStatus", taskId: "task-1", status: "done" } as AiAction,
        ],
      }),
    ).toThrow("disallowed action");
  });

  it("邮箱及本地部分先解析为当前工作区成员 UUID", async () => {
    const findFirst = vi
      .fn()
      .mockResolvedValueOnce({ userId: "uuid-member-1" })
      .mockResolvedValueOnce({ userId: "uuid-member-1" });
    const resolved = await resolveExecutionRecipients({ member: { findFirst } } as never, "wid-1", [
      {
        type: "createTask",
        title: "跟进",
        description: "完成",
        priority: "high",
        assigneeId: "member@example.com",
      },
      { type: "notify", userId: "member", message: "跟进" },
    ]);
    expect(resolved).toMatchObject([{ assigneeId: "uuid-member-1" }, { userId: "uuid-member-1" }]);

    findFirst.mockResolvedValue(null);
    await expect(
      resolveExecutionRecipients({ member: { findFirst } } as never, "wid-1", [
        { type: "notify", userId: "outsider@example.com", message: "越权" },
      ]),
    ).rejects.toThrow("cannot be resolved");
  });

  it("所有指派和通知对象都必须是当前工作区成员", async () => {
    const findMany = vi.fn().mockResolvedValue([{ userId: "member-1" }]);
    const actions = assertExecutionPlan(basePlan);
    await assertExecutionMembers({ member: { findMany } } as never, "wid-1", actions);
    expect(findMany).toHaveBeenCalledWith({
      where: { workspaceId: "wid-1", userId: { in: ["member-1"] } },
      select: { userId: true },
    });

    findMany.mockResolvedValue([]);
    await expect(
      assertExecutionMembers({ member: { findMany } } as never, "wid-1", actions),
    ).rejects.toThrow("not a workspace member");
  });
});
