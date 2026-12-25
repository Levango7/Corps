// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import AgentExecutionPanel from "@/components/ai/AgentExecutionPanel";

const mocks = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: mocks.api }));
vi.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}));

const base = {
  id: "execution-1",
  delegationId: "delegation-1",
  input: "形成决策",
  plan: {
    summary: "完成决策",
    reasoning: "执行文档、任务和通知",
    actions: [{ type: "createDocument" }, { type: "createTask" }, { type: "notify" }],
  },
  results: {
    actions: [
      { success: true, result: { id: "doc-1" } },
      { success: true, result: { id: "task-1" } },
      { success: true, result: { id: "notification-1" } },
    ],
  },
  lastError: null,
  inputTokens: 10,
  outputTokens: 5,
  createdAt: new Date().toISOString(),
  finishedAt: null,
};

function mockApi(options: {
  items?: Array<Record<string, unknown>>;
  minutes?: Array<Record<string, unknown>>;
  documents?: Array<Record<string, unknown>>;
}) {
  mocks.api.mockImplementation(async (path: string, init?: { method?: string }) => {
    if (path.includes("/meeting-minutes")) return { items: options.minutes ?? [] };
    if (path.includes("/documents")) return { items: options.documents ?? [] };
    if (path === "/api/v1/ai/execution" && init?.method === "POST") {
      return {
        ...base,
        status: "pending",
        sources: [],
      };
    }
    return { items: options.items ?? [] };
  });
}

