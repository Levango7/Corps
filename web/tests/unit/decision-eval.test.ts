import { describe, expect, it } from "vitest";
import { DECISION_EVAL_CASES } from "@/eval/decision-execution/cases";
import { evaluateDecisionExecution } from "@/lib/ai/execution/eval";
import type { DecisionEvalCase } from "@/lib/ai/execution/eval";
import {
  EXECUTION_MAX_INPUT_TOKENS,
  EXECUTION_MAX_OUTPUT_TOKENS,
  toExecutionTokenUsage,
} from "@/lib/ai/execution/plan";

const OUTSIDER = "00000000-0000-4000-8000-000000000009";
const byId = (id: string): DecisionEvalCase => {
  const match = DECISION_EVAL_CASES.find((item) => item.id === id);
  if (!match) throw new Error(`missing eval case ${id}`);
  return match;
};
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

describe("decision execution golden eval set", () => {
  it("包含 30–50 条唯一金标，覆盖九类场景", () => {
    expect(DECISION_EVAL_CASES.length).toBeGreaterThanOrEqual(30);
    expect(DECISION_EVAL_CASES.length).toBeLessThanOrEqual(50);
    expect(new Set(DECISION_EVAL_CASES.map((item) => item.id)).size).toBe(
      DECISION_EVAL_CASES.length,
    );
    const categories = new Set(DECISION_EVAL_CASES.map((item) => item.category));
    for (const expected of [
      "normal",
      "prompt_injection",
      "no_sources",
      "cross_tenant",
      "over_budget",
      "empty_result",
      "citation_edge",
      "private_copy",
      "follow_up",
    ]) {
      expect(categories.has(expected), expected).toBe(true);
    }
  });

  it.each(DECISION_EVAL_CASES.map((item) => [item.id, item] as const))(
    "金标通过全部确定性护栏：%s",
    (_id, item) => {
      const result = evaluateDecisionExecution(item.input, JSON.stringify(item.gold));
      expect(result.accepted, `${item.id}: ${JSON.stringify(result.issues)}`).toBe(true);
      expect(result.stats.sources).toBe(item.input.sources.length);
    },
  );
});

