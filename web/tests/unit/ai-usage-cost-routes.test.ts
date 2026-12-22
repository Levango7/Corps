import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getUserId: vi.fn(),
  checkRateLimit: vi.fn(),
  getWorkspaceContextV2: vi.fn(),
  runWithWorkspace: vi.fn(),
  authFailure: vi.fn(),
  checkAiUsageLimit: vi.fn(),
  groupBy: vi.fn(),
  aggregate: vi.fn(),
  findMany: vi.fn(),
  findFirst: vi.fn(),
}));

vi.mock("@/lib/ai/shared", () => ({
  getUserId: mocks.getUserId,
  unauthorizedResponse: vi.fn(),
}));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: mocks.checkRateLimit }));
vi.mock("@/lib/auth", () => ({
  getWorkspaceContextV2: mocks.getWorkspaceContextV2,
  runWithWorkspace: mocks.runWithWorkspace,
}));
vi.mock("@/lib/auth-response", () => ({ authFailure: mocks.authFailure }));
vi.mock("@/lib/red-metrics", () => ({ withRed: (fn: unknown) => fn }));
vi.mock("@/lib/api-messages", () => ({ apiMsg: (_req: unknown, key: string) => key }));
vi.mock("@/lib/ai/usage-limit", () => ({ checkAiUsageLimit: mocks.checkAiUsageLimit }));

import { GET as getStats } from "@/app/api/v1/ai/usage/stats/route";
import { GET as getDashboard } from "@/app/api/v1/ai/usage/dashboard/route";

const wid = "00000000-0000-4000-8000-000000000001";
const tx = {
  aiUsageLog: {
    groupBy: mocks.groupBy,
    aggregate: mocks.aggregate,
    findMany: mocks.findMany,
  },
  aiUsageLimit: { findFirst: mocks.findFirst },
};

type GroupByArgs = { by: string[]; where: Record<string, unknown> };
type GroupRow = {
  costPriced: boolean;
  capability?: string;
  _count: number;
  _sum: { totalTokens: number | null; cost: number | null };
};

const totals: GroupRow[] = [
  { costPriced: true, _count: 3, _sum: { totalTokens: 1000, cost: 0.12 } },
  { costPriced: false, _count: 2, _sum: { totalTokens: 500, cost: 99 } },
];
const byCapability: GroupRow[] = [
  {
    costPriced: true,
    capability: "assistant-chat",
    _count: 2,
    _sum: { totalTokens: 800, cost: 0.1 },
  },
  {
    costPriced: false,
    capability: "assistant-chat",
    _count: 1,
    _sum: { totalTokens: 200, cost: 0 },
  },
  {
    costPriced: true,
    capability: "task_breakdown",
    _count: 1,
    _sum: { totalTokens: 200, cost: 0.02 },
  },
  {
    costPriced: false,
    capability: "task_breakdown",
    _count: 1,
    _sum: { totalTokens: 300, cost: 0 },
  },
];

function statsRequest() {
  return new Request(`http://localhost/api/v1/ai/usage/stats?workspaceId=${wid}`) as never;
}

function dashboardRequest() {
  return new Request(`http://localhost/api/v1/ai/usage/dashboard?workspaceId=${wid}`) as never;
}

describe("AI usage cost attribution routes", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getUserId.mockResolvedValue("user-1");
    mocks.checkRateLimit.mockResolvedValue(null);
    mocks.getWorkspaceContextV2.mockResolvedValue({ ok: true, member: { role: "member" } });
    mocks.authFailure.mockReturnValue({ status: 403 });
    mocks.checkAiUsageLimit.mockResolvedValue({ ok: true });
    mocks.runWithWorkspace.mockImplementation(
      async (_wid: string, fn: (client: typeof tx) => Promise<unknown>) => fn(tx),
    );
    mocks.aggregate.mockResolvedValue({ _avg: { durationMs: 120 } });
    mocks.findMany.mockResolvedValue([]);
    mocks.findFirst.mockResolvedValue(null);
  });

  it("stats: 成本只含已定价，unpriced 次数 / Token 单独汇总且按能力合并", async () => {
    mocks.groupBy.mockImplementation(async (args: GroupByArgs) =>
      args.by.length === 1 ? totals : byCapability,
    );

    const response = await getStats(statsRequest());
    expect(response.status).toBe(200);
    const body = await response.json();

    expect(body.data).toMatchObject({
      totalCalls: 5,
      totalTokens: 1500,
      totalCost: 0.12,
      unpricedCalls: 2,
      unpricedTokens: 500,
      avgDurationMs: 120,
    });
    expect(body.data.byCapability).toEqual([
      {
        capability: "assistant-chat",
        calls: 3,
        tokens: 1000,
        cost: 0.1,
        unpricedCalls: 1,
        unpricedTokens: 200,
      },
      {
        capability: "task_breakdown",
        calls: 2,
        tokens: 500,
        cost: 0.02,
        unpricedCalls: 1,
        unpricedTokens: 300,
      },
    ]);
    expect(mocks.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({ by: ["costPriced"], where: { workspaceId: wid } }),
    );
  });

  it("dashboard: today / month / topCapabilities 都按定价状态拆分", async () => {
    mocks.groupBy
      .mockResolvedValueOnce([
        { costPriced: true, _count: 1, _sum: { totalTokens: 200, cost: 0.05 } },
        { costPriced: false, _count: 1, _sum: { totalTokens: 100, cost: 0 } },
      ])
      .mockResolvedValueOnce([
        { costPriced: true, _count: 6, _sum: { totalTokens: 4200, cost: 1.2 } },
        { costPriced: false, _count: 4, _sum: { totalTokens: 800, cost: 0 } },
      ])
      .mockResolvedValueOnce(byCapability);
    mocks.findMany.mockResolvedValue([
      {
        id: "log-unpriced",
        capability: "assistant-chat",
        model: "glm-4",
        totalTokens: 100,
        cost: 0,
        costPriced: false,
        durationMs: 10,
        success: true,
        createdAt: new Date().toISOString(),
      },
    ]);

    const response = await getDashboard(dashboardRequest());
    expect(response.status).toBe(200);
    const body = await response.json();

    expect(body.data.today).toMatchObject({
      calls: 2,
      tokens: 300,
      cost: 0.05,
      unpricedCalls: 1,
      unpricedTokens: 100,
    });
    expect(body.data.month).toMatchObject({
      calls: 10,
      tokens: 5000,
      cost: 1.2,
      unpricedCalls: 4,
      unpricedTokens: 800,
    });
    expect(body.data.topCapabilities).toEqual([
      {
        capability: "assistant-chat",
        calls: 3,
        tokens: 1000,
        cost: 0.1,
        unpricedCalls: 1,
        unpricedTokens: 200,
      },
      {
        capability: "task_breakdown",
        calls: 2,
        tokens: 500,
        cost: 0.02,
        unpricedCalls: 1,
        unpricedTokens: 300,
      },
    ]);
    expect(body.data.recentLogs[0].costPriced).toBe(false);
  });
});
