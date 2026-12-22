// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import DecisionCockpitPanel from "@/components/ai/DecisionCockpitPanel";

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  t: (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}));
vi.mock("@/lib/api", () => ({ api: mocks.api }));
vi.mock("next-intl", () => ({ useTranslations: () => mocks.t }));

const overview = {
  totals: {
    executions: 3,
    done: 2,
    failed: 1,
    rolledBack: 0,
    pending: 0,
    weekly: 2,
    corrected: 1,
    correctedDone: 1,
    correctionRate: 50,
    successRate: 67,
    rollbackRate: 0,
    truncated: false,
    followUpAttempts: 2,
    followUpHits: 1,
    followUpRate: 50,
  },
  tasks: { tasks: 4, completed: 2, overdue: 1, blocked: 1, unassigned: 1, completionRate: 50 },
  weeks: [
    {
      week: "2026-11-23",
      executions: 1,
      tasks: 2,
      completed: 1,
      overdue: 0,
      blocked: 0,
      unassigned: 0,
      completionRate: 50,
      followUpAttempts: 1,
      followUpHits: 0,
      followUpRate: 0,
    },
    {
      week: "2026-11-30",
      executions: 2,
      tasks: 2,
      completed: 1,
      overdue: 1,
      blocked: 1,
      unassigned: 1,
      completionRate: 50,
      followUpAttempts: 1,
      followUpHits: 1,
      followUpRate: 100,
    },
  ],
  attention: [
    {
      executionId: "execution-1",
      delegationId: "weekly-2026-11-30",
      executionStatus: "done",
      taskId: "task-1",
      title: "复核预算",
      status: "in_progress",
      priority: "high",
      dueDate: "2026-11-30T00:00:00.000Z",
      overdue: true,
      blocked: true,
      blockedReason: "等预算",
      assigneeId: "user-1",
      assigneeName: "张三",
      reason: "blocked",
    },
  ],
  recent: [
    {
      id: "execution-1",
      delegationId: "weekly-2026-11-30",
      status: "done",
      summary: "预算决策",
      hasHumanNote: true,
      createdAt: "2026-12-01T08:00:00.000Z",
      finishedAt: "2026-12-01T09:00:00.000Z",
    },
    {
      id: "execution-2",
      delegationId: "weekly-2026-11-23",
      status: "dead_letter",
      summary: "失败决策",
      hasHumanNote: false,
      createdAt: "2026-11-24T08:00:00.000Z",
      finishedAt: null,
    },
  ],
};

describe("DecisionCockpitPanel", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.api.mockResolvedValue(overview);
  });

  it("展示 KPI、周趋势、需关注任务与最近执行", async () => {
    render(<DecisionCockpitPanel wid="wid-1" />);

    expect(await screen.findByText("cockpitTitle")).toBeInTheDocument();
    expect(screen.getByText("cockpitCompletion")).toBeInTheDocument();
    expect(
      screen.getByText(
        'cockpitHealthSummary:{"successRate":67,"rollbackRate":0,"correctedDone":1,"correctionRate":50,"done":2}',
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText('cockpitFollowUpSummary:{"rate":50,"hits":1,"attempts":2}'),
    ).toBeInTheDocument();
    expect(screen.getAllByText("50%").length).toBeGreaterThan(0);
    expect(screen.getByText("trendTitle")).toBeInTheDocument();
    expect(screen.getByText("attentionTitle")).toBeInTheDocument();
    expect(screen.getByText("复核预算")).toBeInTheDocument();
    expect(screen.getByText('blockedReason:{"reason":"等预算"}')).toBeInTheDocument();
    expect(screen.getByText("cockpitHasNote")).toBeInTheDocument();
    const runbookLinks = screen.getAllByRole("link", { name: "openRunbook" });
    expect(runbookLinks.some((link) => link.closest("li")?.textContent?.includes("预算决策"))).toBe(
      true,
    );
  });

  it("需关注任务链接分别指向台账与任务", async () => {
    render(<DecisionCockpitPanel wid="wid-1" />);

    const links = await screen.findAllByRole("link", { name: "openRunbook" });
    expect(links[0]).toHaveAttribute("href", "/w/wid-1/assistant/executions/execution-1");
    expect(screen.getByRole("link", { name: "openTask" })).toHaveAttribute(
      "href",
      "/w/wid-1/task/task-1",
    );
  });

  it("窗口截断时显示提示", async () => {
    mocks.api.mockResolvedValue({
      ...overview,
      totals: { ...overview.totals, truncated: true },
    });
    render(<DecisionCockpitPanel wid="wid-1" />);

    expect(await screen.findByText(/cockpitTruncated/)).toBeInTheDocument();
  });

  it("空工作区显示空态而不是伪造数据", async () => {
    mocks.api.mockResolvedValue({
      totals: {
        executions: 0,
        done: 0,
        failed: 0,
        rolledBack: 0,
        pending: 0,
        weekly: 0,
        corrected: 0,
        correctedDone: 0,
        correctionRate: 0,
        successRate: 0,
        rollbackRate: 0,
        truncated: false,
        followUpAttempts: 0,
        followUpHits: 0,
        followUpRate: null,
      },
      tasks: { tasks: 0, completed: 0, overdue: 0, blocked: 0, unassigned: 0, completionRate: 0 },
      weeks: overview.weeks.map((week) => ({
        ...week,
        executions: 0,
        tasks: 0,
        completed: 0,
        overdue: 0,
        blocked: 0,
        unassigned: 0,
        completionRate: 0,
        followUpAttempts: 0,
        followUpHits: 0,
        followUpRate: null,
      })),
      attention: [],
      recent: [],
    });
    render(<DecisionCockpitPanel wid="wid-1" />);

    expect(await screen.findByText("attentionEmpty")).toBeInTheDocument();
    expect(screen.getAllByText("cockpitEmpty").length).toBeGreaterThan(0);
    expect(screen.getByText("cockpitFollowUpEmpty")).toBeInTheDocument();
  });
});
