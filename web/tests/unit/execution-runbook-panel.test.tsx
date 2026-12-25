// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import ExecutionRunbookPanel from "@/components/ai/ExecutionRunbookPanel";

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  // 稳定引用：组件把 t 放进 useCallback 依赖；每次渲染新建函数会重跑 load 并回到 loading。
  t: (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}));
vi.mock("@/lib/api", () => ({ api: mocks.api }));
vi.mock("next-intl", () => ({
  useTranslations: () => mocks.t,
}));

const detail = {
  id: "execution-1",
  delegationId: "weekly-2026-11-30",
  input: "复核预算并分配任务",
  status: "done",
  plan: { summary: "复核预算", reasoning: "因为逾期", actions: [] },
  sources: [
    {
      type: "document",
      id: "doc-source",
      title: "预算复盘",
      updatedAt: "2026-11-30T08:00:00.000Z",
      truncated: false,
    },
  ],
  humanNote: "初始备注",
  canEditNote: true,
  lastError: null,
  inputTokens: 10,
  outputTokens: 5,
  createdAt: "2026-12-01T00:00:00.000Z",
  finishedAt: "2026-12-01T00:01:00.000Z",
  trace: {
    actions: [
      {
        index: 0,
        type: "createDocument",
        title: "预算决策",
        plannedAssigneeId: null,
        state: "live",
        document: {
          id: "doc-1",
          title: "预算决策",
          updatedAt: "2026-12-01T00:01:00.000Z",
        },
      },
      {
        index: 1,
        type: "createTask",
        title: "复核预算",
        plannedAssigneeId: "user-1",
        state: "live",
        task: {
          id: "task-1",
          title: "复核预算",
          status: "todo",
          priority: "high",
          assigneeId: "user-1",
          assigneeName: "张三",
          dueDate: "2026-12-03T00:00:00.000Z",
          overdue: false,
          blocked: false,
          blockedReason: null,
          updatedAt: "2026-12-01T00:01:00.000Z",
        },
      },
      {
        index: 2,
        type: "notify",
        title: "请复核预算",
        plannedAssigneeId: null,
        state: "live",
        notification: {
          id: "notif-1",
          recipientId: "user-1",
          recipientName: "张三",
          message: "请复核预算",
          read: false,
          createdAt: "2026-12-01T00:01:00.000Z",
        },
      },
    ],
    kpi: {
      tasks: 1,
      completed: 0,
      overdue: 0,
      blocked: 0,
      unassigned: 0,
      completionRate: 0,
    },
  },
};

function mockDetail(overrides: Record<string, unknown> = {}) {
  mocks.api.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
    if (path.endsWith("/corrections") && init?.method === "POST") {
      return { correction: { id: "correction-1" } };
    }
    if (path.startsWith("/api/v1/ai/execution/execution-1") && init?.method === "PATCH") {
      const body = JSON.parse(init.body ?? "{}");
      return { id: "execution-1", humanNote: body.humanNote };
    }
    return { ...detail, ...overrides };
  });
}

