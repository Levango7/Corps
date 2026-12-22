import { describe, expect, it } from "vitest";
import {
  buildExecutionOverview,
  overviewWindowStart,
  type OverviewExecutionRow,
} from "@/lib/ai/execution/overview";
import type { RunbookTaskRow } from "@/lib/ai/execution/runbook";

const now = new Date("2026-12-04T12:00:00.000Z");

function task(overrides: Partial<RunbookTaskRow> & { id: string }): RunbookTaskRow {
  return {
    title: overrides.id,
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

function execution(
  overrides: Partial<OverviewExecutionRow> & { id: string },
): OverviewExecutionRow {
  return {
    delegationId: `deleg-${overrides.id}`,
    status: "done",
    plan: { summary: "决策", reasoning: "", actions: [] },
    results: null,
    humanNote: null,
    corrections: [],
    createdAt: now,
    finishedAt: now,
    ...overrides,
  };
}

describe("decision cockpit overview", () => {
  it("8 周窗口起点是当前周之前的第 7 个 UTC 周一", () => {
    expect(overviewWindowStart(now)).toEqual(new Date("2026-10-12T00:00:00.000Z"));
    expect(overviewWindowStart(now, 1)).toEqual(new Date("2026-11-30T00:00:00.000Z"));
  });

  it("truncated 标记透传到 totals", () => {
    expect(
      buildExecutionOverview({
        executions: [],
        tasks: [],
        members: [],
        now,
        truncated: true,
      }).totals.truncated,
    ).toBe(true);
    expect(
      buildExecutionOverview({
        executions: [],
        tasks: [],
        members: [],
        now,
      }).totals.truncated,
    ).toBe(false);
  });

  const executions: OverviewExecutionRow[] = [
    execution({
      id: "e-current",
      delegationId: "weekly-2026-11-30",
      createdAt: new Date("2026-12-01T08:00:00.000Z"),
      humanNote: "下周复核预算",
      corrections: [
        {
          id: "correction-1",
          at: now.toISOString(),
          by: "u-1",
          byName: "张三",
          taskId: "t-done",
          taskTitle: "已完成任务",
          action: "reschedule",
          reason: "调整截止日",
          from: { assigneeId: null, assigneeName: null, dueDate: null, status: "todo" },
          to: {
            assigneeId: null,
            assigneeName: null,
            dueDate: now.toISOString(),
            status: "todo",
          },
        },
      ],
      plan: {
        summary: "本周预算决策",
        reasoning: "",
        actions: [{ type: "createTask", title: "复核预算" }],
      },
      results: { actions: [{ success: true, result: { id: "t-done" } }] },
    }),
    execution({
      id: "e-last",
      delegationId: "weekly-2026-11-23",
      createdAt: new Date("2026-11-24T08:00:00.000Z"),
      plan: {
        summary: "上周交付决策",
        reasoning: "",
        actions: [
          { type: "createTask", title: "补交付" },
          { type: "createTask", title: "对齐口径" },
        ],
      },
      results: {
        actions: [
          { success: true, result: { id: "t-overdue" } },
          { success: true, result: { id: "t-blocked" } },
        ],
      },
    }),
    execution({
      id: "e-dead",
      delegationId: "weekly-2026-11-23-dead",
      status: "dead_letter",
      createdAt: new Date("2026-11-25T08:00:00.000Z"),
      results: null,
    }),
    execution({
      id: "e-rolled",
      delegationId: "weekly-2026-11-23-rolled",
      status: "rolled_back",
      createdAt: new Date("2026-11-26T08:00:00.000Z"),
      plan: {
        summary: "已撤销",
        reasoning: "",
        actions: [{ type: "createTask", title: "已删除任务" }],
      },
      results: { actions: [{ success: true, result: { id: "t-deleted" } }] },
    }),
    execution({
      id: "e-pending",
      delegationId: "pending-1",
      status: "pending",
      createdAt: new Date("2026-12-03T08:00:00.000Z"),
    }),
  ];

  const tasks: RunbookTaskRow[] = [
    task({ id: "t-done", title: "已完成任务", status: "done" }),
    task({
      id: "t-overdue",
      title: "逾期任务",
      dueDate: new Date("2026-11-30T00:00:00.000Z"),
    }),
    task({
      id: "t-blocked",
      title: "阻塞任务",
      status: "in_progress",
      assigneeId: "u-1",
      blocked: true,
      blockedReason: "等预算",
    }),
  ];

  it("聚合执行状态、任务 KPI、周趋势与需关注任务", () => {
    const overview = buildExecutionOverview({
      executions,
      tasks,
      members: [{ userId: "u-1", name: "张三" }],
      now,
    });

    expect(overview.totals).toEqual({
      executions: 5,
      done: 2,
      failed: 1,
      rolledBack: 1,
      pending: 1,
      weekly: 4,
      corrected: 1,
      correctedDone: 1,
      correctionRate: 50,
      successRate: 50,
      rollbackRate: 33,
      truncated: false,
      followUpAttempts: 0,
      followUpHits: 0,
      followUpRate: null,
    });
    expect(overview.tasks).toEqual({
      tasks: 3,
      completed: 1,
      overdue: 1,
      blocked: 1,
      unassigned: 1,
      completionRate: 33,
    });
    expect(overview.weeks).toHaveLength(8);
    expect(overview.weeks.at(-1)).toEqual({
      week: "2026-11-30",
      executions: 2,
      tasks: 1,
      completed: 1,
      overdue: 0,
      blocked: 0,
      unassigned: 0,
      completionRate: 100,
      followUpAttempts: 0,
      followUpHits: 0,
      followUpRate: null,
    });
    expect(overview.weeks.find((week) => week.week === "2026-11-23")?.executions).toBe(3);
    expect(overview.attention.map((item) => item.reason)).toEqual(["blocked", "overdue"]);
    expect(overview.attention[0]?.assigneeName).toBe("张三");
    expect(overview.recent[0]).toMatchObject({
      id: "e-current",
      summary: "本周预算决策",
      hasHumanNote: true,
    });
    expect(overview.recent.find((item) => item.id === "e-current")?.hasHumanNote).toBe(true);
    expect(JSON.stringify(overview)).not.toContain("下周复核预算");
  });

  it("删除任务不计入 KPI；空周保留为 0", () => {
    const overview = buildExecutionOverview({
      executions: [executions[0]!],
      tasks: [task({ id: "t-done", title: "已完成任务", status: "done", deletedAt: now })],
      members: [],
      now,
    });
    expect(overview.tasks.tasks).toBe(0);
    expect(overview.tasks.completionRate).toBe(0);
    expect(overview.weeks).toHaveLength(8);
    expect(overview.weeks.at(-1)).toMatchObject({ week: "2026-11-30", executions: 1, tasks: 0 });
    expect(
      overview.weeks
        .filter((week) => week.week !== "2026-11-30")
        .every((week) => week.executions === 0),
    ).toBe(true);
    expect(overview.attention).toEqual([]);
  });

  it("人工纠偏率只以 done 为分母，rolled_back / dead_letter 的纠偏不算分子", () => {
    const corrections = executions[0]!.corrections;
    const overview = buildExecutionOverview({
      executions: [
        execution({ id: "done-plain" }),
        execution({ id: "done-corrected", corrections }),
        execution({ id: "dead-corrected", status: "dead_letter", corrections }),
        execution({ id: "rolled-corrected", status: "rolled_back", corrections }),
      ],
      tasks: [],
      members: [],
      now,
    });
    expect(overview.totals.corrected).toBe(3);
    expect(overview.totals.correctedDone).toBe(1);
    expect(overview.totals.correctionRate).toBe(50);
  });

  it("畸形 plan/results 与超限 attention 不抛错", () => {
    const malformed: OverviewExecutionRow = execution({
      id: "e-bad",
      plan: null,
      results: { actions: "bad" },
      createdAt: new Date("2026-12-02T08:00:00.000Z"),
    });
    const many = Array.from({ length: 30 }, (_, index) =>
      task({
        id: `t-${index}`,
        title: `任务${index}`,
        dueDate: new Date("2026-11-30T00:00:00.000Z"),
      }),
    );
    const plan = {
      summary: "批量",
      reasoning: "",
      actions: many.map(() => ({ type: "createTask" })),
    };
    const run: OverviewExecutionRow = execution({
      id: "e-many",
      plan,
      results: {
        actions: many.map((row) => ({ success: true, result: { id: row.id } })),
      },
    });
    const overview = buildExecutionOverview({
      executions: [malformed, run],
      tasks: many,
      members: [],
      now,
      attentionLimit: 5,
    });
    expect(overview.totals.executions).toBe(2);
    expect(overview.tasks.tasks).toBe(30);
    expect(overview.attention).toHaveLength(5);
  });

  it("同一任务出现在多次执行时只列为一条关注项", () => {
    const shared = task({
      id: "t-shared",
      title: "共享任务",
      dueDate: new Date("2026-11-30T00:00:00.000Z"),
    });
    const plan = {
      summary: "共享",
      reasoning: "",
      actions: [{ type: "createTask" }],
    };
    const results = { actions: [{ success: true, result: { id: "t-shared" } }] };
    const overview = buildExecutionOverview({
      executions: [execution({ id: "e1", plan, results }), execution({ id: "e2", plan, results })],
      tasks: [shared],
      members: [],
      now,
    });
    expect(overview.attention).toHaveLength(1);
    expect(overview.tasks.tasks).toBe(2);
  });

  it("周回访覆盖率只统计带服务端标记的周决策，旧记录与畸形标记不进分母", () => {
    const weekly = (
      id: string,
      delegationId: string,
      marker: unknown,
      createdAt = new Date("2026-12-01T08:00:00.000Z"),
    ) =>
      execution({
        id,
        delegationId,
        createdAt,
        plan: { summary: id, reasoning: "", actions: [], ...(marker as object) },
      });
    const overview = buildExecutionOverview({
      executions: [
        weekly("hit", "weekly-2026-11-30", {
          followUpWeek: "weekly-2026-11-23",
          followUpHit: true,
        }),
        weekly("miss", "weekly-2026-11-30", {
          followUpWeek: "weekly-2026-11-23",
          followUpHit: false,
        }),
        weekly(
          "last-week",
          "weekly-2026-11-23",
          { followUpWeek: "weekly-2026-11-16", followUpHit: true },
          new Date("2026-11-24T08:00:00.000Z"),
        ),
        // 升级前的旧记录：没有标记，不进分母，也不应被当成 miss。
        weekly("legacy", "weekly-2026-11-30", {}),
        // 非周决策即使带了同名字段也不计入。
        weekly("ordinary", "deleg-ordinary", {
          followUpWeek: "weekly-2026-11-23",
          followUpHit: true,
        }),
        weekly("bad-week", "weekly-2026-11-30", {
          followUpWeek: "上周",
          followUpHit: true,
        }),
        weekly("bad-hit", "weekly-2026-11-30", {
          followUpWeek: "weekly-2026-11-23",
          followUpHit: "yes",
        }),
      ],
      tasks: [],
      members: [],
      now,
    });

    expect(overview.totals.followUpAttempts).toBe(3);
    expect(overview.totals.followUpHits).toBe(2);
    expect(overview.totals.followUpRate).toBe(67);
    const current = overview.weeks.find((week) => week.week === "2026-11-30");
    expect(current).toMatchObject({ followUpAttempts: 2, followUpHits: 1, followUpRate: 50 });
    const previous = overview.weeks.find((week) => week.week === "2026-11-23");
    expect(previous).toMatchObject({ followUpAttempts: 1, followUpHits: 1, followUpRate: 100 });
    expect(overview.weeks.find((week) => week.week === "2026-11-16")).toMatchObject({
      followUpAttempts: 0,
      followUpHits: 0,
      followUpRate: null,
    });
  });

  it("没有周回访样本时覆盖率为 null（不是 0%）", () => {
    const overview = buildExecutionOverview({ executions: [], tasks: [], members: [], now });
    expect(overview.totals).toMatchObject({
      followUpAttempts: 0,
      followUpHits: 0,
      followUpRate: null,
    });
    expect(overview.weeks.every((week) => week.followUpRate === null)).toBe(true);
  });
});
