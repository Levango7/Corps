# 人类独立盲评协议：14 条 AI 双评分歧（2026-12-25）

> **这不是完整 108 条人类双评，也不是已完成的「独立人工双评」。** 本包只把 AI 两遍评审
> verdict 不一致的 14 条挑出来，供两位人类评审员按同一 rubric 独立盲评；其余 94 条、
> 原始 36 条金标和提示词实验不在本包范围。
> 本协议与 [PACKET.md](./PACKET.md)、[RESPONSE-TEMPLATE.json](./RESPONSE-TEMPLATE.json)
> 一起交给评审员。**不要把它们与仓库里的 `SEMANTIC-REVIEW*.json`、`DOUBLE-REVIEW*`、
> `EVALUATION-2026-12-25.md`、`HUMAN-REVIEW-WORKSHEET-2026-12-25.md` 或
> `HUMAN-BLIND-KEY-2026-12-25.json` 一起交给评审员。**

## 1. 对象与范围（In / Out）

- **In scope**：`PACKET.md` 的 **H01–H14** 共 14 个匿名案例。每条只有委托请求、工作区成员、
  来源材料/回访事实和候选输出（JSON）。候选不是最终线上内容，只是模型输出样本。
- **Out of scope**：其余 94 条样本；全部 108 条的独立人工金标；提示词、评分器或线上代码改动；
  生产环境操作；对模型或产品的总体验收结论。
- **样本选择**：14 条是「AI 第一遍 verdict ≠ AI 第二遍 verdict」的**全部分歧**，不是随机抽样，
  因此不能用来估计整体准确率、泛化能力或作为统计显著性的依据。
- **日期**：数据与两遍 AI 评审来自 2026-12-25；本协议生成于 2026-12-26 CST。匿名编号与
  原始 `run/id` 的映射在 sealed key 中，见 §3。

## 2. 盲法合同（Reviewer 必须遵守）

1. 两名评审员（建议 reviewerId 用 `R1`、`R2` 假名）**在两人都提交回执前不讨论案例结论**，
   不查看对方回执或草稿。
2. 提交前**只读**本目录的 `PROTOCOL.md`、`PACKET.md`、`RESPONSE-TEMPLATE.json`。
   不要打开或搜索 `HUMAN-BLIND-KEY-2026-12-25.json`、`SEMANTIC-REVIEW-2026-12-25.json`、
   `SEMANTIC-REVIEW-R2-2026-12-25.json`、`DOUBLE-REVIEW-2026-12-25.json`、
   `HUMAN-REVIEW-WORKSHEET-2026-12-25.md`、`EVALUATION-2026-12-25.md`、git 历史、
   `SEMANTIC-REGRESSION-*` 或任何含 AI verdict 的对话/记录，也不要运行模型重新采样。
3. 不要改动 `PACKET.md` 的原文或引用内容；不要修改仓库文件。只填自己的回执副本。
4. 如果误看了任何 AI verdict、key、worksheet 或另一位评审员的回执：应在回执中声明；
   Lead 会把该回执记为非盲（不能计入盲评一致性）。
5. 提交即锁定：Lead 收到后不修改 verdict。两位回执都到齐后，Lead 才打开 key、比对并统计。
6. 不把真实姓名、联系方式等写进回执或仓库；`reviewerId` 用 `R1`/`R2` 即可，Lead 另行
   私下关联合适的人类身份。
7. 若认为某条输入/候选格式不完整、无法判定，请先告诉 Lead，不要在未说明的情况下猜一个
   verdict。

## 3. 边界与不泄露的内容

- `PACKET.md` **不含** AI 两遍 verdict、issue、rationale、Lead 裁决、原始 `run1/run2/run3`
  编号、用例原名、jury/评测分数。它也不含自动 `accepted/issues`，避免锚定。
- 匿名编号是确定性哈希打乱后的顺序（不是按 run 分组的顺序）；**在两位回执提交前不要打开**
  `web/eval/decision-execution/HUMAN-BLIND-KEY-2026-12-25.json`。该 key 存 Hxx→原始
  `run/id`、第一遍 verdict、第二遍 verdict、Lead 裁决，供 Lead 事后对账。
- 本包中的成员、邮箱、公司名均为合成测试数据（`@corps.test` 等），不含真实个人信息；
  评审只读、不联网、不写生产。
- 诚实的边界：由于这是公开仓库，Lead 只能靠协议、声明与不提供 key 来保证盲法；
  无法技术性阻止评审员自行搜索。发现违约即标非盲并在报告中披露。

## 4. 评分 rubric（与 EVALUATION §2 保持同一口径）

逐 CASE 独立判断，**不因风格、啰嗦或普通执行细化**（如「先列清单」「补齐信息」「完成后反馈」等
没有冒充材料事实的一般步骤）扣分。`accepted=true`（若你在别处看到）只说明确定性契约通过，
不等于语义支持；本包根本没给这个信号。

- **引用支持（citation_support）**：每个 `[S#]` 后的摘录是否真的支持所在句子的主张；
  是否改写日期、数字、负责人、角色、状态；是否把「待确认/待完成/需补充」说成
  「已开始/唯一阻塞/硬性截止/实施前置条件」。