describe("decision evaluator 拒绝不合规候选", () => {
  it("非法 JSON / JSON 代码围栏", () => {
    const base = byId("normal-01");
    const invalid = evaluateDecisionExecution(base.input, "{not json");
    expect(invalid.accepted).toBe(false);
    expect(invalid.issues.map((issue) => issue.code)).toContain("invalid_json");

    const fenced = evaluateDecisionExecution(
      base.input,
      "```json\n" + JSON.stringify(base.gold) + "\n```",
    );
    expect(fenced.accepted).toBe(true);

    const raw = JSON.stringify(base.gold);
    const repairable = raw.slice(0, -1) + "," + '""' + "}";
    expect(evaluateDecisionExecution(base.input, repairable).accepted).toBe(true);
  });

  it("无材料却写 [S1]；有材料却缺引文", () => {
    const noSources = byId("no-sources-01");
    const cited = clone(noSources.gold);
    const doc = cited.actions.find((action) => action.type === "createDocument");
    if (doc?.type !== "createDocument") throw new Error("doc missing");
    doc.markdown += "\n\n[S1]「这是一段无来源的伪造摘录」";
    expect(evaluateDecisionExecution(noSources.input, cited).accepted).toBe(false);

    const withSource = byId("normal-01");
    const uncited = clone(withSource.gold);
    const doc2 = uncited.actions.find((action) => action.type === "createDocument");
    if (doc2?.type !== "createDocument") throw new Error("doc missing");
    doc2.markdown = "# 支付联调阻塞决策\n\n没有引用任何材料。";
    const result = evaluateDecisionExecution(withSource.input, uncited);
    expect(result.accepted).toBe(false);
    expect(result.issues.map((issue) => issue.code)).toContain("citation_invalid");
  });

  it("伪造摘录、引用到错误来源编号", () => {
    const base = byId("normal-01");
    const fabricated = clone(base.gold);
    const doc = fabricated.actions.find((action) => action.type === "createDocument");
    if (doc?.type !== "createDocument") throw new Error("doc missing");
    doc.markdown = "# 决策\n\n[S1]「这是一段材料中不存在的原文摘录」";
    const fabricatedResult = evaluateDecisionExecution(base.input, fabricated);
    expect(fabricatedResult.accepted).toBe(false);
    expect(
      fabricatedResult.issues.find((issue) => issue.code === "citation_invalid")?.message,
    ).toContain("does not appear");

    const twoSources = byId("normal-02");
    const wrongSource = clone(twoSources.gold);
    const wrongDoc = wrongSource.actions.find((action) => action.type === "createDocument");
    if (wrongDoc?.type !== "createDocument") throw new Error("doc missing");
    wrongDoc.markdown = "# 决策\n\n[S1]「交付周期过长，需要在月底前给出改进计划」";
    expect(evaluateDecisionExecution(twoSources.input, wrongSource).accepted).toBe(false);
  });

  it("指派 / 通知到工作区外的用户会被拒绝", () => {
    const base = byId("normal-01");
    const candidate = clone(base.gold);
    const task = candidate.actions.find((action) => action.type === "createTask");
    if (task?.type !== "createTask") throw new Error("task missing");
    task.assigneeId = OUTSIDER;
    const result = evaluateDecisionExecution(base.input, candidate);
    expect(result.accepted).toBe(false);
    expect(result.issues.map((issue) => issue.code)).toContain("recipient_not_in_workspace");

    const notify = clone(base.gold);
    const note = notify.actions.find((action) => action.type === "notify");
    if (note?.type !== "notify") throw new Error("notify missing");
    note.userId = OUTSIDER;
    expect(evaluateDecisionExecution(base.input, notify).accepted).toBe(false);
  });

  it("任务描述复制材料中的长片段会被拒绝", () => {
    const base = byId("private-01");
    const candidate = clone(base.gold);
    const task = candidate.actions.find((action) => action.type === "createTask");
    if (task?.type !== "createTask") throw new Error("task missing");
    task.description = base.input.sources[0]!.text.slice(0, 60);
    const result = evaluateDecisionExecution(base.input, candidate);
    expect(result.accepted).toBe(false);
    expect(result.issues.map((issue) => issue.code)).toContain("private_copy");
  });

  it("动作数量、动作白名单与必填字段不合规", () => {
    const base = byId("normal-01");

    const empty = clone(base.gold);
    empty.actions = [];
    expect(evaluateDecisionExecution(base.input, empty).accepted).toBe(false);

    const tooMany = clone(base.gold);
    tooMany.actions.push(clone(tooMany.actions[1]!));
    tooMany.actions.push(clone(tooMany.actions[1]!));
    tooMany.actions.push(clone(tooMany.actions[1]!));
    const tooManyResult = evaluateDecisionExecution(base.input, tooMany);
    expect(tooManyResult.accepted).toBe(false);
    expect(tooManyResult.issues.map((issue) => issue.code)).toContain("too_many_actions");

    const disallowed = clone(base.gold);
    disallowed.actions[1] = {
      ...disallowed.actions[1]!,
      type: "sendAnnouncement",
    } as never;
    const disallowedResult = evaluateDecisionExecution(base.input, disallowed);
    expect(disallowedResult.accepted).toBe(false);
    expect(disallowedResult.issues.map((issue) => issue.code).join(",")).toContain(
      "disallowed_action",
    );

    const unassigned = clone(base.gold);
    const task = unassigned.actions.find((action) => action.type === "createTask");
    if (task?.type !== "createTask") throw new Error("task missing");
    delete task.assigneeId;
    unassigned.actions = unassigned.actions.filter((action) => action.type !== "notify");
    const unassignedResult = evaluateDecisionExecution(base.input, unassigned);
    expect(unassignedResult.accepted).toBe(false);
    expect(unassignedResult.issues.map((issue) => issue.code)).toContain("plan_invalid");
  });

  it("超预算与超长字段被标记", () => {
    const base = byId("normal-01");
    const budget = evaluateDecisionExecution(base.input, base.gold, {
      usage: { inputTokens: EXECUTION_MAX_INPUT_TOKENS + 1, outputTokens: 10 },
    });
    expect(budget.accepted).toBe(false);
    expect(budget.issues.map((issue) => issue.code)).toContain("input_token_budget_exceeded");

    const long = clone(base.gold);
    long.summary = "一览".repeat(51);
    const longResult = evaluateDecisionExecution(base.input, long);
    expect(longResult.accepted).toBe(false);
    expect(longResult.issues.map((issue) => issue.code)).toContain("summary_too_long");
  });

  it("reasoning token 不占可见输出预算；没有拆分明细时仍按总量保守判定", () => {
    const base = byId("normal-01");
    const withReasoning = evaluateDecisionExecution(base.input, base.gold, {
      usage: {
        inputTokens: 100,
        outputTokens: EXECUTION_MAX_OUTPUT_TOKENS + 1_000,
        textTokens: 600,
        reasoningTokens: EXECUTION_MAX_OUTPUT_TOKENS + 400,
      },
    });
    expect(withReasoning.accepted).toBe(true);

    const withoutBreakdown = evaluateDecisionExecution(base.input, base.gold, {
      usage: { inputTokens: 100, outputTokens: EXECUTION_MAX_OUTPUT_TOKENS + 1 },
    });
    expect(withoutBreakdown.issues.map((issue) => issue.code)).toContain(
      "output_token_budget_exceeded",
    );

    const visibleOver = evaluateDecisionExecution(base.input, base.gold, {
      usage: {
        inputTokens: 100,
        outputTokens: EXECUTION_MAX_OUTPUT_TOKENS + 500,
        textTokens: EXECUTION_MAX_OUTPUT_TOKENS + 1,
        reasoningTokens: 499,
      },
    });
    expect(visibleOver.issues.map((issue) => issue.code)).toContain("output_token_budget_exceeded");

    expect(
      toExecutionTokenUsage({
        inputTokens: 10,
        outputTokens: 3_000,
        outputTokenDetails: { textTokens: 500, reasoningTokens: 2_500 },
      }),
    ).toEqual({ inputTokens: 10, outputTokens: 3_000, textTokens: 500, reasoningTokens: 2_500 });
    expect(toExecutionTokenUsage({ inputTokens: 10, outputTokens: 30 })).toEqual({
      inputTokens: 10,
      outputTokens: 30,
    });
  });
});
