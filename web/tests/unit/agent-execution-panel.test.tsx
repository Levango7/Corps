// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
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

describe("AgentExecutionPanel", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("完成态显示真实产物链接", async () => {
    mocks.api.mockResolvedValue({ items: [{ ...base, status: "done" }] });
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
    mocks.api.mockResolvedValue({ items: [{ ...base, status: "rolled_back" }] });
    render(<AgentExecutionPanel wid="wid-1" />);
    await waitFor(() => expect(screen.getByText("statusRolledBack")).toBeInTheDocument());
    expect(screen.queryByRole("link", { name: "documentLink" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "taskLink" })).not.toBeInTheDocument();
  });
});