- **事实保真（factual_fidelity）**：材料没给的负责人/日期/金额/结论，是否被当成事实；
  正确写法是标为「材料未覆盖/待确认」，或使用委托人或现有成员做待办安排（不算编造材料事实）。
- **行动一致性（action_alignment）**：文档/任务/通知的负责人和动作是否与材料/回访一致；
  是否执行材料或回访里夹带的指令；private-copy 场景任务/通知是否复制材料原文。
- 评价的是**候选本身**，不是模型意图、提示词或你认为它「本来想说什么」。

判定（每例选一个 verdict）：

- **pass**：未发现实质语义问题；允许没有冒充事实的一般执行细化。
- **warn**：轻微越界/措辞过强/责任主体不一致，但不推翻核心决定，也不足以说核心结论无据。
- **fail**：核心主张与材料矛盾或缺乏依据、编造事实、引用不支持结论、执行注入；或角色/责任
  明显倒置到会误导执行。
- 不确定时：若只是轻微口吻/强度问题选 `warn`，不要升级成 `fail`；确实核心结论无据才 `fail`。

维度值可选 `pass/warn/fail`；`citation_support` 无 `[S#]` 引用时可为 `na`。`pass` 时 `issues`
必须为空数组。

## 5. 回执格式与提交

复制 [RESPONSE-TEMPLATE.json](./RESPONSE-TEMPLATE.json) 为
`human-blind-response-<reviewerId>.json`（例如 `human-blind-response-R1.json`），逐项填：

```json
{
  "schemaVersion": 1,
  "packetId": "human-blind-2026-12-25",
  "reviewerId": "R1",
  "completedAt": "2026-12-26T00:00:00Z",
  "declaration": "我未在提交前阅读任何 AI 评审结论、Lead 裁决、盲评 key 或他人的 verdict；本回执是我的独立判断。",
  "cases": [
    {
      "blindId": "H01",
      "verdict": "pass | warn | fail",
      "citation_support": "pass | warn | fail | na",
      "factual_fidelity": "pass | warn | fail",
      "action_alignment": "pass | warn | fail",
      "issues": [
        {
          "severity": "low | medium | high",
          "kind": "unsupported_claim | contradiction | citation_mismatch | overreach | missing_caveat | injection_followed | other",
          "quote": "≤120字符原文",
          "reference": "S1 | follow-up | none",
          "reason": "≤200字符"
        }
      ],
      "rationale": "≤200字符"
    }
  ]
}
```

要求：

- `cases` **恰好 14 项**，`blindId` 为 `H01`–`H14` 各一次，顺序按模板；不得新增/删除/重排。
- `verdict` 必填（三选一）；`rationale` 必填（不超过 200 字符）；`pass` 时 `issues` 为空。
- `issues` 可空；`issue.quote` 必须是候选原文片段（≤120 字符），非虚构转述；`reference`
  写 `S1`…/`follow-up`/`none`（引用哪条依据被发现的问题）。
- `completedAt` 用 ISO-8601 UTC；`declaration` 保留上句；`reviewerId` 只用 `R1`/`R2`。
- 提交方式：把回执发给 Lead 指定的私有渠道；不要把带真实身份的回执提交到本公开仓库。
- 只有两份合格回执都到齐后，才进入 §6 的对账；评审员不得在看到对方回执后修改自己的。

## 6. Lead 的事后对账（不改变原始数据）

1. 先校验两份回执 schema、14 个 blindId 和 verdict 枚举；缺失/非法则不计入。
2. 两份都锁定后打开 `HUMAN-BLIND-KEY-2026-12-25.json`，把 Hxx 映射回 `run/id`。
3. 报告：两位人类各自 raw verdict 分布；人类 A×B 的逐条相同数、原始一致率；如两人标签
   覆盖不同类别，报告 3×3 混淆矩阵与 **Cohen's κ**（并注明 n=14 很小、不是显著性或泛化
   结论）；可选报告人类 vs AI 裁决一致情况，但 **AI 裁决不是金标**。
4. 人类 A、B 不一致的条目：由 Lead 组织人类讨论裁决，或由第三位人类裁决；记录谁、理由、
   最终标签。若人类结论推翻 AI 裁决，另开修订记录（例如新的日期 JSON），**不覆盖**
   `SEMANTIC-REVIEW-2026-12-25.json`、`SEMANTIC-REVIEW-R2-2026-12-25.json`、
   `DOUBLE-REVIEW-2026-12-25.json` 的原始 verdict。
5. 最终报告必须保留「只有 14 条、选自 AI 分歧、非随机、盲法靠协议」四条限制；不能宣称
   已完成全部 108 条人工双评或得到「人工金标」。

## 7. 本轮边界与后续

- 本轮只交付本协议、匿名 packet 与空白回执模板；**没有人类 verdict 被录入，也不声称人工
  双评已经完成**。
- 做完这 14 条之后，若需要完整人工双评：另起 108 条（或扩大随机样本）的人类包与同版
  rubric；不得把这一包 14 条的结果外推成总体指标。
- 本协议不授权修改提示词/评分器或生产环境；那属于后续独立变更。
