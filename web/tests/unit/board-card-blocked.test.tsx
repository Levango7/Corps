// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { createRef } from "react";
import type { Task } from "@/lib/types";

vi.mock("next-intl", () => {
  const cache = new Map<string, (key: string, vars?: Record<string, unknown>) => string>();
  const useTranslations = (ns: string) => {
    let fn = cache.get(ns);
    if (!fn) {
      const created = (key: string, vars?: Record<string, unknown>) =>
        vars ? `${ns}:${key}:${JSON.stringify(vars)}` : `${ns}:${key}`;
      cache.set(ns, created);
      fn = created;
    }
    return fn;
  };
  return { useTranslations };
});

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

import { BoardCard } from "@/components/board-parts";

afterEach(cleanup);

function blockedTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "task-1",
    title: "被阻塞的任务",
    status: "todo",
    priority: "medium",
    blocked: true,
    blockedReason: "等待外部确认",
    labels: [],
    ...overrides,
  } as unknown as Task;
}

const cardProps = {
  wid: "ws-1",
  draggingId: null,
  setDraggingId: vi.fn(),
  dragStartRef: createRef<{ x: number; y: number } | null>() as unknown as React.RefObject<{
    x: number;
    y: number;
  } | null>,
  selected: false,
  selectionMode: false,
  onToggleSelect: vi.fn(),
  onDropOnTask: vi.fn(),
  onMoveByStep: vi.fn(async () => {}),
};

describe("BoardCard 阻塞徽标无障碍文本", () => {
  it("被阻塞任务渲染 sr-only 的 blockedBadge 文本（读屏可读）", () => {
    render(<BoardCard {...cardProps} task={blockedTask()} />);
    expect(screen.getByText("task:blockedBadge")).toBeInTheDocument();
  });

  it("未阻塞任务不渲染 blockedBadge", () => {
    render(<BoardCard {...cardProps} task={blockedTask({ blocked: false })} />);
    expect(screen.queryByText("task:blockedBadge")).toBeNull();
  });
});
