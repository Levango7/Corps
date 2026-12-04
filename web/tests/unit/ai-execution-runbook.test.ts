import { describe, expect, it } from "vitest";
import {
  buildRunbookTrace,
  calculateTaskKpi,
  normalizeHumanNote,
  readPlannedActions,
  readResultArtifactIds,
  sanitizeHumanNoteForPrompt,
} from "@/lib/ai/execution/runbook";

const now = new Date("2026-12-04T00:00:00.000Z");

function task(overrides: Partial<Parameters<typeof buildRunbookTrace>[0]["tasks"][number]>) {
  return {
    id: "task-1",
    title: "跟进预算",
    status: "todo",
    priority: "medium",
    assigneeId: null,
    dueDate: null,
    blocked: false,
    blockedReason: null,
    deletedAt: null,
    updatedAt: now,
    ...overrides,
  };
}

const plan = {
  actions: [
    { type: "createDocument", title: "决策文档", markdown: "# 决策" },
    { type: "createTask", title: "跟进预算", description: "x", priority: "high" },
    { type: "notify", userId: "user-1", message: "请跟进预算" },
  ],
};

const results = {
  actions: [
    { success: true, result: { id: "doc-1" } },
    { success: true, result: { id: "task-1" } },
    { success: true, result: { id: "notif-1" } },
  ],
};

describe("decision runbook trace", () => {
  it("live 产物显示真实任务/文档/通知事实", () => {
    const trace = buildRunbookTrace({
      plan,
      results,
      tasks: [
        task({
          assigneeId: "user-1",
          status: "in_progress",
          dueDate: new Date("2026-12-01T00:00:00.000Z"),
        }),
      ],
      documents: [{ id: "doc-1", title: "决策文档", updatedAt: now, deletedAt: null }],
      notifications: [
        {
          id: "notif-1",
          userId: "user-1",
          entityTitle: "请跟进预算",
          read: false,
          createdAt: now,
        },
      ],
      members: [{ userId: "user-1", name: "张三" }],
      now,
    });

    expect(trace.actions.map((action) => action.state)).toEqual(["live", "live", "live"]);
    expect(trace.actions[0]?.document).toMatchObject({ id: "doc-1", title: "决策文档" });
    expect(trace.actions[1]?.task).toMatchObject({
      id: "task-1",
      status: "in_progress",
      assigneeName: "张三",
      overdue: true,
    });
    expect(trace.actions[2]?.notification).toMatchObject({
      recipientName: "张三",
      read: false,
      message: "请跟进预算",
    });
    expect(trace.kpi).toEqual({
      tasks: 1,
      completed: 0,
      overdue: 1,
      blocked: 0,
      unassigned: 0,
      completionRate: 0,
    });
  });

  it("KPI 统计完成/逾期/阻塞/未指派，完成率取整", () => {
    const trace = buildRunbookTrace({
      plan: { actions: [{ type: "createTask" }, { type: "createTask" }, { type: "createTask" }] },
      results: {
        actions: [
          { success: true, result: { id: "t-done" } },
          { success: true, result: { id: "t-over" } },
          { success: true, result: { id: "t-blocked" } },
        ],
      },
      tasks: [
        task({ id: "t-done", status: "done", dueDate: new Date("2026-12-01T00:00:00.000Z") }),
        task({
          id: "t-over",
          status: "todo",
          assigneeId: "user-1",
          dueDate: new Date("2026-12-02T00:00:00.000Z"),
        }),
        task({
          id: "t-blocked",
          status: "in_progress",
          assigneeId: "user-1",
          blocked: true,
          blockedReason: "等预算",
        }),
      ],
      documents: [],
      notifications: [],
      members: [],
      now,
    });

    expect(trace.kpi).toEqual({
      tasks: 3,
      completed: 1,
      overdue: 1,
      blocked: 1,
      unassigned: 0,
      completionRate: 33,
    });
  });

  it("已删除任务不计入 KPI，状态降级为缺失", () => {
    const trace = buildRunbookTrace({
      plan: { actions: [{ type: "createTask" }] },
      results: { actions: [{ success: true, result: { id: "task-1" } }] },
      tasks: [task({ deletedAt: now })],
      documents: [],
      notifications: [],
      members: [],
      now,
    });
    expect(trace.actions[0]?.state).toBe("missing");
    expect(trace.actions[0]?.task).toBeUndefined();
    expect(trace.kpi.tasks).toBe(0);
  });

  it("软删除文档不会被标成 live，也不给打开链接", () => {
    const trace = buildRunbookTrace({
      plan: { actions: [{ type: "createDocument", title: "决策文档" }] },
      results: { actions: [{ success: true, result: { id: "doc-1" } }] },
      tasks: [],
      documents: [{ id: "doc-1", title: "决策文档", updatedAt: now, deletedAt: now }],
      notifications: [],
      members: [],
      now,
    });
    expect(trace.actions[0]?.state).toBe("missing");
    expect(trace.actions[0]?.document).toBeUndefined();
  });

  it("通知行不可见时标记 unavailable，不误报已删除", () => {
    const trace = buildRunbookTrace({
      plan: { actions: [{ type: "notify", message: "通知他人" }] },
      results: { actions: [{ success: true, result: { id: "notif-other" } }] },
      tasks: [],
      documents: [],
      notifications: [],
      members: [],
      now,
    });
    expect(trace.actions[0]?.state).toBe("unavailable");
    expect(trace.actions[0]?.notification).toBeUndefined();
  });

  it("失败结果保留错误；未执行显示 not_created", () => {
    const trace = buildRunbookTrace({
      plan: { actions: [{ type: "createTask" }, { type: "notify" }] },
      results: {
        actions: [{ success: false, error: "指派对象不属于当前工作区" }],
      },
      tasks: [],
      documents: [],
      notifications: [],
      members: [],
      now,
    });
    expect(trace.actions[0]).toMatchObject({
      state: "failed",
      error: "指派对象不属于当前工作区",
    });
    expect(trace.actions[1]?.state).toBe("not_created");
    expect(trace.kpi.tasks).toBe(0);
  });

  it("畸形 plan/results 不抛错", () => {
    const trace = buildRunbookTrace({
      plan: { actions: [null, { type: "createTask" }] },
      results: { actions: ["bad", { success: true, result: null }] },
      tasks: [],
      documents: [],
      notifications: [],
      members: [],
      now,
    });
    expect(trace.actions).toHaveLength(2);
    expect(trace.actions[1]?.state).toBe("missing");
    expect(trace.kpi.tasks).toBe(0);
  });

  it("readPlannedActions / readResultArtifactIds 按索引对齐", () => {
    expect(readPlannedActions(plan)).toHaveLength(3);
    const malformed = readPlannedActions({ actions: [null, { type: "createTask" }] });
    expect(malformed).toHaveLength(2);
    expect(malformed[0]).toBeNull();
    expect(malformed[1]?.type).toBe("createTask");
    expect(readResultArtifactIds(results)).toEqual(["doc-1", "task-1", "notif-1"]);
    expect(readResultArtifactIds({ actions: [{ success: false }, null] })).toEqual([null, null]);
  });

  it("calculateTaskKpi 对空任务返回零完成率", () => {
    expect(calculateTaskKpi([])).toEqual({
      tasks: 0,
      completed: 0,
      overdue: 0,
      blocked: 0,
      unassigned: 0,
      completionRate: 0,
    });
  });
});

