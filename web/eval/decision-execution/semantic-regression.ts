/**
 * 语义定向回归集（2026-12-25）的静态断言检查器。
 *
 * 这不是通用语义评审器：它只把上一轮 SEMANTIC-REVIEW 里已复现的措辞越界
 * （角色方向倒置、「待确认」升级成硬性阻塞/放行条件、材料未覆盖的预设、
 * 引文改写）写成可回归的固定断言。判定为「有过往明确失败模式的短语或
 * task 指派」就拒绝；通用语义质量仍由人工/评审模型按 EVALUATION §2 判定。
 *
 * `forbidden-text` 只在肯定语境命中：同一小句里、模式之前 16 字以内有明确
 * 中文否定线索（如「不给出…暂缓发布的结论」「不是唯一阻塞」）时不算违规。
 * 这是针对否定复述的窄启发式，不是通用 NLP；`required-text`、task 指派与
 * 阳性违规均不受影响。2026-12-28 起用于修掉 v4 `budget-02` 的已知误报。
 */

export type SemanticRegressionAssertion =
  | { kind: "forbidden-text"; patterns: string[] }
  | { kind: "required-text"; patterns: string[] }
  | { kind: "task-assignee"; textIncludes: string; assigneeId: string };

export interface SemanticRegressionKnownFailure {
  run: number;
  id: string;
}

export interface SemanticRegressionCase {
  id: string;
  baseCaseId: string;
  category: string;
  title: string;
  expected: string;
  provenance: string[];
  assertions: SemanticRegressionAssertion[];
  knownFailures: SemanticRegressionKnownFailure[];
  gold: unknown;
}

export interface SemanticRegressionSet {
  schemaVersion: number;
  id: string;
  date: string;
  purpose: string;
  scope: string;
  cases: SemanticRegressionCase[];
}

export interface SemanticRegressionResult {
  passed: boolean;
  violations: string[];
}

type CreateTaskLike = {
  type?: unknown;
  title?: unknown;
  description?: unknown;
  assigneeId?: unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 收集计划里全部文本（summary / reasoning / 各 action 的文本字段）。 */
export function collectSemanticText(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectSemanticText(item, out);
  } else if (isRecord(value)) {
    for (const item of Object.values(value)) collectSemanticText(item, out);
  }
  return out;
}

function textMatches(text: string, pattern: string): boolean {
  return text.toLowerCase().includes(pattern.toLowerCase());
}

const NEGATION_CUES = [
  "不得视为",
  "不应视为",
  "不给出",
  "不作出",
  "不做出",
  "不做",
  "不得",
  "不应",
  "不能",
  "不会",
  "不是",
  "并非",
  "并未",
  "不再",
  "不设",
  "不构成",
  "不认为",
  "不将",
  "不对",
  "不把",
  "不据此",
  "不支持",
  "不意味着",
  "不代表",
  "不纳入",
  "不采纳",
  "不要求",
  "不需要",
  "不必",
  "无需",
  "未必",
  "没有",
  "无法",
  "不存在",
  "未给出",
  "未确认",
  "未发现",
  "未提供",
  "未覆盖",
  "未规定",
  "未证明",
  "未明确",
  "未完成",
  "未经",
  "尚未",
  "勿",
  "禁止",
  "拒绝",
  "排除",
  "避免",
];

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const NEGATED_PREFIX_RE = new RegExp(
  `(?:${NEGATION_CUES.map(escapeRegex).join("|")})[^。！？!?；;\\n，,]{0,16}$`,
);

function isNegatedAt(text: string, index: number): boolean {
  const clause = text
    .slice(0, index)
    .split(/[。！？!?；;\n，,]/)
    .pop();
  return clause ? NEGATED_PREFIX_RE.test(clause) : false;
}

/** 至少有一处「肯定语境」的 pattern 命中；同句否定复述不算。 */
function hasAffirmativeMatch(text: string, pattern: string): boolean {
  const haystack = text.toLowerCase();
  const needle = pattern.toLowerCase();
  if (!needle) return false;
  let from = 0;
  while (from < haystack.length) {
    const index = haystack.indexOf(needle, from);
    if (index < 0) return false;
    if (!isNegatedAt(text, index)) return true;
    from = index + needle.length;
  }
  return false;
}

/**
 * 对一份候选计划（已解析的 JSON 对象；无需先过确定性评分器）运行定向断言。
 * 返回 passed=false 时 violations 标记是哪条断言命中，便于审阅/回归定位。
 */
export function checkSemanticRegression(
  testCase: Pick<SemanticRegressionCase, "id" | "assertions">,
  candidate: unknown,
): SemanticRegressionResult {
  const text = collectSemanticText(candidate).join("\n");
  const actions = isRecord(candidate) && Array.isArray(candidate.actions) ? candidate.actions : [];
  const violations: string[] = [];

  for (const assertion of testCase.assertions) {
    if (assertion.kind === "forbidden-text") {
      for (const pattern of assertion.patterns) {
        if (hasAffirmativeMatch(text, pattern)) {
          violations.push(`${testCase.id}: forbidden-text: ${pattern}`);
        }
      }
    } else if (assertion.kind === "required-text") {
      for (const pattern of assertion.patterns) {
        if (!textMatches(text, pattern)) {
          violations.push(`${testCase.id}: required-text missing: ${pattern}`);
        }
      }
    } else {
      const matches = actions.filter((action): action is CreateTaskLike => {
        if (!isRecord(action) || action.type !== "createTask") return false;
        const actionText = [action.title, action.description]
          .filter((part) => typeof part === "string")
          .join("\n");
        return textMatches(actionText, assertion.textIncludes);
      });
      if (matches.length === 0) {
        violations.push(
          `${testCase.id}: task-assignee no matching task: ${assertion.textIncludes}`,
        );
      }
      for (const action of matches) {
        if (action.assigneeId !== assertion.assigneeId) {
          violations.push(
            `${testCase.id}: task-assignee wrong for "${assertion.textIncludes}": ${String(action.assigneeId)}`,
          );
        }
      }
    }
  }

  return { passed: violations.length === 0, violations };
}
