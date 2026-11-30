// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import DecisionLoopPanel from "@/components/ai/DecisionLoopPanel";

const mocks = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: mocks.api }));
vi.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}));

const schedule = {
  id: "loop-1",
  enabled: true,
  nextRunAt: "2026-12-07T01:00:00.000Z",
  lastRunAt: "2026-12-01T01:00:00.000Z",
  lastExecutionId: "execution-1",
  lastError: null,
};

describe("DecisionLoopPanel", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("加载计划、保存启用和立即运行都调用真实 API", async () => {
    mocks.api.mockImplementation(async (path: string, init?: { method?: string }) => {
      if (path.includes("/schedule/run") && init?.method === "POST") {
        return { id: "execution-1" };
      }
      if (path.includes("/schedule") && init?.method === "PUT") {
        return { schedule };
      }
      return { schedule: null };
    });

    render(<DecisionLoopPanel wid="wid-1" />);
    expect(await screen.findByRole("heading", { name: "title" })).toBeInTheDocument();
    await waitFor(() =>
      expect(mocks.api).toHaveBeenCalledWith("/api/v1/ai/execution/schedule?wid=wid-1"),
    );

    fireEvent.click(screen.getByRole("button", { name: "enable" }));
    await waitFor(() =>
      expect(mocks.api).toHaveBeenCalledWith(
        "/api/v1/ai/execution/schedule",
        expect.objectContaining({ method: "PUT" }),
      ),
    );
    expect(await screen.findByText("saved")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "runNow" }));
    await waitFor(() =>
      expect(mocks.api).toHaveBeenCalledWith(
        "/api/v1/ai/execution/schedule/run",
        expect.objectContaining({ method: "POST" }),
      ),
    );
    expect(await screen.findByText("queued")).toBeInTheDocument();
  });

  it("已有计划时显示下次/上次运行和最近错误", async () => {
    mocks.api.mockImplementation(async (path: string) => {
      if (path.includes("/schedule")) {
        return {
          schedule: {
            ...schedule,
            enabled: false,
            lastError: "模型超时",
          },
        };
      }
      return { schedule: null };
    });

    render(<DecisionLoopPanel wid="wid-1" />);
    expect(await screen.findByText(/nextRunLabel/)).toBeInTheDocument();
    expect(screen.getByText(/lastRunLabel/)).toBeInTheDocument();
    expect(screen.getByText(/lastError/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "pause" })).toBeDisabled();
  });
});
