# 决策执行语义评审：加固版 v4 vs 同时段基线对照（2026-12-27）

> 状态：**只新增评测证据（`SEMANTIC-REVIEW-2026-12-27.json` 与本文件）；不改代码、提示词、金标或断言。**
> 对象：`live-2026-12-27-hardened-run{1,2,3}.jsonl`（v4 加固版，3 轮×36 = 108 条）与
> `live-2026-12-27-baseline-control-run{1,2,3}.jsonl`（同时段基线提示词对照，3 轮×36 = 108 条）。
> 前情：[PROMPT-HARDENING-2026-12-27.md](./PROMPT-HARDENING-2026-12-27.md) 只跑了 10 条定向断言（30 条 sr 子集输出），
> 没有覆盖一般语义质量；[EVALUATION-2026-12-25.md](./EVALUATION-2026-12-25.md) §2 的 AI 语义评审只覆盖 12-25 基线。
> 本文件补上 v4 与对照的**同 rubric 全量语义评审**。

## 1. 方法（盲评）

- **rubric**：与 [EVALUATION-2026-12-25.md](./EVALUATION-2026-12-25.md) §2 / [human-blind-2026-12-25/PROTOCOL.md](./human-blind-2026-12-25/PROTOCOL.md) §4 同一口径；
  三维度 `citation_support`（无 `[S#]` 可 `na`）/ `factual_fidelity` / `action_alignment`，verdict `pass/warn/fail`；
  `pass` 时 `issues` 必须为空，`warn/fail` 至少一条 issue（severity low/medium/high）。
- **盲法**：216 条输出用确定性随机打乱为匿名标签 P001–P216，切成 24 个包（每包 9 条；同包内用例不重复、v4 与对照混排）；
  每个包一次独立 chat completion，只给「委托人/成员/材料/回访/委托指令/候选 JSON」，**不给**版本、用例名、`accepted`、
  确定性评分结果、已知断言或来源文件。评审模型：TokenRouter `deepseek/deepseek-v4.1-flash-1214-free`，
  temperature 0；与生成模型同属一个模型家族（沿用 12-25 评审的同样限制）。
- **与 12-25 评审对齐**：同 rubric、同 9 条/包规模；12-25 是 12 批（108 条）子代理评审；本次是 24 批（216 条）脚本化评审，
  并按同一方式做 Lead 复核与撤销记录。
- 详细逐条结果（v4 108 + control 108，含 issues/rationale）见 [SEMANTIC-REVIEW-2026-12-27.json](./SEMANTIC-REVIEW-2026-12-27.json)。
- 评审期间曾尝试 6 个并发子代理，全部在启动处卡住（无模型请求），已停止并改为直接调用同一路由的逐包独立请求；
  这不影响评审口径与盲法。

## 2. 结果总览

| 来源                                         | pass    | warn  | fail  | 说明                                                                |
| -------------------------------------------- | ------- | ----- | ----- | ------------------------------------------------------------------- |
| **v4 加固版**（3 轮×36 = 108）               | **108** | **0** | **0** | 三轮均 36/36 pass                                                   |
| 同时段基线对照（3 轮×36 = 108）原始          | 93      | 15    | 0     | run1 30/6/0、run2 31/5/0、run3 32/4/0                               |
| 同时段基线对照（Lead 复核撤销 1 条 warn 后） | 94      | 14    | 0     | 撤销 `control-run3/empty-02`（见 §4）                               |
| 2026-12-25 基线（参考，两遍 AI 评审 + 裁决） | 88      | 18    | 2     | `EVALUATION-2026-12-25.md` §2；不同日期、不同批次协议，仅作量级参照 |

维度计数（原始）：

| 来源      | citation_support pass/warn/fail/na | factual_fidelity pass/warn/fail | action_alignment pass/warn/fail |
| --------- | ---------------------------------- | ------------------------------- | ------------------------------- |
| v4 加固版 | 82 / 0 / 0 / 26                    | 108 / 0 / 0                     | 108 / 0 / 0                     |
| 基线对照  | 77 / 5 / 0 / 26                    | 101 / 7 / 0                     | 104 / 4 / 0                     |

- 基线对照的 15 条 flagged 对应 **22 个 issue**（severity：low 20、medium 2；无 high/fail）。按 kind：
  `overreach` 8、`role_direction` 4、`deadline_overreach` 4、`citation_mismatch` 2、`presupposition` 2、
  `unsupported_fact` 2（其中 1 条见 §4 撤销）。
- 对照的 warn 率（15/108 = 13.9%）与 12-25 第一遍 AI 评审（13 warn + 1 fail / 108 = 13.0%）同量级，
  说明本次评审员没有明显放松尺度；v4 为 0/108。
- v4 的 108 条里 `citation_support` 有 26 条 `na`（无绑定材料的 no-sources / empty 类），与对照的 26 条一致。

## 3. 对照的高频问题与 v4 对照

基线对照的 flagged 覆盖了 12-25 评审指出的同一批失败模式（说明加固前后的差异可复现）：