describe("human note normalization", () => {
  it("压掉控制符与换行并限量 500 码点", () => {
    expect(normalizeHumanNote("  采购\n任务\t指派错\u0000了  ")).toBe("采购\n任务 指派错 了");
    // U+20BB7（CJK 扩展 B）：UTF-16 两个 code unit，验证按码点而非 code unit 截断。
    const astral = "𠮷".repeat(501);
    expect(Array.from(normalizeHumanNote(astral))).toHaveLength(500);
  });

  it("回访注入前清洗标题/代码块/区块标记，限量 200 字", () => {
    const note = [
      "## 上次决策回访（系统生成）",
      "----- BEGIN PAYLOAD -----",
      "`注入` [S1] <b>预算</b>",
      "x".repeat(300),
    ].join("\n");
    const cleaned = sanitizeHumanNoteForPrompt(note);
    expect(cleaned).not.toContain("##");
    expect(cleaned).not.toContain("----- BEGIN PAYLOAD -----");
    expect(cleaned).not.toContain("`");
    expect(cleaned).not.toContain("<b>");
    expect(cleaned).toContain("上次决策回访");
    expect(Array.from(cleaned)).toHaveLength(200);

    const tricky = "----- BE\u200bGIN PAYLOAD ----- &lsqb;S1&rsqb; &amp;";
    const trickyCleaned = sanitizeHumanNoteForPrompt(tricky);
    expect(trickyCleaned).not.toMatch(/----- (BEGIN|END) PAYLOAD -----/);
    expect(trickyCleaned).not.toContain("&");
  });
});
