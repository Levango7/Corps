import { describe, expect, it } from "vitest";
import {
  summarizeUsageByCapability,
  summarizeUsageRows,
  type UsageRollupRow,
} from "@/lib/ai/usage-rollup";

const row = (overrides: Partial<UsageRollupRow> = {}): UsageRollupRow => ({
  costPriced: true,
  calls: 1,
  tokens: 100,
  cost: 0.01,
  ...overrides,
});

describe("usage-rollup", () => {
  it("成本只汇总已定价行；未定价的 calls / tokens 单列", () => {
    const total = summarizeUsageRows([
      row({ calls: 2, tokens: 400, cost: 0.12 }),
      row({ costPriced: false, calls: 3, tokens: 900, cost: 99 }),
    ]);
    expect(total).toEqual({
      calls: 5,
      tokens: 1300,
      cost: 0.12,
      unpricedCalls: 3,
      unpricedTokens: 900,
    });
  });

  it("按能力合并 priced / unpriced 行并按总调用数降序", () => {
    const rows = summarizeUsageByCapability([
      { ...row({ costPriced: false, calls: 1, tokens: 50, cost: 0 }), capability: "b" },
      { ...row({ calls: 2, tokens: 200, cost: 0.05 }), capability: "b" },
      { ...row({ calls: 5, tokens: 500, cost: 0.1 }), capability: "a" },
    ]);
    expect(rows.map((item) => item.capability)).toEqual(["a", "b"]);
    expect(rows[1]).toEqual({
      capability: "b",
      calls: 3,
      tokens: 250,
      cost: 0.05,
      unpricedCalls: 1,
      unpricedTokens: 50,
    });
  });

  it("空输入返回全零，不造样本", () => {
    expect(summarizeUsageRows([])).toEqual({
      calls: 0,
      tokens: 0,
      cost: 0,
      unpricedCalls: 0,
      unpricedTokens: 0,
    });
    expect(summarizeUsageByCapability([])).toEqual([]);
  });
});