describe("ExecutionRunbookPanel", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("展示 KPI、产物链接与只读来源，不渲染任务描述", async () => {
    mockDetail();
    render(<ExecutionRunbookPanel wid="wid-1" id="execution-1" />);

    expect(await screen.findByText("runbookTitle")).toBeInTheDocument();
    expect(screen.getByText("kpiTasks")).toBeInTheDocument();
    expect(screen.getByText("0%")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "openTask" })).toHaveAttribute(
      "href",
      "/w/wid-1/task/task-1",
    );
    expect(screen.getByRole("link", { name: "openDocument" })).toHaveAttribute(
      "href",
      "/w/wid-1/documents/doc-1",
    );
    expect(screen.getByRole("link", { name: "[S1] 预算复盘" })).toHaveAttribute(
      "href",
      "/w/wid-1/documents/doc-source",
    );
    expect(screen.getByLabelText("humanNoteTitle")).toHaveValue("初始备注");
  });

  it("发起人保存备注后回读服务端返回值", async () => {
    mockDetail();
    render(<ExecutionRunbookPanel wid="wid-1" id="execution-1" />);

    const note = await screen.findByLabelText("humanNoteTitle");
    fireEvent.change(note, { target: { value: "下周复核预算口径" } });
    fireEvent.click(screen.getByRole("button", { name: "humanNoteSave" }));

    await waitFor(() => {
      expect(mocks.api).toHaveBeenCalledWith(
        "/api/v1/ai/execution/execution-1",
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ wid: "wid-1", humanNote: "下周复核预算口径" }),
        }),
      );
    });
    expect(await screen.findByText("humanNoteSaved")).toBeInTheDocument();
    expect(screen.getByLabelText("humanNoteTitle")).toHaveValue("下周复核预算口径");
  });

  it("非发起人看到只读备注与提示", async () => {
    mockDetail({ canEditNote: false });
    render(<ExecutionRunbookPanel wid="wid-1" id="execution-1" />);

    expect(await screen.findByText("初始备注")).toBeInTheDocument();
    expect(screen.getByText("humanNoteReadonly")).toBeInTheDocument();
    expect(screen.queryByLabelText("humanNoteTitle")).not.toBeInTheDocument();
  });

  it("撤销后产物缺失显示已撤销，而不是从未创建", async () => {
    mockDetail({
      status: "rolled_back",
      trace: {
        actions: [{ ...detail.trace.actions[1], state: "missing", task: undefined }],
        kpi: { ...detail.trace.kpi, tasks: 0 },
      },
    });
    render(<ExecutionRunbookPanel wid="wid-1" id="execution-1" />);

    expect(await screen.findByText("stateRolledBack")).toBeInTheDocument();
    expect(screen.getByText("rollbackKpiHint")).toBeInTheDocument();
    expect(screen.queryByText("stateMissing")).not.toBeInTheDocument();
  });

  it("失败执行显示归类后的原因与下一步建议（保留原始错误）", async () => {
    mockDetail({ status: "dead_letter", lastError: "model output is not valid JSON" });
    render(<ExecutionRunbookPanel wid="wid-1" id="execution-1" />);

    expect(await screen.findByText("failureFormatTitle")).toBeInTheDocument();
    expect(screen.getByText("failureFormatHint")).toBeInTheDocument();
    expect(screen.getByText("model output is not valid JSON")).toBeInTheDocument();
  });

  it("有 tasks:update 时展示纠偏入口与历史记录", async () => {
    mockDetail({
      canCorrectTasks: true,
      canReassignTasks: false,
      corrections: [
        {
          id: "correction-1",
          at: "2026-12-02T00:00:00.000Z",
          by: "user-9",
          byName: "王五",
          taskId: "task-1",
          taskTitle: "复核预算",
          action: "reschedule",
          reason: "预算复核延后一周",
          from: {
            assigneeId: "user-1",
            assigneeName: "张三",
            dueDate: "2026-12-03T00:00:00.000Z",
            status: "todo",
          },
          to: {
            assigneeId: "user-1",
            assigneeName: "张三",
            dueDate: "2026-12-10T00:00:00.000Z",
            status: "todo",
          },
        },
      ],
    });
    render(<ExecutionRunbookPanel wid="wid-1" id="execution-1" />);

    expect(await screen.findByText("correctionHistoryTitle")).toBeInTheDocument();
    expect(screen.getByText("预算复核延后一周")).toBeInTheDocument();
    expect(screen.getByText(/correctionBy/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "correctTask" })).toBeInTheDocument();
  });

  it("改期提交携带任务 updatedAt 作为并发令牌，并回读台账", async () => {
    mockDetail({ canCorrectTasks: true, canReassignTasks: false });
    render(<ExecutionRunbookPanel wid="wid-1" id="execution-1" />);

    fireEvent.click(await screen.findByRole("button", { name: "correctTask" }));
    fireEvent.change(screen.getByLabelText("humanNoteTitle"), {
      target: { value: "未保存的备注草稿" },
    });
    fireEvent.change(screen.getByLabelText("correctionDueDate"), {
      target: { value: "2026-12-20" },
    });
    fireEvent.change(screen.getByLabelText("correctionReasonLabel"), {
      target: { value: "预算复核延后" },
    });
    fireEvent.click(screen.getByRole("button", { name: "correctionSubmit" }));

    await waitFor(() => {
      expect(mocks.api).toHaveBeenCalledWith(
        "/api/v1/ai/execution/execution-1/corrections",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({
            wid: "wid-1",
            taskId: "task-1",
            action: "reschedule",
            reason: "预算复核延后",
            expectedUpdatedAt: "2026-12-01T00:01:00.000Z",
            dueDate: "2026-12-20T00:00:00.000Z",
          }),
        }),
      );
    });
    expect(await screen.findByText("correctionSaved")).toBeInTheDocument();
    // 纠偏成功后重新 GET 会回填服务端备注；未保存的草稿必须保留，不能被回读覆盖。
    expect(screen.getByLabelText("humanNoteTitle")).toHaveValue("未保存的备注草稿");
  });

  it("没有纠偏权限时不渲染任务纠偏入口", async () => {
    mockDetail({ canCorrectTasks: false });
    render(<ExecutionRunbookPanel wid="wid-1" id="execution-1" />);

    expect(await screen.findByText("runbookTitle")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "correctTask" })).not.toBeInTheDocument();
  });
});
