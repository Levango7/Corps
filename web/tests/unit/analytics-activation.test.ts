import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * activation 判定 + 首条决策执行后的 activation_completed 写入。
 *
 * 2026-12-21 起激活口径 = 首条 decision_execution_done 且执行发起人注册 15 分钟内；
 * 不再由 create_task 触发。
 */
const h = vi.hoisted(() => ({
  runWithWorkspace: vi.fn(),
  runWithAuthOpTx: vi.fn(),
  track: vi.fn(),
  counts: new Map<string, number>(),
  createdAt: new Date(),
  userExists: true,
}));

vi.mock("@/lib/auth", () => ({
  runWithWorkspace: h.runWithWorkspace,
  runWithAuthOpTx: h.runWithAuthOpTx,
}));
vi.mock("@/lib/analytics-server", () => ({ trackServerEvent: h.track }));

import { shouldActivate, trackFirstExecutionActivation } from "@/lib/analytics-activation";

describe("shouldActivate - 布尔矩阵", () => {
  it("首条执行、未激活、15 分钟内 → true", () => {
    expect(shouldActivate({ isFirstExecution: true, minutesSinceRegister: 10, dupCount: 0 })).toBe(
      true,
    );
  });

  it("dupCount > 0（已激活过）→ false", () => {
    expect(shouldActivate({ isFirstExecution: true, minutesSinceRegister: 10, dupCount: 1 })).toBe(
      false,
    );
  });

  it("15.0 分钟边界含，15.01 不含", () => {
    expect(
      shouldActivate({ isFirstExecution: true, minutesSinceRegister: 15.0, dupCount: 0 }),
    ).toBe(true);
    expect(
      shouldActivate({ isFirstExecution: true, minutesSinceRegister: 15.01, dupCount: 0 }),
    ).toBe(false);
  });

  it("isFirstExecution = false / 负数时钟偏移", () => {
    expect(shouldActivate({ isFirstExecution: false, minutesSinceRegister: 10, dupCount: 0 })).toBe(
      false,
    );
    expect(shouldActivate({ isFirstExecution: true, minutesSinceRegister: -1, dupCount: 0 })).toBe(
      true,
    );
  });

  it("纯函数对 NaN / Infinity 不抛错", () => {
    expect(() =>
      shouldActivate({ isFirstExecution: true, minutesSinceRegister: NaN, dupCount: 0 }),
    ).not.toThrow();
    expect(() =>
      shouldActivate({ isFirstExecution: true, minutesSinceRegister: Infinity, dupCount: 0 }),
    ).not.toThrow();
  });
});

describe("trackFirstExecutionActivation", () => {
  const now = new Date("2026-12-21T00:00:00.000Z");

  beforeEach(() => {
    vi.clearAllMocks();
    h.counts.clear();
    h.createdAt = new Date(now.getTime() - 10 * 60_000);
    h.userExists = true;
    h.runWithWorkspace.mockImplementation(
      async (_wid: string, fn: (tx: unknown) => Promise<unknown>) => fn({}),
    );
    h.runWithAuthOpTx.mockImplementation(
      async (_tx: unknown, _op: string, fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          analyticsEvent: {
            count: async ({ where }: { where: { name: string } }) => h.counts.get(where.name) ?? 0,
          },
          user: {
            findUnique: async () => (h.userExists ? { createdAt: h.createdAt } : null),
          },
        }),
    );
    h.track.mockResolvedValue(undefined);
  });

  function input(delegationId = "deleg-1") {
    return {
      workspaceId: "wid-1",
      userId: "user-1",
      executionId: "execution-1",
      delegationId,
      now,
    };
  }

  it("首条 done 且注册 10 分钟内 → 写入一次 activation_completed", async () => {
    h.counts.set("decision_execution_done", 1);
    await expect(trackFirstExecutionActivation(input())).resolves.toBe(true);
    expect(h.track).toHaveBeenCalledWith({
      userId: "user-1",
      workspaceId: "wid-1",
      name: "activation_completed",
      props: { executionId: "execution-1", minutesSinceRegister: 10 },
    });
  });

  it("已有 activation_completed → 幂等跳过", async () => {
    h.counts.set("decision_execution_done", 1);
    h.counts.set("activation_completed", 1);
    await expect(trackFirstExecutionActivation(input())).resolves.toBe(false);
    expect(h.track).not.toHaveBeenCalled();
  });

  it("不是首条 done（doneCount=2）→ 不激活", async () => {
    h.counts.set("decision_execution_done", 2);
    await expect(trackFirstExecutionActivation(input())).resolves.toBe(false);
    expect(h.track).not.toHaveBeenCalled();
  });

  it("超过 15 分钟 / 找不到用户 → 不激活", async () => {
    h.counts.set("decision_execution_done", 1);
    h.createdAt = new Date(now.getTime() - 16 * 60_000);
    await expect(trackFirstExecutionActivation(input())).resolves.toBe(false);
    h.createdAt = new Date(now.getTime() - 10 * 60_000);
    h.userExists = false;
    await expect(trackFirstExecutionActivation(input())).resolves.toBe(false);
    expect(h.track).not.toHaveBeenCalled();
  });

  it("weekly-* 周期决策不作为首次主动委托激活", async () => {
    h.counts.set("decision_execution_done", 1);
    await expect(trackFirstExecutionActivation(input("weekly-2026-12-21"))).resolves.toBe(false);
    expect(h.runWithWorkspace).not.toHaveBeenCalled();
    expect(h.track).not.toHaveBeenCalled();
  });

  it("查询失败被吞掉并返回 false（不阻塞 worker）", async () => {
    h.runWithAuthOpTx.mockRejectedValueOnce(new Error("db down"));
    await expect(trackFirstExecutionActivation(input())).resolves.toBe(false);
    expect(h.track).not.toHaveBeenCalled();
  });
});