describe("AgentExecutionPanel", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("完成态显示真实产物链接", async () => {
    mockApi({ items: [{ ...base, status: "done" }] });
    render(<AgentExecutionPanel wid="wid-1" />);
    expect(await screen.findByRole("link", { name: "documentLink" })).toHaveAttribute(
      "href",
      "/w/wid-1/documents/doc-1",
    );
    expect(screen.getByRole("link", { name: "taskLink" })).toHaveAttribute(
      "href",
      "/w/wid-1/task/task-1",
    );
  });

  it("撤销后保留历史但不保留已删除产物链接", async () => {
    mockApi({ items: [{ ...base, status: "rolled_back" }] });
    render(<AgentExecutionPanel wid="wid-1" />);
    await waitFor(() => expect(screen.getByText("statusRolledBack")).toBeInTheDocument());
    expect(screen.queryByRole("link", { name: "documentLink" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "taskLink" })).not.toBeInTheDocument();
  });

  it("选择真实会议纪要后提交 sources，而不是只提交自然语言", async () => {
    mockApi({
      minutes: [{ id: "minutes-1", title: "季度复盘", updatedAt: "2026-11-30T08:00:00.000Z" }],
      documents: [{ id: "doc-9", title: "支付总结", updatedAt: "2026-11-29T08:00:00.000Z" }],
    });
    render(<AgentExecutionPanel wid="wid-1" />);
    const meeting = await screen.findByRole("checkbox", {
      name: "sourceMeetingMinutes: 季度复盘",
    });
    fireEvent.click(meeting);
    fireEvent.change(screen.getByLabelText("inputLabel"), {
      target: { value: "根据复盘形成决策" },
    });
    fireEvent.click(screen.getByRole("button", { name: "start" }));

    await waitFor(() => {
      expect(mocks.api).toHaveBeenCalledWith(
        "/api/v1/ai/execution",
        expect.objectContaining({ method: "POST" }),
      );
    });
    const post = mocks.api.mock.calls.find(
      ([path, init]) =>
        path === "/api/v1/ai/execution" &&
        (init as { method?: string } | undefined)?.method === "POST",
    );
    expect(post).toBeDefined();
    const payload = JSON.parse((post?.[1] as { body: string }).body);
    expect(payload.sources).toEqual([{ type: "meeting_minutes", id: "minutes-1" }]);
    expect(payload.input).toBe("根据复盘形成决策");
  });

  it("执行记录显示服务端保存的来源链接", async () => {
    mockApi({
      items: [
        {
          ...base,
          status: "done",
          sources: [
            {
              type: "document",
              id: "doc-9",
              title: "支付总结",
              updatedAt: "2026-11-30T08:00:00.000Z",
              truncated: false,
            },
          ],
        },
      ],
    });
    render(<AgentExecutionPanel wid="wid-1" />);
    expect(await screen.findByRole("link", { name: "[S1] 支付总结" })).toHaveAttribute(
      "href",
      "/w/wid-1/documents/doc-9",
    );
  });

  it("移动端 compose：只渲染委托表单，不拉执行列表", async () => {
    mockApi({ items: [{ ...base, status: "done" }] });
    render(<AgentExecutionPanel wid="wid-1" section="compose" />);
    expect(await screen.findByLabelText("inputLabel")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "start" })).toBeInTheDocument();
    expect(screen.queryByText("listTitle")).not.toBeInTheDocument();
    expect(mocks.api.mock.calls.some(([path]) => path === "/api/v1/ai/execution?wid=wid-1")).toBe(
      false,
    );
  });

  it("移动端 list：只渲染紧凑执行卡片，不渲染表单", async () => {
    mockApi({ items: [{ ...base, status: "done" }] });
    render(<AgentExecutionPanel wid="wid-1" section="list" />);
    expect(await screen.findByText("完成决策")).toBeInTheDocument();
    expect(screen.queryByText("listTitle")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("inputLabel")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "openRunbook" })).toHaveAttribute(
      "href",
      "/w/wid-1/assistant/executions/execution-1",
    );
    expect(mocks.api.mock.calls.some(([path]) => String(path).includes("meeting-minutes"))).toBe(
      false,
    );
  });

  it("移动端 list：失败执行显示失败图标与原因", async () => {
    mockApi({
      items: [
        {
          ...base,
          status: "dead_letter",
          plan: { summary: "失败的委托", reasoning: "", actions: [] },
          results: null,
          lastError: "AI provider error: quota exceeded",
        },
      ],
    });
    const { container } = render(<AgentExecutionPanel wid="wid-1" section="list" />);
    expect(await screen.findByText("statusDeadLetter")).toBeInTheDocument();
    expect(container.querySelector('[data-status-icon="dead_letter"]')).not.toBeNull();
    expect(container.querySelector('[data-status-icon="done"]')).toBeNull();
    expect(screen.getByText(/quota exceeded/)).toBeInTheDocument();
    // 失败原因不再只是一行原始错误：先给分类标题与下一步建议，再保留原始错误。
    expect(screen.getByText("failureProviderTitle")).toBeInTheDocument();
    expect(screen.getByText("failureProviderHint")).toBeInTheDocument();
  });

  it("失败执行：按原因分类展示下一步建议，同时保留原始错误", async () => {
    mockApi({
      items: [
        {
          ...base,
          status: "dead_letter",
          plan: { summary: "计划被拒的委托", reasoning: "", actions: [] },
          results: null,
          lastError: "execution plan contains a disallowed action",
        },
      ],
    });
    render(<AgentExecutionPanel wid="wid-1" />);
    expect(await screen.findByText("statusDeadLetter")).toBeInTheDocument();
    expect(screen.getByText("failurePlanTitle")).toBeInTheDocument();
    expect(screen.getByText("failurePlanHint")).toBeInTheDocument();
    expect(screen.getByText("execution plan contains a disallowed action")).toBeInTheDocument();
  });

  it("onboarding 示例模式：创建示例文档、选中为来源并预填委托", async () => {
    window.history.replaceState({}, "", "/w/wid-1/assistant?example=1");
    mocks.api.mockImplementation(
      async (path: string, init?: { method?: string; body?: string }) => {
        if (path.includes("/meeting-minutes")) return { items: [] };
        if (path.includes("/documents") && init?.method === "POST") {
          return {
            id: "sample-doc-1",
            title: "exampleDocTitle",
            updatedAt: "2026-12-20T00:00:00.000Z",
          };
        }
        if (path.includes("/documents")) return { items: [] };
        return { items: [] };
      },
    );

    render(<AgentExecutionPanel wid="wid-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "exampleCreate" }));
    await waitFor(() => expect(screen.getByLabelText("inputLabel")).toHaveValue("exampleInput"));
    expect(screen.getByRole("checkbox", { name: "sourceDocument: exampleDocTitle" })).toBeChecked();
    expect(screen.getByText("exampleReady")).toBeInTheDocument();

    const docPost = mocks.api.mock.calls.find(
      ([path, init]) =>
        String(path).includes("/documents") &&
        (init as { method?: string } | undefined)?.method === "POST",
    );
    expect(JSON.parse((docPost?.[1] as { body: string }).body)).toEqual({
      title: "exampleDocTitle",
      markdown: "exampleDocMarkdown",
    });
  });

  it.each(["all", "list"] as const)(
    "回滚 409：%s 视图在对应执行卡片内显示服务端解释，而不是顶部通用错误",
    async (section) => {
      const item = { ...base, status: "done" };
      mocks.api.mockImplementation(async (path: string, init?: { method?: string }) => {
        if (path.includes("/rollback") && init?.method === "POST") {
          throw new Error(
            "无法整笔撤销：后续任务在本次执行后被修改（如改派、改期或更改状态）。请到任务中手动处理。",
          );
        }
        if (path.includes("/meeting-minutes")) return { items: [] };
        if (path.includes("/documents")) return { items: [] };
        return { items: [item] };
      });
      const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
      try {
        render(<AgentExecutionPanel wid="wid-1" section={section} />);
        fireEvent.click(await screen.findByRole("button", { name: "rollback" }));
        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent("无法整笔撤销：后续任务在本次执行后被修改");
        expect(alert.closest("article")).not.toBeNull();
      } finally {
        confirmSpy.mockRestore();
      }
    },
  );
});
