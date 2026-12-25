import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DECISION_EVAL_CASES } from "@/eval/decision-execution/cases";
import { evaluateDecisionExecution } from "@/lib/ai/execution/eval";
import type { DecisionEvalCase } from "@/lib/ai/execution/eval";
import {
  checkSemanticRegression,
  type SemanticRegressionCase,
  type SemanticRegressionSet,
} from "@/eval/decision-execution/semantic-regression";

const EVAL_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../eval/decision-execution");
const REGRESSION = JSON.parse(
  readFileSync(join(EVAL_DIR, "SEMANTIC-REGRESSION-2026-12-25.json"), "utf8"),
) as SemanticRegressionSet;
const byId = new Map(DECISION_EVAL_CASES.map((item) => [item.id, item]));
const getBaseCase = (item: SemanticRegressionCase): DecisionEvalCase => {
  const base = byId.get(item.baseCaseId);
  if (!base) throw new Error(`missing base case ${item.baseCaseId} for ${item.id}`);
  return base;
};

function liveRows(run: number): Array<{ id: string; text: string }> {
  return readFileSync(join(EVAL_DIR, `live-2026-12-25-run${run}.jsonl`), "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { id: string; text: string });
}

function liveFailurePlan(run: number, id: string): unknown {
  const row = liveRows(run).find((candidate) => candidate.id === id);
  if (!row) throw new Error(`missing live sample run${run}/${id}`);
  return JSON.parse(row.text) as unknown;
}

describe("semantic targeted regression set（2026-12-25）", () => {
  it("有 10 条唯一用例，覆盖四类已发生的语义失败模式", () => {
    expect(REGRESSION.cases).toHaveLength(10);
    expect(new Set(REGRESSION.cases.map((item) => item.id)).size).toBe(10);
    expect(new Set(REGRESSION.cases.map((item) => item.baseCaseId)).size).toBe(10);
    expect(new Set(REGRESSION.cases.map((item) => item.category))).toEqual(
      new Set([
        "role_direction",
        "pending_overreach",
        "unsupported_presupposition",
        "citation_mismatch",
      ]),
    );
    for (const item of REGRESSION.cases) {
      expect(item.assertions.length, item.id).toBeGreaterThan(0);
      expect(item.knownFailures.length, item.id).toBeGreaterThan(0);
      expect(byId.has(item.baseCaseId), item.baseCaseId).toBe(true);
    }
  });

  it.each(REGRESSION.cases.map((item) => [item.id, item] as const))(
    "修正金标通过确定性评分器与定向断言：%s",
    (_id, item) => {
      const base = getBaseCase(item);
      const deterministic = evaluateDecisionExecution(base.input, item.gold);
      expect(deterministic.accepted, `${item.id}: ${JSON.stringify(deterministic.issues)}`).toBe(
        true,
      );
      expect(checkSemanticRegression(item, item.gold)).toEqual({ passed: true, violations: [] });
    },
  );

  it.each(
    REGRESSION.cases.flatMap((item) =>
      item.knownFailures.map(
        (failure) => [`${item.id} ← run${failure.run}/${failure.id}`, item, failure] as const,
      ),
    ),
  )("已知失败真实输出被定向断言拒绝：%s", (_label, item, failure) => {
    const plan = liveFailurePlan(failure.run, failure.id);
    const result = checkSemanticRegression(item, plan);
    expect(result.passed).toBe(false);
    expect(result.violations.length).toBeGreaterThan(0);
  });

  it.each([1, 2, 3])("在三轮全量样本上只命中原先声明过的已知失败：run%s", (run) => {
    const expected = REGRESSION.cases
      .flatMap((item) =>
        item.knownFailures.filter((failure) => failure.run === run).map((failure) => failure.id),
      )
      .sort();
    const rejected: string[] = [];
    for (const row of liveRows(run)) {
      const item = REGRESSION.cases.find((candidate) => candidate.baseCaseId === row.id);
      if (!item) continue;
      if (!checkSemanticRegression(item, JSON.parse(row.text) as unknown).passed)
        rejected.push(row.id);
    }
    expect(rejected.sort()).toEqual(expected);
  });
});
