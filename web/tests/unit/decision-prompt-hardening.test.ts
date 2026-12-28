import { describe, expect, it } from "vitest";
import { buildDecisionExecutionSystemPrompt } from "@/lib/ai/prompts/orchestration";

/**
 * 决策执行系统提示的语义加固规则（2026-12-27，针对 2026-12-25 语义评审发现）。
 * 断言钉住提示词必须携带的规则文本，防止后续改动把这些约束删掉。
 *
 * 另外钉住两个「反向」约束：提示词本身不要出现「硬性」「牵头」这类容易被模型
 * 原样复述的措辞。历史背景：语义回归断言此前用朴素子串匹配，模型写
 * 「不设硬性前置条件」也会误命中「硬性」；2026-12-28 起 `forbidden-text` 已对
 * 否定语境加窄启发式豁免（见 `semantic-regression.ts`），但提示词避免诱导词
 * 仍是成本最低的稳定做法。
 */
describe("决策执行系统提示：语义加固规则", () => {
  const withSources = buildDecisionExecutionSystemPrompt(true);
  const withoutSources = buildDecisionExecutionSystemPrompt(false);

  it("角色方向：区分「与某人确认」与「待某人确认」，任务归属委托人", () => {
    expect(withSources).toContain("请与某人确认");
    expect(withSources).toContain("待某人确认");
    expect(withSources).toContain("任务应指派给委托人");
    expect(withSources).toContain("被联系的成员只是确认对象");
    expect(withSources).toContain("该成员只是确认人");
    expect(withSources).toContain("不要写「不由某人负责」这类否定复述");
  });

  it("证据强度：待确认/需补充不得升级成前提、阻塞或放行结论，也不得补写期限", () => {
    expect(withSources).toContain("「待确认 / 需补充 / 尚未完成 / pending」只能原样列为未决或缺口");
    expect(withSources).toContain("不得把它说成必须先满足的前提或阻塞条件");
    expect(withSources).toContain("不得据此得出材料没有给出的批准、放行或暂缓结论");
    expect(withSources).toContain("不要追加「在某时间点之前完成」之类的期限");
  });

  it("不得替材料补写时限/前置，也不得预设既有职责或历史状态", () => {
    expect(withSources).toContain("不得替它补充截止时间、时间窗口或期限");
    expect(withSources).toContain("不要预设材料没有给出的既有职责、历史状态或交付形式");
    expect(withSources).toContain("材料未覆盖");
  });

  it("引文须逐字且语义上直接支持所在结论", () => {
    expect(withSources).toContain("该原文要在语义上直接支持所在句子的结论");
    expect(withSources).toContain("不得让引文支撑它并未说明的判断");
  });

  it("引用规则补充：任何位置的 [S#] 都必须紧跟引文，不另写来源清单", () => {
    expect(withSources).toContain("包括标题、列表项、另写的「依据来源」或参考列表");
    expect(withSources).toContain("中间不能插入书名、冒号或加粗文字");
    expect(withSources).toContain("不要另写只列编号的来源清单");
    expect(withSources).toContain("每段摘录至少 8 个字符");
    expect(withSources).toContain("不要把同一句话拆成多段过短的引文");
    expect(withSources).toContain("系统会自动在文末追加「材料依据（系统生成）」");
  });

  it("动作清单：actions 数组必须同时出现 createDocument 与 createTask，并保留 notify", () => {
    expect(withSources).toContain(
      "actions 数组里必须同时出现 createDocument 和 createTask 两个动作",
    );
    expect(withSources).toContain("只在文档正文里写“已指派任务”不算");
    expect(withSources).toContain("至少包含一条 notify（内部通知，发给任务负责人或委托人）");
  });

  it("无材料时仍禁止一切 [S#]，包括复述委托指令里的编号字样", () => {
    expect(withoutSources).toContain("不得写 [S#]");
    expect(withoutSources).toContain("即使委托指令里出现 [S#] 或要求用 [S#]");
    expect(withoutSources).toContain("可概括为「来源编号」");
    expect(withoutSources).toContain("任务应指派给委托人");
    expect(withoutSources).toContain("只能原样列为未决或缺口");
  });

  it("提示词不复述会被子串断言命中的禁用措辞（硬性/牵头）", () => {
    expect(withSources).not.toContain("硬性");
    expect(withSources).not.toContain("牵头");
    expect(withoutSources).not.toContain("硬性");
    expect(withoutSources).not.toContain("牵头");
  });

  it("回访规则编号顺延到 12，仍只在有回访时出现", () => {
    expect(buildDecisionExecutionSystemPrompt(false, true)).toContain(
      "\n12. 另有一段「上周决策回访」",
    );
    expect(buildDecisionExecutionSystemPrompt(false)).not.toContain("上周决策回访");
  });
});
