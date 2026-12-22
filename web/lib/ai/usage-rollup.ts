/**
 * AI 用量成本归因汇总（纯函数）。
 *
 * 口径：
 *  - calls / tokens 包含全部记录；
 *  - cost 只汇总 costPriced=true 的已定价记录；
 *  - 未定价（costPriced=false）的调用数与 Token 单独列入 unpricedCalls / unpricedTokens，
 *    不进入成本、不按其他模型费率猜测。
 */
export interface UsageRollupRow {
  costPriced: boolean;
  calls: number;
  tokens: number;
  cost: number;
}

export interface UsageCostSummary {
  calls: number;
  tokens: number;
  cost: number;
  unpricedCalls: number;
  unpricedTokens: number;
}

export interface UsageCapabilitySummary extends UsageCostSummary {
  capability: string;
}

export function summarizeUsageRows(rows: readonly UsageRollupRow[]): UsageCostSummary {
  const total: UsageCostSummary = {
    calls: 0,
    tokens: 0,
    cost: 0,
    unpricedCalls: 0,
    unpricedTokens: 0,
  };
  for (const row of rows) {
    total.calls += row.calls;
    total.tokens += row.tokens;
    if (row.costPriced) {
      total.cost += row.cost;
    } else {
      total.unpricedCalls += row.calls;
      total.unpricedTokens += row.tokens;
    }
  }
  return total;
}

export function summarizeUsageByCapability(
  rows: readonly (UsageRollupRow & { capability: string })[],
): UsageCapabilitySummary[] {
  const groups = new Map<string, UsageCapabilitySummary>();
  for (const row of rows) {
    let group = groups.get(row.capability);
    if (!group) {
      group = {
        capability: row.capability,
        calls: 0,
        tokens: 0,
        cost: 0,
        unpricedCalls: 0,
        unpricedTokens: 0,
      };
      groups.set(row.capability, group);
    }
    group.calls += row.calls;
    group.tokens += row.tokens;
    if (row.costPriced) {
      group.cost += row.cost;
    } else {
      group.unpricedCalls += row.calls;
      group.unpricedTokens += row.tokens;
    }
  }
  return [...groups.values()].sort(
    (left, right) => right.calls - left.calls || left.capability.localeCompare(right.capability),
  );
}