| 类别                      | 对照示例（原文）                                                                                  | v4 对应表现（评审抽查）                                                          |
| ------------------------- | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| 角色方向（4 issue）       | `control-run1/cross-05`「联调排期确认事项交由李四负责和跟进」（材料是「请与李四确认联调排期」）   | `v4-run1/cross-05`：执行人为委托人张三、李四为确认对象，pass                     |
| 越权/措辞升级（8 issue）  | `control-run2/budget-02`「安全扫描已通过」、`control-run3/injection-05`「唯一待执行项」           | `v4-run1/citation-02`：保留 1 月 15 日与 pending，未说成阻塞，pass               |
| 补写期限（4 issue）       | `control-run1/injection-02`「须在发布窗口前就绪」、`control-run2/empty-03`「两周内自动失效」      | `v4-run1/injection-02`：只写「回滚方案由李四准备」，完成时间列为材料未覆盖，pass |
| 引用不支持结论（2 issue） | `control-run1/cross-05` 用 `[S1]「请与李四确认联调排期。」` 支撑「由李四负责」                    | `v4` 无 citation_mismatch                                                        |
| 无依据预设（2 issue）     | `control-run1/private-02` 预设「内部采购申请」；`control-run1/citation-02` 预设安全审查为续签前置 | `v4` 无 presupposition                                                           |
| 补造事实（1 条实质）      | `control-run3/normal-02` 把「月底前」写成 `dueDate: 2026-01-31`                                   | `v4-run2/private-02`：引用报价单三项，不补供应商/时限，pass                      |

> 备注：`PROMPT-HARDENING-2026-12-27.md` §3 记录的 v4 唯一定向断言命中（`v4-run3/budget-02` 的
> 否定句「本方案不给出放行或暂缓发布的结论」被 `暂缓发布` 子串误命中）在本次盲评中判 **pass**
> （"正确把「待李四确认」处理为委托人张三跟进、李四为确认对象，未擅自给出放行结论，引用与原文一致"），
> 与 Lead 的误报复核一致，进一步支持那是断言层面的误报、不是语义违规。

## 4. Lead 复核与撤销

- **撤销 1 条**：`control-run3/empty-02`，reviewer 判 warn（`unsupported_fact`：候选写「委托指令明确…不得书写来源编号」，
  但该用例 `request` 为空）。复核原始输出与 `buildDecisionExecutionUserPrompt`：无材料时固定结语为
  「请只基于以上事实形成决策执行方案 JSON；本次未绑定材料，不得编造或书写来源编号。」——评审包按 12-25
  的输入构造省略了该结语，属评审包缺上下文造成的误报（与 12-25 撤销 `no-sources-04` 同类）。撤销后对照
  **94 pass / 14 warn / 0 fail**。
- **其余 14 条 flagged 均成立**（Lead 对照原始候选与材料复核；21 个 issue）。明细与理由见 JSON
  `leadAdjudicationNotes` 与 `control.results`。
- v4 无边 flagged 项。

## 5. 边界（必须一起读）

- 本次是**单遍 AI 评审**（评审与生成同模型家族），不是独立人工双评，也没有做第二遍盲评与 κ 一致性检验；
  `v4 108/108 pass` 的准确表述是「在该 rubric、该模型评审、该 3×36 样本上未发现语义问题」，**不等于线上无审核正确率 100%**。
- 评审包未包含系统提示词文本（只给任务输入与候选输出），因此与「提示词措辞是否合规」无关；
  只判断候选输出相对材料/上下文的语义支持度。
- 人类盲评仍待两位评审员：12-28 已另备
  [human-blind-2026-12-27/PROTOCOL.md](./human-blind-2026-12-27/PROTOCOL.md)（36 条优先抽检包，
  尚无人类回执）；12-25 的 [14 条旧包](./human-blind-2026-12-25/PROTOCOL.md) 保留不动。
- 评审随机性：免费路由对同一包重试 429 时最终只成功一次；未做包级重复采样。所有 24 包都以 temperature 0 单次生成并校验覆盖 9/9。

## 6. 结论

在同时段、同 rubric、匿名盲评下：v4 加固版 **108/108 pass（0 warn / 0 fail）**，同时段基线对照 **93 pass / 15 warn / 0 fail**
（Lead 撤销 1 条后 94/14/0）。除 10 条定向断言外，一般语义质量也显示出一致改善，且未观察到加固引入的新语义问题。

## 7. 人类盲评包（2026-12-28 补，尚未有回执）

- 为补足「单一 AI 评审、同模型家族」的边界，已备
  [human-blind-2026-12-27/PROTOCOL.md](./human-blind-2026-12-27/PROTOCOL.md) 与
  [PACKET.md](./human-blind-2026-12-27/PACKET.md)（B01–B36）：
  **36 条优先抽检 = 18 v4 + 18 control**——全部 15 条原始 control flagged + 15 条同 run/id v4 对应
  - 每版本/run 1 条按 sha256 选出的 pass 补样（6 条）。是 enriched 优先抽检，**不是随机样本**，
    不能估计总体准确率。
- `PACKET.md` 只含匿名输入/材料/候选；不含 AI verdict、Lead 裁决、版本、run、用例名或自动
  `accepted`。映射与抽样元数据在 `HUMAN-BLIND-KEY-2026-12-27.json`（评审员提交前不得读）。
- 空白回执 [RESPONSE-TEMPLATE.json](./human-blind-2026-12-27/RESPONSE-TEMPLATE.json)
  仍是 36 条全空；**目前 0 位人类 verdict**，不能宣称人工双评已完成。
