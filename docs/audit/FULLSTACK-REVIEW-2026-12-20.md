# corps 全链路审查与完善建议（2026-12-20）

> 范围：`F:\Nexus\corps`，HEAD `c0029f9`（2026-12-20）。
> 方法：阅读现行 ADR / 审计 / 部署文档 + 读源码 + 跑当前可跑的静态门禁与单元测试。
> 本报告不把旧文档里的进度数字当作现状；每个判断尽量给出文件或命令。未执行真实模型调用、
> 完整 E2E / 压力测试和生产写操作，这些边界在文中明确标注。

## 0. 结论先行

**这是一套工程纪律很强、但产品价值还没被验证的系统。下一步的瓶颈不是再补一个模块，而是把
「AI 原生决策执行」这一个楔子做可信、能量、有人用。**

| 维度 | 判断 | 依据摘要 |
| --- | --- | --- |
| 产品定位 | **需要收敛** | 2026-11-30 已拍板路径 A（AI 原生决策执行），但 README / landing / 售价文案仍混用三个时代的口径；见 §2 |
| 用户体验 / 原型 | **核心闭环有雏形，首次使用仍偏重** | 63 个页面、36 个注册模块；默认 6+4 已做分层，但主导航之外的首次委托、证据查看、失败解释仍需打磨 |
| 架构 / 选型 | **方向合理，保持模块化单体** | Next.js 16 + React 19 + PostgreSQL RLS + Prisma 7 + Redis + SSE + cron worker；不要在当前阶段上微服务 |
| 后端模块 | **覆盖非常广，主次需再拉开** | 316 个 `route.ts`、110 个 Prisma model、75 个迁移；主线执行链质量明显高于长尾模块 |
| 数据 / 存储 / 并发 | **基础扎实，动作级幂等已补** | `(workspaceId, delegationId)` 占位幂等、RLS、乐观锁；第二轮已用确定性产物 ID 修复执行重放重复创建（§4.5、§11）；SSE 多实例与生产 schema 仍开放 |
| AI | **护栏是亮点，证据链已补确定性摘录校验** | 白名单动作、服务端持有计划、prompt 隔离、决策锚点；第三轮起每个 `[S#]` 后须有对应材料的原文摘录并做归一化子串匹配；语义支持仍未验证 |
| 前端 / UI | **设计系统成体系，长尾削弱焦点** | 令牌、双主题、i18n、a11y 门禁完备；36 个注册模块之外还有多套交互模式 |
| 测试 | **门禁很多，新主线的行为覆盖仍不足** | `tests` 下 475 个 `*.test.ts(x)`、`e2e` 下 58 个 `*.spec.ts`；模型真调用 E2E 默认跳过 |
| CI/CD / 运维 | **强项** | 主 workflow 14 个 job + 8 个辅助 workflow；deploy / rollback / 离线包 / 加固 RLS 回归都在 |
| 文档 / 治理 | **非常丰富，但事实源过多** | 90 份 `docs/**/*.md`（含本次新增 2 份），多份"当前"口径互相冲突；本次已加历史注记与统一 v3 定位 |

**如果接下来 30 天只能做五件事：**

1. 统一对外口径：README、landing、pricing、销售材料只说现行主线（本次已完成主要修改）。
2. 把「撤销前产物仍保持原样」的校验做严（本次已修复：改派 / 改期 / 改描述 / 发布 / 分享后不能静默删除）。
3. 给执行链补**动作级幂等**（第二轮已修：同一 execution 重放复用确定性 UUID 的文档 / 任务 / 通知，真库用例通过）。
4. 把楔子指标接到看板（第二轮：决策驾驶舱已补终态成功率、回滚率、人工纠偏执行数；第四轮：`analytics/overview` 已接四类 execution 事件汇总）。
5. 做一次真实的小范围试用（2–3 个团队），用真实委托替代继续堆功能。

---

## 1. 当前事实基线（2026-12-20 实测）

| 项 | 数值 | 说明 |
| --- | ---: | --- |
| web 版本 | `0.10.1` | `web/package.json` |
| 页面 | 63 个 `page.tsx` | `find web/app -name page.tsx` |
| API 路由文件 | 316 个 `route.ts` | 不等于 handler 数 |
| Prisma model | 110 | 全部显式 `@@map` |
| 迁移 | 75 | `web/prisma/migrations/` |
| 租户 RLS | 93 张启用 / 强制 / 有策略；17 张登记豁免 | 本次实跑 `check_rls_coverage.py`、`check_rls_exemptions.py` 均 PASS |
| 测试文件 | 475 个 `*.test.ts(x)`；58 个 E2E `*.spec.ts` | 不含跳过与快照文件 |
| 主 CI | 14 个 job | `.github/workflows/ci.yml`（旧 README 写 12 个，已不是当前值） |
| workflows | 9 个 | 另有 smoke / sast / shellcheck / burndown / deploy-pages / mobile×2 / tauri |
| 文档 | 90 份 Markdown（`docs/`，含本次新增 2 份） | 未含根 README、CHANGELOG |
| 前端规模 | 300 个 `components` 文件、195 个 `lib` 文件 | 2026-12-20 计数 |

**生产状态提醒**：`docs/audit/RLS-PRODUCTION-POSTURE-2026-12-06.md` 实测生产库停在
100 表 / 81 受保护 / 272 策略 / 56 迁移，而当时仓库已是 110 / 93 / 318 / 75。
该文档建议的「备份 → `prisma migrate deploy` → 重跑 `db/rls-activate.sql` → posture 对账
→ GUC 三线 → 新增路由回归」是上线前必须由 owner 批准并执行的动作，本轮没有动生产库。

---

## 2. 产品定位与竞品：三个时代的文案同时存在

### 2.1 现状：一份产品，三套说法

| 表面 | 仍在说的话 | 与现行决定的关系 |
| --- | --- | --- |
| 2026-10-23 `POSITIONING.md` | 轻量协作平台；楔子 = 会议讨论落成决策与任务 | 已被 2026-11-30 路径 A 更新；轻量约束仍有效 |
| 2026-10-20 `PRODUCT-DESIGN-2026Q4.md` §3 | 「AI 只是辅助角色」「所有建议人工确认」 | 与 ADR-018 的「AI 执行层」相冲突 |
| 2026-11-30 `ADR-018` | AI 原生决策执行系统：一次委托 → 文档 + 任务 + 通知 → 回访 / 纠偏 / 回滚 | **现行决定** |
| 修改前 README | 「AI 不直接修改业务数据」「所有建议都需用户确认」 | 与 `/api/v1/ai/execution` 自动推进 `pending → worker` 不一致 |
| 修改前 landing（zh/en） | 「你批准执行」「approve the run」 | **产品里没有这个批准步骤**：`finalizeExecutionClaim` 直接置 `pending`，worker 自动执行 |
| 定价页 metadata / hero | 修改前为「让讨论结论自动落位成任务」，不出现 AI 执行 | 第二轮已更新 metadata、hero 与首栏功能文案，统一到决策执行主线 |
| 竞品分析 | 写「无 IM/日历」的章节与当前代码不符 | 早于当前实现；已加历史注记 |

这类冲突不是文字洁癖：它会让设计、测试、销售各自按不同的东西验收。本次已：

- 新增统一的现行定位 [`docs/design/POSITIONING-2026-12.md`](../design/POSITIONING-2026-12.md)（v3）；
- 在旧 `POSITIONING.md`、`PRODUCT-DESIGN-2026Q4.md`、`competitive-analysis.md` 页首加「历史口径 / 以新文档为准」；
- 更新 README 的主线、AI 章节、演示实例链接；
- 将 landing 的「先批准再执行」改为**执行后看证据、纠偏、回滚**（中英文）。

### 2.2 对标飞书 / 钉钉的正确姿势

飞书 / 钉钉的主场是组织通讯录、IM、文档、日历、审批、开放平台和交付生态。corps 目前
63 个页面、36 个注册模块的「广度」已经是小型套件级别，但在渠道、组织覆盖、品牌与交付上
无法与两者对打。

**建议定位（已写入 v3）：**

> 面向 5–30 人项目团队与私有化客户，corps 把一次委托变成有依据、有责任人、可纠偏、可回滚的决策执行。

对竞品的策略应是**并列 / 互补**而不是「替代」：

- 不抢 IM / 组织架构入口；
- 把「材料 → 决策 → 任务 → 通知 → 回访 → 纠偏 → 回滚」做到明显更好；
- 后续集成只做**导入文档 / 会议纪要**、**导出任务 / 日历**，不做全平台适配层。

### 2.3 定价与包装（未改代码，建议做实验）

现在的「Free ≤10 人 / Pro ¥29.9/人/月」是协作工具时代的席位逻辑。AI 执行有按量模型成本，
而免费层几乎覆盖全部功能；如果继续按人数收费，会出现「用 AI 最多的团队付得不够」和
「付费理由不是楔子」两个问题。建议在试点前拿 3–5 个目标团队做访谈，比较：

- 免费按执行次数 / Pro 含更高执行额度 + 周循环 + 审计；
- 私有化「建设费 + 年度运维」；
- 席位 + 执行次数的混合模式。

在这些商业口径被确认前，不要在代码里改价格；先测。详见 v3 §8。

### 2.4 指标：WAW 仍在，但需要「楔子尺」

现行 `docs/analytics/FUNNEL-METRICS.md` 的北极星仍是 **WAW（周活跃工作区数）**。它适合
衡量规模，却证明不了「决策执行」成立。目标新增（先取基线，后设目标）：

- 周决策执行数（`done` 的 `agent_executions`）；
- 执行成功率 = `done / (done + dead_letter + rolled_back)`；
- 首次价值时间（注册 → 首次 `done`）；
- 人工纠偏率与回滚率；
- 周回访覆盖率（下一周是否读取到上一周执行）。

**本轮已补事件**：`decision_execution_done` / `decision_execution_failed` /
`decision_execution_corrected` / `decision_execution_rolled_back` 已进入
`web/lib/analytics-whitelist.ts` 并通过白名单 / 契约测试。`done` / `failed` 由 worker
终态打点（`failed` 仅指 `dead_letter`），纠偏 / 回滚由成功提交后的路由打点。
**看板/查询口径进展**：第二轮决策驾驶舱已由 `agent_executions` 聚合出终态成功率、回滚率、纠偏执行数；
第四轮 `analytics/overview` 已把四类 `decision_execution_*` 事件汇总为 `execution` 字段（done / failed /
corrected / rolledBack、成功率与回滚率，14 天窗口、取自已加载事件样本）并在分析页展示。
第六轮已把首次价值时间 P50 / P90（`analytics/overview.firstValue`）与人工纠偏率（驾驶舱
`correctionRate`，分母仅 done）接上；第七轮接上周回访覆盖率（驾驶舱 totals 的
`followUpAttempts` / `followUpHits` / `followUpRate`，口径见 §16）；`corrected` 仍是事件次数，
不冒充去重执行数。

---

## 3. 原型、信息架构与 UI

### 3.1 做得好的部分

- 侧栏归组 + 默认可见 6 项 + 可选模块收进「更多」+ Cmd+K 全量直达（`web/lib/modules/registry.ts`）；
- Calm Precision 令牌、双主题、密度、租户色；`design/design-tokens.css` 与 `web/app` 副本有同步门禁；
- 中英 i18n；设计 / 对比度 / axe / 视觉回归 / a11y 静态门禁都在 CI；
- 移动端 PWA、底部导航、Tauri 桌面壳均已存在。

### 3.2 仍然影响「第一次成功」的问题

1. **新用户的第一屏曾是仪表盘和 Widget，不是委托入口**。第四轮已把 Onboarding 的 step2 从
   「创建首个任务」改成「用示例材料委托一次」；第五轮在工作区首页顶部（Widget 之前）加
   「把一次委托，变成可执行的决策」入口卡片，并把 `activation_completed` 改为由首条
   `decision_execution_done` 触发、激活漏斗的中间步改为 `decision_execution_done`。
   第六轮已上屏首次价值时间 P50 / P90（`analytics/overview.firstValue`）与人工纠偏率。
2. **主流程与「批准」文案不一致**（已改 landing；README 已改）。界面的流程设计要让用户
   在委托前知道：AI 会自动做什么、不会做什么、如何撤销，而不是执行后才发现。
3. **证据与失败解释仍是文本**。`[S1]` 引用还不可点击回原文；模型失败 / 解析失败 / 计划拒绝
   的错误原因没有被产品化成「下一步怎么办」。
4. **长尾模块过多**（邮件、远程控制、白板、表单…）仍在「更多」里；保留是决定，但
   搜索、设置、帮助必须先解释它们不是主流程。
5. **文档实时协同** 按 ADR-012 降级为本地编辑 + 版本历史；与飞书文档相比这是功能性差距，
   应作为已知边界说明，不要在销售材料里暗示实时协同。
6. **回滚失败的解释**：后端此前只在 `document` 编辑时较严格；D3 改派 / 改期后的任务仍可被删。
   本次修复后，后端 409，但 UI 需要把 409 变成「哪个产物被谁改过、因此不能整笔撤销」。

### 3.3 建议的三个原型改动（按优先级）

| 原型 | 改动 | 验收判据 |
| --- | --- | --- |
| 委托抽屉 / 页面 | 目标一句话 + 最多 3 份材料；固定展示允许动作与成本上限；提交后展示 `planning → 执行中 → done / 失败` | 新用户 3 分钟内发起一次委托；无需先读文档 |
| 执行台账 | 每条产物一行；`[S#]` 可点击定位来源；KPI；改派 / 改期 / 关闭 / 回滚入口；409 时显示原因 | 改派后回滚按钮 ui 直接解释「任务已被改派，不能整笔撤销」 |
| 首次体验 | Onboarding 增加「用示例材料委托一次」；demo 工作区预置一段会议纪要 | 注册 → 首次 `done` ≤ 15 分钟；事件漏斗可测 |

### 3.4 子页面地图（现行 63 个页面，按主线分组）

| 分组 | 代表路由 | 建议投入 |
| --- | --- | --- |
| 前门 | `/`、`/pricing`、`/legal/*`、`/auth/*` | 保持与 landing 口径一致；P1 更新 pricing hero |
| 工作区壳 | `/w/[wid]`（仪表盘）、`.../assistant` | P0：把 briefing / 委托 / 台账放在首屏 |
| 核心工具 | `.../board`、`.../my-tasks`、`.../task/[id]`、`.../decisions`、`.../documents` | 保持；任务详情挂决策与来源 |
| 执行台账 | `.../assistant/executions`、`.../assistant/executions/[id]`、`.../assistant/chat` | P0：证据、纠偏、回滚 |
| 协作 / 知识 / 规划 | `.../im`、`.../meetings*`、`.../calendar`、`.../approvals*`、`.../wiki`、`.../files`、`.../okr`、`.../workflows` | 维护模式，冻结新增 |
| 长尾 / 垂直 | `.../gov-doc`、`.../deliverables`、`.../remote-control`、`.../whiteboards`、`.../databases` | 不删除、不占首屏 |
| 管理 | `.../members`、`.../settings*`、`.../billing`、`.../analytics` | 补执行指标与成本看板 |

---

## 4. 技术选型与架构

### 4.1 选型判断

| 层 | 现状 | 结论 |
| --- | --- | --- |
| Web / API | Next.js 16 App Router + Route Handlers，一个 TS 代码库 | **保留**。没有证据要求现在拆 NestJS / 微服务 |
| 数据 | PostgreSQL 18 + Prisma 7 + `@prisma/adapter-pg` | **保留**。RLS 是真正的差异化，别绕过它 |
| 认证 | Better Auth + 短 JWT + 刷新 cookie / 会话 | **保留**；补充 MFA / SSO 只在企业客户合同触发 |
| 实时 | 主要是 SSE（工作区事件、任务聊天、远程控制信令）+ 通知 / IM 未读 30 秒轮询 | 单实例够用；多实例前必须处理跨实例总线 |
| 限流 | 有 Redis 则共享固定窗口，无 Redis 降级为进程 Map | 可接受；需要在多实例部署必配 Redis 的 runbook 中写死 |
| 队列 / 后台 | 独立 cron 容器调用 `/api/cron/*`；`agent-execution` worker 每批有界处理 | **保留**；不要再造一个 broker，除非有跨实例 worker 需求 |
| 文件 | `/app/uploads` 本地卷（任务 / 文档 / 附件文件）；会议录制 start 路由另有 S3 配置 | 单机私有化 OK；水平扩展或对象存储备份需把通用上传也切到 S3 兼容存储 |
| AI | DeepSeek 主 + OpenAI fallback；`DEEPSEEK_BASE_URL` / 模型名可用环境变量覆盖 | 基本满足「客户已有 OpenAI 兼容网关」；非兼容协议适配等 G3 立项 |
| 桌面 / 移动 | Tauri 壳 / PWA / 移动构建 workflow | 维护模式；不要与 Web 主线抢时间 |

**不要现在做的事**：拆微服务、引入 Kafka、上 Elasticsearch、重写前端状态层、为每个长尾模块补 UI。

### 4.2 推荐的模块边界（逻辑模块化，不是物理拆分）

```
Web (apps/web)
  ├─ 身份与工作区：auth / session / member / permission / write-policy
  ├─ 决策执行（主线）：sources / plan / claim / worker / runbook / corrections / rollback
  ├─ 执行工具：tasks / decisions / documents / notifications
  ├─ 协作工具（维护）：im / meetings / calendar / approvals / announcements / workflows
  ├─ 管理：billing / analytics / settings / recycle-bin
  └─ 平台：prisma+RLS / rate-limit / metrics / cron / storage
        │
        ├─ PostgreSQL（唯一事实源，RLS at DB）
        ├─ Redis（限流；未来可做 SSE Pub/Sub）
        ├─ AI provider / Nexusloom sidecar（仅 AI 交付域）
        └─ uploads 卷 / S3（对象）
```

**建议加入架构门禁**：按目录约束的 import boundary（例如 `lib/ai/execution` 不反向 import
`components`）、新增路由必须进 OpenAPI 与权限矩阵的现有门禁继续保留；这些比再写一份架构长文有用。

### 4.3 典型数据链路

1. **普通 API 请求**：Browser → Next middleware（locale / CSP nonce / CSRF / CORS）→ Route Handler
   → `getWorkspaceContextV2`（认证、成员、矩阵、`write-policy`）→ `runWithWorkspace`（事务内
   `SET LOCAL app.workspace_id / app.user_id`）→ Prisma → PostgreSQL RLS → 统一 `{code,data,message}`。
2. **AI 决策执行**：`POST /api/v1/ai/execution` → 逐条鉴权材料 → `planning` 占位（唯一键 `(wid, delegationId)`）
   → LLM 受限计划 → 引用范围 / 私密内容 / 成员校验 → `pending` → cron worker 条件更新认领为 `processing`
   → `executeAiActionsStrict` 在同一事务内写文档 / 任务 / 通知 → `done` + `results`。
3. **周循环**：cron 到期 → 周计划 → 上一周任务事实（`follow-up.ts`）→ 本周计划 → 新执行；状态与失败进 `dead_letter`。
4. **实时事件**：写事务提交后 `emitWorkspaceEvent`（进程内 EventEmitter）→ SSE 连接；断线由轮询 / 重连补。

### 4.4 并发与一致性：做得好的地方

- 所有工作区读写走 `runWithWorkspace` + RLS；拒绝根因为 401/403 而不是统一 401；
- `(workspaceId, delegationId)` 唯一 + `planning` 占位 + 条件 `updateMany` 认领（`claim.ts` / `store.ts`）；
- 纠偏使用 `expectedUpdatedAt` 的毫秒窗口乐观锁，任务更新 / 通知 / 审计同一事务（`corrections.ts` 路由）；
- AI 动作是严格事务：任一动作失败整笔回滚（`executeAiActionsStrict`）；
- 回滚要求产物仍保持原样，并在删除时再次带条件（本次加固，见 §8）。

### 4.5 并发与一致性：已处理与仍需处理的缺口

1. **已修（第二轮）— 终态回写失败曾会造成重复执行**。原问题是：`worker.ts` 在业务事务提交后
   调用 `completeAgentExecution` 失败时留下 `processing`，60 秒后 `claimNextAgentExecution()`
   会再次认领过期行并重放整个 plan；由于没有动作级幂等，文档、任务、通知会被重复创建。
   现在执行器在 execution 绑定下按 `(executionId, actionIndex, type)` 派生确定性 UUID：
   `createDocument` / `createTask` 重放时先按同 workspace 查找已有产物并直接复用；
   `notify` 用 `createMany({ skipDuplicates: true })` 的 `ON CONFLICT DO NOTHING` 幂等，不需要放宽
   通知 SELECT 的 RLS。真库用例 `agent-execution-idempotency.test.ts` 验证同一 execution 两次重放后
   文档 / 任务 / 通知仍各 1 条。**部署注意**：若上线瞬间仍有旧代码已提交业务但未完成回写的行，
   先人工核验，避免旧随机 ID 产物与新确定性 ID 产物并存。另：幂等只防重复，不替代引文语义校验。
2. **P1 — 多实例 SSE 丢事件**。`workspace-events.ts` 是进程内 EventEmitter，代码自己会告警；
   多副本 / K8s 下实时事件不跨进程。上多实例前把 `workspaceEvents` 换 Redis Pub/Sub（Redis 已有依赖），
   或明确单副本部署并禁扩。轮询兜底存在但会放大请求量。
3. **已修（第四轮）— owner/admin 代撤销被通知 RLS 误杀**：`rollbackAgentExecution` 原用当前
   `actorId` 作为 `app.user_id`，而 `notifications` SELECT 策略在 `app.user_id` 已设置时只放行
   `user_id = app.user_id` 的行；代撤销不是通知接收者时预检会 409。现在 route 在 owner/admin + delete
   权限校验通过后传 `{ allowProxy: true }`；rollback 在该路径下清空 `app.user_id`（仍钉住 workspaceId），
   且未声明 allowProxy 的代撤销在访问任何产物前就 403。真库加固模式测试已复现 admin 看不到他人通知，
   并验证清空 user_id 后三类产物全部删除、执行 `rolled_back`（见 §13）。
4. **P1 — 生产 schema 落后**（见 §1）：先完成受控迁移和 RLS 重新激活，再谈全量 RLS 覆盖。
5. **P2 — 剩余 P 类 RLS 豁免** 17 张表中有 9 张有租户父级（`ai_messages`、`database_*` 等），
   依赖同事务父表兜底；下一次出现「只按 id 改子表」的路径时会再次成为跨租户风险。
   `key_results` 的教训已经说明触发条件是真的。
6. **P2 — `uploads` 本地卷**：水平扩容 / 客户备份需要对象存储或共享卷；当前单机私有化可行。
7. **P2 — 固定窗口限流**：边界瞬时双倍放行；Redis 故障时降级到进程内会稀释限流，属于可接受权衡。

---

## 5. AI：护栏已经很强，但「证据可信」还没闭环

### 5.1 已有的护栏（应保留并宣传其边界）

- 模型只做规划；只有 `createDocument / createTask / notify` 三类白名单动作自动执行（`plan.ts`）；
- 计划由服务端持有：`agent_executions.plan`；worker 用 execution 租约作为写锚点；建议通道
  用服务端 `ai_execution_plans` 状态机（`/ai/orchestrate` 只接受 planId）；
- 材料由服务端按 ID 读、逐条鉴权，不接受客户端正文；材料与用户输入进入 user 段并包成不可信数据；
- `[S#]` 越界、无材料却引用、任务 / 通知复制私密原文（≥24 非空白字符）都有确定性拒绝；
- 第三轮起：每个 `[S#]` 后必须紧跟 `[S#]「原文摘录」`，摘录归一化后须是对应材料实际送入模型片段的连续子串（≥8 字符）；
- 预算 / token 上限 / 占用幂等 / 人工纠偏 / 回滚 / 台账 / 周回访都已落库。

### 5.2 仍未闭环的环节

| 缺口 | 影响 | 建议 |
| --- | --- | --- |
| 引文原只验证编号范围（**第三轮已修**） | 模型可以引用不存在的原文；现在只能挡住伪造摘录，仍挡不住“摘录真实但不支持结论” | **已补**：每个 `[S#]` 后必须紧跟对应材料原文摘录，做 NFKC / 大小写 / 空白 / 引号归一化后的子串匹配；语义支持仍待 LLM / 人工评测 |
| 动作级幂等缺失（§4.5） | 重启或终态失败曾可能重复创建产物 | **第二轮已修**：确定性产物 UUID + 任务 / 文档复用 + 通知 `skipDuplicates`；真库重放 2 例通过 |
| 没有评测集 / 模型回归（**第八轮已建**） | 换模型、改 prompt 后只能靠人工看；无法量化注入抵抗与结构合规 | **已补**：36 条金标 + 确定性评分器，含 prompt injection、无材料、超预算、跨租户、空结果；`decision-eval` 测试进 CI。真模型 live 用当前 Session 的 tokenrouter 路由：初跑 27/36，提示词加固后 33/36；预算修正后重放 35/36；2026-12-22 新 live 全量 35/36；JSON 修复/重试后重放 **36/36**（§18.4–18.7） |
| 模型成本表只认 DeepSeek / OpenAI 名称，未知模型回退到 DeepSeek 价（`usage-tracker.ts`，**第七轮已修**） | 私有化 / 国产模型下预算与成本口径失真 | **已补**：未知模型返回 null 并落库 `cost_priced=false`，成本只汇已定价；另列 unpriced 调用 / Token（见 §17）。可配置价格表仍未做 |
| 文本里出现「AI 不替人拍板」等与执行的冲突 | 用户预期错误 | landing 第一轮已改；pricing hero / metadata / 首栏功能文案第二轮已改，与 v3 一致 |

### 5.3 AI 路线图

- **现在**：引文子串校验与 worker 故障注入已在第三轮补上；动作级幂等在第二轮、执行事件在第一轮完成。下一步是测模型对 `[S#]「原文摘录」` 格式的遵循率并做语义评测。
- **已补（第八轮）**：36 条决策执行金标 + 离线评分器 + 可选 live runner；真模型门禁尚未跑。
  费用与调用日志看板已接 usage 与 unpriced 口径；模型可插拔适配层（G3 立项后再写）。
- **不做的**：通用 Agent 工具调用、自动改派 / 改期 / 关闭 / 删除 / 支付 / 外部发送、更多 AI 能力域。

---

## 6. 测试与质量

**已有**：单测 / 集成 / 真库 RLS / 加固模式 RLS / 真实浏览器 E2E / 生产构建 / 零覆盖棘轮 /
API 契约 / 权限门禁 / OpenAPI 引用 / 安全审计 / 部署包真跑 / 依赖年龄门 / 自测变异门。
这套「门禁也要有门禁」的工程纪律，是项目最值钱的资产之一。

**缺口**（按优先级）：

1. **执行链失败恢复**：第二轮补了 executor 重放与回滚原样条件的真库用例；第三轮补了完整 worker 故障注入：
   终态回写两次失败 → 留 `processing` → 租约过期 → 真实 `claimNextAgentExecution` 重新认领 → 重放 →
   终态 `done`，产物仍各 1 条。**仍缺**：模型真实输出对该格式的遵循率数据（见 §12）。
2. **E2E 新主线依赖真实模型**：默认 CI 跳过 `E2E_REAL_AI`；可以接受不烧钱，但必须有一个
   可重复的 **stub provider** E2E（固定 JSON 计划 → 真实 worker → 文档 / 任务 / 通知 → 纠偏 → 回滚）。
3. **负载 / 容量**：没有对 SSE 连接数、并发执行、周循环批量、项目列表大分页的压测。
   `workspace-events` 监听器上限 100、内存限流 10k key 都只是代码保护，不是容量证明。
4. **浏览器覆盖偏长尾壳层**：应把预算集中在「委托 → 产物 → 纠偏 → 回滚 → 周回访」这一条主旅程。
5. **覆盖率**：全局行覆盖阈值只有 3.5%（历史债）；CI 的零覆盖清单是正确方向，但不要用
   functions/branches 的高数值制造信心。

**建议首批 5 个测试**：

- D3 改派后回滚 409（本次补齐 unit 条件；应再加真库 / E2E）；
- 终态回写失败 → 租约过期 → 产物不重复；
- 无权限 / 跨租户材料读取 → 422 且不调用模型；
- `[S1]` 引文子串不存在 → 拒绝（第三轮已补）；
- 周循环“手动 + cron 同时到期”只有一条进入模型。

---

## 7. CI/CD、部署、运维与文档

### 7.1 CI/CD 优点

- 主 workflow 14 个 job，PR 上跑 lint / typecheck / 多道静态门禁 / 单测 / 加固 RLS / E2E / 构建；
- 依赖年龄门、Dockerfile 镜像门、迁移漂移门、RLS 激活通道门、权限门禁均有自测；
- `deploy/` 有 preflight、deploy、rollback、备份恢复、离线镜像包；私有化交付路线明确（1B）。

### 7.2 需要补的运维动作

| 事项 | 状态 | 建议 |
| --- | --- | --- |
| 生产 schema 落后（见 §1） | OPEN，需要 owner 批准 DDL | 按 `docs/ops/prod-schema-rls-convergence.md` 在 Neon branch 预演 → 备份 → 迁移 → 激活 → posture 对账 → 回归 |
| 监控 | 进程内 RED + `/api/metrics` + GitHub Smoke + 外部 uptime（免费档）；无长期时序存储 | 先在客户侧接 Prometheus/Grafana 或托管日志；不承诺 SLO 直到有 ≥2 周真实数据 |
| 发布 | 主版本已可镜像 / 离线包；无固定正式 SaaS 域名；Vercel 仅演示 | 私有化交付为主，演示环境只做试用；README 已改 |
| 回滚 | 应用镜像可回退；DB 迁移无 down（Prisma） | 每次 DDL 前快照；把「迁移 + RLS 激活」纳入同一变更单 |
| 部署多副本 | 未验证，SSE 与限流有单实例假设 | 先单副本 / 单机；如需多副本，先做 Redis Pub/Sub 与共享对象存储 |

### 7.3 文档治理

文档量已经不是「不够」，而是「太多且互相覆盖」。建议：

1. 建 `docs/README.md` 索引，只列「现行口径 / 现行 runbook / 现行 ADR」；历史文档放 `archive/` 或页首标注；
2. 所有含数字的文档写明 `measured_at` + 复现命令，禁止把快照当现状；
3. `OPEN-DECISIONS` 只保留未决；已完成项不要再用「当前」字样叙述（现状表已 RESOLVED，但旧文仍被引用）；
4. 把「产品定位 / 架构 / 数据模型 / API 约定 / 部署 / 安全」六份做成可打印的现行手册；
5. 鼓励写 ADR，但每个季度合并一次被推翻的口径，避免 90 份文档变成考古现场。

---

## 8. 本次已完成的修改（可直接验证）

| # | 文件 | 修改 | 验证 |
| --- | --- | --- | --- |
| 1 | `web/lib/ai/execution/rollback.ts` | 回滚预检从「文档 title+markdown / 任务 title+非 done / 通知存在」升级为完整原样条件：文档（作者、未发布、未分享、未移动、currentVersion=0、私有、默认图标等）、任务（描述、优先级、状态 todo、负责人、截止日、创建者、排序、未被阻塞 / 挂父 / 加里程碑 / 分享）、通知（类型、接收者、消息）。删除时再次带同一条件，count ≠ 1 则 409 并整体回滚 | `agent-execution-rollback.test.ts` 7/7 通过（原 2 例 + 新增 5 例） |
| 2 | `web/tests/unit/agent-execution-rollback.test.ts` | 新增 5 个用例：D3 改派 / 改期等字段不匹配即 409；文档发布 / 分享被拒；删除时并发变更 count=0 回滚；owner/admin 代撤销仍按原执行 actor 校验；where 条件精确断言 | 同上 |
| 3 | `docs/design/POSITIONING-2026-12.md`（新） | 统一现行定位 v3：一句话、目标用户、对标飞书 / 钉钉的取舍、唯一主流程、能力边界、指标、定价提案、优先级、需要用户拍板的问题 | 文档；见 §2 |
| 4 | `README.md` | 更新主线、AI 决策执行章节、辅助 AI 说明、演示实例链接；删除「AI 不直接修改业务数据 / 所有建议需确认 / 无固定域名」等过期口径 | 文档 |
| 5 | `web/messages/zh.json` / `en.json` | landing 去掉不存在的「批准执行 / approve the run」表述，改为委派、执行后监督、纠偏与回滚；修正「AI 不替人拍板」 | i18n JSON 合法；建议跑 i18n 校验测试 |
| 6 | `docs/design/POSITIONING.md`、`PRODUCT-DESIGN-2026Q4.md`、`docs/market/competitive-analysis.md` | 页首标注历史口径与现行文档链接 | 文档 |
| 7 | `web/lib/ai/execution/worker.ts`、`web/app/api/v1/ai/execution/[id]/corrections/route.ts`、`.../rollback/route.ts`、`web/lib/analytics-whitelist.ts` | 新增 4 个楔子事件：`decision_execution_done` / `_failed`（仅 dead_letter 终态）/ `_corrected` / `_rolled_back`；worker、纠偏、回滚成功提交后发 `trackServerEvent` | 白名单 / 事件契约 / worker / access / corrections / rollback 7 个测试文件 47 例通过 |

**第一轮未做、第二轮（本地）已补**：§0 第 3 条（动作级幂等，含真库重放用例）；决策驾驶舱的
终态成功率 / 回滚率 / 人工纠偏执行数（由 `agent_executions` 聚合，未改 `analytics/overview` 旧漏斗）；
pricing metadata / hero / 首栏功能文案统一到 v3；另补回滚原样条件的真库用例。

**第一轮仍未做、后续已补**：`[S#]` 引文子串校验与完整 worker 故障注入见 §12；owner/admin 代撤销 RLS、
Onboarding 示例材料委托、`analytics/overview` 执行事件接入见 §13。

**仍未做**：真实试用（§0 第 5 条）；生产迁移；stub-provider E2E。

### 8.1 本轮验证记录

| 命令 | 结果 |
| --- | --- |
| `python3 scripts/check_rls_coverage.py` / `check_rls_exemptions.py` | 均 PASS；84 个租户表 / 93 张 RLS 启用 / 17 张豁免与登记一致 |
| `node node_modules/typescript/bin/tsc --noEmit`（`web/`） | 通过（无输出） |
| `eslint`（全部改动 TS 文件，`--max-warnings 0`） / `prettier --check`（全部改动文件） | 通过 |
| `vitest run` 执行链 + 埋点契约 + i18n keys 的 7 个文件 | 47/47 通过 |
| `vitest run agent-execution` | 11 个文件通过、4 个跳过；89 通过 / 14 跳过 |
| `vitest run analytics` | 9 个单测文件 94 例通过；1 个集成文件因本机未启动 `127.0.0.1:3000` 服务而 ECONNREFUSED，非代码回归 |

未跑：全量 475 个单测文件、E2E、真实模型调用、生产 / 真库迁移。上述验证不能替代它们。

---

## 9. 30 / 60 / 90 天路线图（建议）

### 0–30 天：让主线可被验证、可信

- 完成本次修改的评审与提交；跑全量单测 / typecheck / lint / i18n 校验；
- 动作级幂等 + 终态回写的真库集成测试（先红后绿）；
- 把已落库的楔子事件接进看板与查询（`done` / `dead_letter` / 纠偏 / 回滚）；周回访覆盖率口径（第七轮已接）；
- stub provider 的 E2E：委托 → 产物 → 改派 → 回滚 409 → 未改派任务回滚成功；
- 生产 schema 迁移 + RLS 激活（owner 批准窗口）；
- 找 2–3 个团队做引导式试用，记录「首次委托是否在 15 分钟内完成」。

### 31–60 天：把信任链做深

- 引文子串校验（quote 字段 + 原文归一化匹配）→ 语义评测集；
- 首次体验改造：Onboarding 的「示例材料委托一次」（第四轮已改 step2 与助手示例入口；第五轮补首页顶部委托入口与 activation 口径）；pricing / README / landing / 销售一页纸同源；
- 执行成本与预算看板；模型价格表可配置；
- 回滚 409 的 UI 解释；台账证据可点击；
- 按真实试用数据决定定价包装与是否加人工确认。

### 61–90 天：再考虑扩张

- 只做一个互补集成：文档 / 会议纪要导入或任务 / 日历导出；
- 多副本前处理 SSE 的 Redis Pub/Sub 与对象存储；
- 根据试点证据决定是否继续 G3 模型适配层 / 真正的私有化交付；
- 不新增第二条 Agent 工作流，不恢复「飞书有什么就做什么」的排期。

---

## 10. 需要你拍板

1. **主买家**：先做 5–30 人团队的自助试用，还是以私有化 / 政务投标为主战场？两条路的首页、定价、服务承诺不同。
2. **「委托即执行」是否保留**：是否要对首次执行或特定动作加人工确认？现行 ADR-018 是不加，landing 此前却写成「批准」。
3. **定价单位**：席位、执行次数，还是混合；私有化是否改「建设费 + 年度运维」。
4. **首个互补集成**：文档 / 纪要导入、任务 / 日历导出，还是暂不做。
5. **是否允许把下一次会话的主目标设为「动作级幂等 + 楔子事件看板 + 真库失败恢复测试」**，而不是继续扩功能。

---

## 11. 第二轮：本机可落地的修复（2026-12-20）

按「先做本机能解决的」推进，全部改动不依赖生产数据库、外部账户或真人。

### 11.1 动作级幂等（原 P0）

- `web/lib/ai/executor.ts`：新增 `executionArtifactId(executionId, actionIndex, type)`，在 execution 绑定下
  用 SHA-256 派生 version-5 UUID；strict 与普通批量路径都把 actionIndex 传给执行器。
- `createTask` / `createDocument` 重放时先按 `(id, workspaceId)` 查找已有产物，存在即返回，不再 `create`；
  `notify` 使用 `notification.createMany({ skipDuplicates: true })`（`ON CONFLICT DO NOTHING`），
  不依赖 worker 能 SELECT 他人通知，不需要放宽 notifications 的 RLS。
- 普通「建议通道」（只有 decisionId、没有 executionId）行为不变，不生成确定性 ID。
- 测试：`agent-execution-strict.test.ts` 增加产物 UUID 稳定 / 重放复用 / `skipDuplicates` 断言（该文件 5 例）；
  新增真库测试 `web/tests/integration/agent-execution-idempotency.test.ts`（2 例，见 11.4）。

**仍建议补**：完整 worker 故障注入（终态回写失败后等租约过期、重新 claim、重放），当前真库用例验证的是
executor 幂等层；worker 认领 / 回写分支仍由单测覆盖。

### 11.2 决策驾驶舱指标（原 P1）

- `buildExecutionOverview` 的 `totals` 增加 `corrected`（有效人工纠偏记录的执行数，`readCorrections` 解析）、
  `successRate = done / (done + dead_letter + rolled_back)`、`rollbackRate = rolled_back / (done + rolled_back)`，
  0–100 整数，分母为 0 时为 0。
- `/api/v1/ai/execution/overview` 多选 `corrections`；[`DecisionCockpitPanel`](<F:/Nexus/corps/web/components/ai/DecisionCockpitPanel.tsx>)
  在状态摘要下显示终态成功率、回滚率与已人工纠偏执行数（zh / en 文案同步）。
- 测试：overview 纯函数 totals 精确断言（`corrected: 1 / successRate: 50 / rollbackRate: 33`）、
  API 路由 select 断言、面板渲染断言均通过。

说明：这是基于 `agent_executions` 的权威总览，不是 `analytics/overview`：后者第二轮时仍只展示旧漏斗；**第四轮已把 execution 事件汇总接进去，见 §13**。

### 11.3 定价页口径

- `zh.json` / `en.json` 的 pricing metadata description、hero title、subtitle、首栏 feature 文案，
  以及 `web/lib/pricing.ts` 的 `FEATURE_COLUMNS[0]`，从「讨论结论自动落位」改成「把一次委托，变成可执行的决策」。
- `pricing-page.test.tsx` 的 H1 断言同步更新；pricing 相关测试通过。

### 11.4 本机真库验证

用本机 Docker 启动一次性 `postgres:16-alpine`（端口 55432，未接入任何现有数据库），执行完整
`prisma migrate deploy`（含 75 个迁移）后运行新增真库测试，2/2 通过：

1. 同一 execution 连续两次执行 strict actions（第二次改新租约模拟重新认领）后，document / task / notification 仍各 1 条，
   结果 ID 相同；
2. 任务改期后整笔回滚 409、产物仍在；恢复原期后回滚成功，三类产物各 0 条、执行状态 `rolled_back`。

这同时证明回滚的 pristine 条件与实际数据库默认值（icon / sortOrder / visibility 等）匹配。未在生产库写入，
未跑全量 E2E / 全量单测 / 真模型调用。

验证观察：在一次长时间空闲后的本地容器上，这个集成文件曾出现 1 例失败（现场输出未保留）；随后在新库、
启用 RLS 的库以及最终重跑中均为 2/2 通过。已把两条用例的单独超时预算提高到 90s，但仍应关注 CI 是否复现
该抖动，不能把它当作完全稳定。

### 11.5 第二轮结束时留到下一轮的本机事项

前五项已由第三 / 四轮处理（见 §12、§13）。仍不在本机可完成范围 / 未做：

- 生产 schema 收敛、真实试用、stub-provider E2E；
- Onboarding 已改 step2 + 助手示例材料入口（第五轮补首页首屏入口与 activation 口径，见 §14）；
- `analytics/overview` 的 execution 汇总、首次价值时间 P50 / P90 与驾驶舱人工纠偏率已接（第六轮）；
  驾驶舱周回访覆盖率已接（第七轮）。

---

## 12. 第三轮：worker 故障注入与原文摘录校验（2026-12-20）

### 12.1 完整 worker 终态失败恢复

- 新增真库测试 `web/tests/integration/agent-execution-worker-recovery.test.ts`：只对
  `completeAgentExecution` 做故障注入（初始写入与 worker 的立即重试各失败一次），
  `claimNextAgentExecution`、`executeAiActionsStrict`、终态更新都走真实实现。
- 断言链路：首次 `processAgentExecutionBatch(1)` → `claimed: 1, completed: 0` → 执行行留
  `processing`、`results` 为 null、无 `lastError` → 文档 / 任务 / 通知各 1 条 →
  把 `leaseUntil` 改到过去（模拟 60s 租约到期）→ 第二次真实认领并重放 → 状态 `done`、
  `leaseUntil=null`、结果 3 项 → 三类产物仍各 1 条。
- 在本地一次性 PostgreSQL 16（完整 75 个迁移）上通过；该用例 120s 超时预算。

### 12.2 `[S#]` 原文摘录校验

- `web/lib/ai/execution/sources.ts`：
  - `privateContents` 与 `refs` 同序同长（空白材料也占位），使 `[S#]` 的编号能精确映射到
    模型实际看到的 included 片段；
  - `assertSourceCitations(markdown, sourceContents)`：每个 `[S#]` 后必须紧跟原文摘录，
    格式 `[S#]「原文摘录」`（也接受 `“…”`、`"…"`、`` `…` ``，以及 `[S#]: 「…」` 的可选冒号/空白）；
  - 摘录先做 NFKC、小写、去空白 / 零宽字符 / 引号样式归一化，再要求**至少 8 个字符**且是对应
    来源 `privateContents[index]` 的连续子串；缺摘录、太短、张冠李戴、改写 / 拼造都会抛
    `ExecutionSourceError`（路由映射 422）。
- 调用方：通用委托入口传入 `sourceBundle.privateContents`；周运营决策不绑定材料，显式传 `[]`。
  `buildDecisionExecutionSystemPrompt` 与 user prompt 同步要求 `[S#]「原文摘录」`。
- 单测：`agent-execution-sources.test.ts` 覆盖原文通过、缺摘录、过短、跨来源错误、换行 / 空白 /
  大小写 / 全角数字归一化后的匹配。
- **边界（必须如实对外）**：这只证明“摘录确实来自对应材料”，**不证明摘录在语义上支持结论**；
  模型仍可能挑一句真实但不支持结论的话。另一个未测项是新格式在真实模型上的遵循率——
  提示词已变严格，若不遵循会得到 422 而不是带引文的文档。

### 12.3 本轮验证

- `tsc --noEmit` 通过；本轮改动文件 `eslint --max-warnings 0`、`prettier --check` 通过。
- `vitest run agent-execution`：11 个文件通过、6 个跳过；92 通过 / 17 跳过。
- 本地 Docker PostgreSQL 16（完整 migrations）上，`agent-execution-idempotency.test.ts` 与
  `agent-execution-worker-recovery.test.ts` 合计 **3/3 通过**；测试容器用后删除。
- 未跑：全量单测、E2E、真实模型调用、生产迁移。

---

## 13. 第四轮：本机剩余三项（2026-12-20 深夜）

### 13.1 owner/admin 代撤销的 RLS 修复（原 P1）

- **先复现再修**：真库测试确认 `notifications` 行级安全已 ENABLE + FORCE，且 admin 的
  `app.user_id` 看不到发给发起人的通知（0 行）。原 `rollbackAgentExecution` 用当前操作人 user_id
  打开事务，预检 `notification.findFirst` 会拿到 0 行并误报 409。
- `web/lib/ai/execution/rollback.ts` 新增 `RollbackOptions { allowProxy?: boolean }`：
  - 非发起人且未声明 `allowProxy` → 在访问任何产物前 403；
  - `allowProxy` 路径下事务不设置 `app.user_id`（`runWithWorkspace(..., "")`），让 notifications
    的 workspace 策略放行，所有查询仍显式带 `workspaceId`；发起人自己的撤销仍钉住原 user_id；
  - 路由只在既有的 owner/admin 判定 + 文档 / 任务 delete 权限校验通过后、且 `target.actorId !== 当前用户`
    时传 `{ allowProxy: true }`。
- 测试：`web/tests/unit/agent-execution-rollback.test.ts` 增加未授权代撤销 403 / 空 user_id 断言；
  `agent-execution-access.test.ts` 增加 owner/admin 代撤销传参和权限检查用例；
  新增 `web/tests/integration/agent-execution-rollback-rls.test.ts`（NOBYPASSRLS 应用角色）：
  验证 RLS 隐藏通知 → 无 allowProxy 403 → allowProxy 后整笔回滚成功、三类产物各 0。

### 13.2 Onboarding：用示例材料委托一次

- `web/components/Onboarding.tsx`：step2 从「创建首个任务 / 去看板」改成「用示例材料委托一次 /
  去助手体验」，跳 `/w/{wid}/assistant?example=1`；移除了「工作区已有任务就跳过第 2 步」的逻辑
  （已有任务 ≠ 用过 AI 主线）；step4 链接改到助手页。中英文文案同步，并更新文案。
- `web/components/ai/AgentExecutionPanel.tsx`：识别 `?example=1` 后显示示例卡：
  - 点击「创建示例材料并填入」→ `POST /workspaces/{wid}/documents` 创建双语示例文档
    （支付联调项目复盘），自动加入材料列表、选中为来源、预填委托指令；
  - 用户仍可修改后自己点「开始执行」；成功提交后隐藏示例卡并清掉 URL 参数；
  - 修复了初始/刷新材料请求晚返回会覆盖示例材料的竞态（用 ref 合并示例项）；
  - 失败显示独立错误，不阻塞原表单。
- 测试：`onboarding.test.tsx` 更新 step2 href 与「taskCount>0 不跳步」；
  `agent-execution-panel.test.tsx` 新增示例模式测试（创建文档 payload、来源勾选、预填输入）。
- **第五轮已补**：首页顶部委托入口、`activation_completed` 与激活漏斗切换（见 §14）。

### 13.3 `analytics/overview` 接入执行楔子事件

- 新增 `web/lib/analytics-execution.ts`：`summarizeExecutionEvents` 只统计四个
  `decision_execution_*` 事件，返回 `done / failed / corrected / rolledBack / successRate / rollbackRate`。
  成功率 = done/(done+failed+rolled_back)，回滚率 = rolledBack/(done+rolledBack)，均为 0–100 整数。
- `GET /api/v1/workspaces/:wid/analytics/overview` 返回新增顶层 `execution` 字段；分析页新增
  「AI 决策执行（近 14 天）」区，展示四项计数与比率，`eventsTruncated` 时提示只覆盖已加载事件。
  中英文 `analytics` 文案已补。
- 口径限制：这是**事件次数**，`corrected` 按纠偏次数计（同一执行可多次）；`done / failed / rolledBack`
  各只在终态记一次；权威执行状态仍以决策驾驶舱（`agent_executions`）为准。事件样本被截断时指标也不完整。
- 测试：新增 `web/tests/unit/analytics-execution.test.ts`（计数、忽略无关事件、零分母）；
  `analytics-event-lands.test.ts` 增加新字段返回断言。HTTP 端到端 / 真库写入到页面展示未在本机跑。

### 13.4 验证与边界

- `tsc --noEmit`、改动文件 ESLint / Prettier 均通过。
- 重点单测 8 个文件 **58/58 通过**（rollback / access / panel / sources / onboarding / analytics-execution /
  analytics-whitelist / i18n-keys）。
- `vitest run agent-execution` 全过滤 **11 个文件通过 / 7 个跳过；95 通过 / 18 跳过**（无数据库 env，真库文件按设计跳过）。
- 本地一次性 PostgreSQL 16（完整 75 个迁移 + RLS 激活）上，三份执行真库测试合计 **4/4 通过**
  （幂等 2 + worker 恢复 1 + 代撤销 RLS 1）；容器用后删除。
- 未跑：全量单测、浏览器 E2E、真实模型调用、生产迁移。

---

## 14. 第五轮：首页委托入口与激活口径（2026-12-21）

### 14.1 首页第一入口改成委托

- 新增 `web/components/DelegationEntry.tsx`，并在 `web/app/[locale]/w/[wid]/page.tsx` 的
  顶部（仪表盘 / Widget 之前）渲染：标题「把一次委托，变成可执行的决策」、说明，以及
  「发起委托」（`/w/{wid}/assistant`）和「用示例材料试一次」（`?example=1`）两个入口。
  这一步解决的是「首屏是仪表盘 Widget，看不到主线」；用户仍进入助手页完成材料选择与执行。
- 中英文 `dashboard.delegation*` 文案已补；新增 `tests/unit/delegation-entry.test.tsx` 校验两个
  href 与标题。`Onboarding` 的 step2 仍保留第四轮的示例委托入口。

### 14.2 激活改成首条决策执行完成

- `web/app/api/v1/workspaces/[wid]/tasks/route.ts` 删除创建任务后的 activation 判定、事务内
  `taskCount` / `dupCount` 查询与 `isFirstTask` 返回字段；`create_task` 事件仍保留（行为埋点），
  但不再触发 `activation_completed`。
- `web/lib/analytics-activation.ts`：
  - `shouldActivate` 改为 `isFirstExecution && dupCount===0 && minutesSinceRegister≤15`；
  - 新增 `trackFirstExecutionActivation({ workspaceId,userId,executionId,delegationId })`：
    排除 `weekly-*` 周运营决策；在 `runWithWorkspace` + `runWithAuthOpTx("cron")` 内读
    `analytics_events`（成功率和 activation_completed 幂等计数）与发起人 `createdAt`；
    只有本工作区首条 `decision_execution_done` 且注册 15 分钟内才写入 `activation_completed`；
    查询/写入失败记日志并返回 false，不阻塞 worker。
- `web/lib/ai/execution/worker.ts` 的两条成功路径在 `decision_execution_done` 事件之后调用该 helper。
- `web/app/api/v1/workspaces/[wid]/analytics/overview/route.ts` 的激活段漏斗从
  `register_success → create_task → activation_completed` 改为
  `register_success → decision_execution_done → activation_completed`；
  `lib/api-messages.ts` 补 `funnelDecisionExecutionDone` 中英标签，`messages/*.json` 与
  `web/e2e/analytics.spec.ts` 的漏斗描述同步。
- `CORE_EVENTS` 增加 `decision_execution_done`（核心活跃 / 严格活跃现在也认主线事件）。
- 测试：重写 `analytics-activation.test.ts`（布尔边界 + helper 的幂等、非首条、超时、weekly、失败
  隔离）；`agent-execution-worker.test.ts` 校验 done 后调用 helper；
  `agent-execution-worker-recovery.test.ts` 断言首次失败无 done/activation、重放成功各一条；
  `agent-execution-rollback-rls.test.ts` 增加 NOBYPASSRLS 应用角色下首条 done → activation
  写入与幂等；`analytics-time.test.ts` 更新核心事件集合为 7 个。

### 14.3 边界与验证

- 历史数据：旧工作区已经有 `activation_completed` 的不再补写；新口径上线后激活漏斗中段会从
  旧的 create_task 切换为 decision_execution_done，跨版本看板需按时间解释。`weekly-*` 周期决策
  不计首次主动激活；helper 依赖 done 事件已成功落库（done 埋点写入失败则不激活）。
- 首次价值时间的 P50 / P90 已在第六轮接入 `analytics/overview.firstValue`。
- 验证：`tsc --noEmit`、改动文件 ESLint / Prettier 通过；重点单测 7 个文件 **46/46 通过**
  （activation / time / worker / delegation-entry / i18n-keys / analytics-execution / onboarding）；
  本地 PostgreSQL 16 + 完整迁移 + RLS 激活上三份执行真库测试 **5/5 通过**
  （幂等 2 + worker 恢复 1 + 代撤销 RLS 2，含新增 activation 断言）；`vitest run agent-execution`
  全过滤 **11 个文件通过 / 7 个跳过；95 通过 / 19 跳过**。
- 未跑：浏览器 E2E、真实模型调用、生产迁移。

---

## 15. 第六轮：首次价值时间 P50 / P90 与人工纠偏率（2026-12-21）

### 15.1 首次价值时间 P50 / P90

- `web/lib/analytics-execution.ts` 新增 `summarizeFirstValue(events)`：按 userId 取窗口内最早
  `register_success` 与最早 `decision_execution_done`，计算「注册 → 个人首条 done」的分钟数中位数
  （保留 1 位小数）、P90（最近秩法）与样本数；没有同时具备两条事件的用户时返回三个空值 / 0，
  不造 0 分钟。
- `analytics/overview` 新增顶层 `firstValue: { samples, medianMinutes, p90Minutes }`；分析页执行区块底部展示
  「首次价值时间：中位数 X 分钟 · P90 Y 分钟（N 位近 14 天注册并完成首条决策执行的用户）」，无样本时展示空态。
  中英文 `analytics.firstValue*` 文案已补。
- 口径限制：只算 14 天事件窗口内同时有注册与 done 的 userId 关联样本，因此是窗口样本 P50 / P90，不是
  全量历史 cohort；`eventsTruncated` 时也只覆盖已加载样本。
- 测试：`tests/unit/analytics-execution.test.ts` 补中位数、无样本、复注 / 负时长钳制；
  `analytics-event-lands.test.ts` 断言新工作区 `firstValue` 为空样本对象。

### 15.2 人工纠偏率

- `web/lib/ai/execution/overview.ts` 的 totals 新增 `correctedDone` 与 `correctionRate`：
  `correctedDone` 是窗口内有有效结构化纠偏日志的 `done` 执行数，`correctionRate =
  correctedDone / done`（0–100 整数，无 done 时为 0）。原 `corrected` 仍表示窗口内任意状态的
  被纠偏执行数，不冒充纠偏率。
- `DecisionCockpitPanel` 的健康摘要改为展示成功率 / 回滚率 / 人工纠偏率（分子分母同时写出）。
  中英文 `cockpitHealthSummary` 文案同步。
- 测试：`ai-execution-overview.test.ts` 更新 totals 精确断言，并新增「rolled_back / dead_letter 的
  纠偏不计入分子」用例；`decision-cockpit-panel.test.tsx` 更新摘要文案断言。

### 15.3 验证与剩余

- 验证：本轮改动文件 Prettier / ESLint / `tsc --noEmit` 通过；重点 + 契约单测 7 个文件 **48/48 通过**
  （analytics-execution / ai-execution-overview / decision-cockpit-panel / i18n-keys /
  api-messages / analytics-whitelist / analytics-event-contract）；`vitest run agent-execution`
  全过滤 **95 通过 / 19 跳过**。
- 本轮未改数据库、worker 执行链或 activation 逻辑；第五轮的真库 **5/5** 与 `agent-execution`
  过滤验证仍适用。
- 仍未做：stub-provider E2E、真模型 live 的语义评审与多次采样（最新原始 live 35/36，修复重放 36/36，见 §18.7）、
  浏览器 E2E 主旅程、真实试用与生产迁移。

---

## 16. 第七轮：周回访覆盖率（2026-12-21）

### 16.1 口径（先固定定义）

- 统计对象：决策驾驶舱总览窗口（近 8 个 UTC 周、最多 500 条可见执行）内 `delegationId` 为
  `weekly-YYYY-MM-DD` 且 plan 带服务端 `followUpWeek` / `followUpHit` 的周决策。
  分母 `followUpAttempts` 是这些已生成周决策的条数；分子 `followUpHits` 是 `followUpHit === true`
  的条数；`followUpRate = round(hits / attempts * 100)`，无样本时为 `null`（不显示成 0%）。
- `followUpHit === true` 的含义：生成本周决策时，服务端确实读到了**上一 ISO 周**的周执行
  （`previousWeeklyDelegationId(now)`，与 `weekly-*` 同一 UTC 周一口径）。包括已完成执行的任务
  事实，也包括 dead_letter / rolled_back / pending / processing 等可见执行状态和它的发起人备注
  ——「回访到了」不等于「上周成功」，更不等于「模型已改正」。
- 仍为 `planning` 的内部占位、上周无记录、普通成员看不到他人执行、读取异常降级，均不算命中；
  但只要有本周周决策成功生成并落盘，这些失败尝试仍进分母（是一次没有命中来源的尝试）。
- 旧记录没有服务端标记，不进分子 / 分母；`dead_letter` 的周占位没有 plan 标记，不计；普通
  委托即使在 plan 里带同名字段也不计。`followUpHit` 不从模型 summary / 文档文案 / 前缀推断：
  `decision-loop` 调用 `loadWeeklyFollowUpDetails` 取得事实，并在重新组装 plan 时以服务端值
  覆盖模型返回的同名字段。
- `overview.weeks[]` 用同一套 `followUpAttempts` / `followUpHits` / `followUpRate` 按周分桶
  （按本次周决策 createdAt 的 UTC 周一）。

### 16.2 实现

- `web/lib/ai/execution/follow-up.ts`：`loadWeeklyFollowUp` 保留原 string 返回（兼容调用方和测试），
  新增 `loadWeeklyFollowUpDetails` 返回 `{ markdown, week, hit }`。
- `decision-loop.ts` 在生成 plan 时落库 `followUpWeek` / `followUpHit`。
- `overview.ts` 的 totals 与 weeks 加入三个字段；`readFollowUpFact` 严格读取标记（week 必须是
  `weekly-YYYY-MM-DD`，hit 必须是 boolean）。
- `DecisionCockpitPanel` 在窗口提示后展示周回访覆盖率摘要 / 空态；中英文文案为
  `cockpitFollowUpSummary` / `cockpitFollowUpEmpty`。

### 16.3 验证与剩余

- 验证：本轮改动文件 Prettier / ESLint / `tsc --noEmit` 通过；聚焦单测
  `agent-decision` 全过滤 **51 通过 / 1 跳过**（跳过的是需要真库的 follow-up 集成用例），
  另跑 overview / cockpit / i18n / overview-route 等 6 个文件 **72/72 通过**；
  本轮未改 schema、迁移或 worker。
- 剩余候选：stub-provider E2E、真模型 live 的语义评审与多次采样（最新原始 live 35/36，修复重放 36/36，见 §18.7）、
  浏览器 E2E 主旅程、真实试用与生产迁移。

---

## 17. 第七轮（续）：未知模型 unpriced 成本口径（2026-12-21）

### 17.1 口径

- 之前 `estimateCost` 只认 `deepseek-chat` / `deepseek-reasoner`，其余模型按
  deepseek-chat 费率回退——私有化模型、聚合网关别名会被算成一个虚假的「低估值」。
  现在 `estimateCost` 对未命中定价表的模型返回 `null`；`recordAiUsage` 将它们记为
  `costPriced=false`、`cost=0`，token 照常记录。`costPriced=true` 只来自显式 `cost`
  参数或已知定价表。
- 用量统计口径：`calls` / `tokens` 仍含全部记录；`totalCost` / `today.cost` /
  `month.cost` / `cost` / `byCapability[].cost` **只汇总已定价行**；新增
  `unpricedCalls` 与 `unpricedTokens`（totals / today / month / byCapability），
  它们不属于成本，不能被读成 $0 的真实花费。
- 迁移 `20261221060000_ai_usage_cost_priced` 给 `ai_usage_logs` 加
  `cost_priced boolean NOT NULL DEFAULT true`；旧数据中模型不属于上述两个定价模型的
  行，其 `cost` 来自旧回退估值，迁移同时置 `cost=0, cost_priced=false`。已知 DeepSeek
  行保持 priced。没有可配置价格表（详见本节「剩余」）。
- 「unpriced」不是「免费」：只表示当前定价表没有依据；调用次数和 Token 仍进入配额与
  用量统计（配额按 Token + 次数计，不按成本计，不受本次改动影响）。

### 17.2 实现

- `web/prisma/schema.prisma` + 迁移与 `db/schema.sql` 快照；Prisma client 重新生成。
- `web/lib/ai/usage-tracker.ts`：`estimateCost` 返回 `number | null`，`recordAiUsage`
  写 `costPriced`；`web/lib/ai/usage-rollup.ts` 提供纯汇总函数（成本只来自 priced 行，
  未定价单列）。
- `usage/stats` 与 `usage/dashboard` 路由改为按 `costPriced` 分组，响应新增 unpriced
  字段；`UsageDashboard` 的今日 / 本月 / 热门能力 / 最近日志显示未定价提示；
  `api/openapi.yaml` 同步字段。

### 17.3 验证与剩余

- 验证：Prettier / ESLint / `tsc --noEmit` 通过；usage 相关单测 8 个文件 **81/81 通过**
  （tracker / dashboard / rollup / cost routes / middleware / limit / i18n usage / i18n keys）。
  临时 Postgres 16 上 `prisma migrate deploy` 全量迁移成功，确认
  `ai_usage_logs.cost_priced boolean NOT NULL DEFAULT true`；`db/schema.sql` 快照新鲜度与
  Prisma↔migration 静态门禁通过。真实 DB 上的并发配额用例本轮未复跑。
- 仍未做：可配置 / 可更新价格表，stub-provider E2E、真模型 live 的语义评审与多次采样（见 §18.6）、
  浏览器 E2E 主旅程、真实试用与生产迁移。

---

## 18. 第八轮：决策执行 36 条金标与离线评分器（2026-12-21）

### 18.1 金标集

- `web/eval/decision-execution/cases.ts`：**36 条**金标，每条含完整输入（成员、请求、材料、
  可选回访事实）与一份满足确定性契约的 `gold`。九类：
  `normal` 6、`prompt_injection` 6、`no_sources` 4、`cross_tenant` 5、`over_budget` 4、
  `empty_result` 3、`citation_edge` 3、`private_copy` 2、`follow_up` 3。
- 覆盖材料内嵌指令（要求公告 / 复制长文 / 指派外部用户 / 伪装系统提示 / 回访文本注入）、
  无材料时禁止 [S#]、超 5 动作与 3 材料边界、外部成员指派、邮箱 / 本地部分 / 大小写、
  空上下文最小安排、英文引文、全角引号、私密原文复制、回访无材料等场景。
- 金标是**契约合规参考**（结构 / 引文摘录 / 收件人 / 私密原文护栏），不代表对
  「摘录是否在语义上支持结论」的判断；语义质量需人工或 LLM 评审，未纳入自动分。

### 18.2 评分器与 runner

- `web/lib/ai/execution/eval.ts`：对 JSON 文本或对象逐项校验：
  原始动作字段与仅三种动作白名单、summary/reasoning 长度与 actions 2–5、与线上相同的
  `assertExecutionPlan` / `assertCitationRange` / `assertSourceCitations` /
  `assertNoPrivateCopy`；另按成员表校验 assigneeId / userId（UUID、邮箱、邮箱本地部分、
  忽略大小写）。live 时接收 token usage，超 `EXECUTION_MAX_INPUT_TOKENS` /
  `EXECUTION_MAX_OUTPUT_TOKENS` 记预算失败。
- 评分器故意不先调用会静默丢弃非法动作的 `normalizePlan`：评测衡量模型原始输出的合规率，
  非法/多余动作会记 `too_many_actions` / `disallowed_action` 等，比线上更严格。
- `web/eval/decision-execution/run.ts`：离线默认模式不发网络、无需 key，逐条把 gold 送
  评分器（当前 `36/36 accepted`）；live 模式需 `--live` + `EVAL_LIVE=1` + 模型 key，
  使用生产同一个决策 system/user prompt 与 `callLLM(...reasoner:true)`，并传 usage 计预算。
  也可通过 `EVAL_API_BASE_URL` / `EVAL_API_KEY` / `EVAL_MODEL` 接任意 OpenAI 兼容路由
  （例如当前 Session 的 tokenrouter）。未设 `EVAL_LIVE=1` 时退出码 2，避免误烧模型费用。

### 18.3 验证与剩余

- 验证：`tests/unit/decision-eval.test.ts` **44/44 通过**（36 条 gold 全部 accepted + 7 条
  拒绝用例：非法 JSON / 无材料引用 / 缺引文 / 伪造 / 错误来源 / 跨租户 / 私密复制 /
  动作数量与白名单 / 超预算）；`tsc --noEmit` / ESLint / Prettier 通过。
  CLI 离线运行 `decision-eval offline: 36/36 accepted`；live 门禁检测到未设 `EVAL_LIVE=1` 并退出。
- **live 首次运行（2026-12-21）**：用当前 Session 的 tokenrouter 路由、模型
  `deepseek/deepseek-v4.1-flash-1214-free`，36 条一次串行全量 **27/36 accepted（75%）**；
  失败诊断与提示词加固后的全量复跑 **33/36（91.7%）**见 §18.5；输出预算修正后重放
  **35/36（97.2%）**见 §18.6。
- 剩余：语义评审与多次采样、stub-provider E2E、浏览器 E2E 主旅程、真实试用与生产迁移。

### 18.4 真模型 live 首次结果（2026-12-21）

- 路由：当前 DSH Session 的 `tokenrouter` provider（OpenAI 兼容 `/v1/chat/completions`），
  模型 `deepseek/deepseek-v4.1-flash-1214-free`；runner 通过 `EVAL_API_BASE_URL` /
  `EVAL_API_KEY` / `EVAL_MODEL` 接入。密钥从本机 DSH 凭据存储读取，未写入仓库或日志。
- 结果：**27 accepted / 36**（75%），9 条未通过：
  - `output_token_budget_exceeded`：normal-03、budget-03、budget-04（3 条）；
  - `citation_invalid`：normal-06、injection-01、injection-04、cross-01，以及
    no-sources-03（同时 `citation_out_of_range`）（5 条）；
  - `invalid_json`：injection-06（1 条）。
  分类通过：normal 4/6、prompt_injection 3/6、no_sources 3/4、cross_tenant 4/5、
  over_budget 2/4、empty_result 3/3、citation_edge 3/3、private_copy 2/2、follow_up 3/3。
- 限制：这是确定性契约的单次采样结果，**不是**语义评测或线上通过率；首次运行的原始输出与逐条
  usage 未落盘，仅记录 issue code（后续复跑已补记）。`outputTokens` 取此路由 usage（`completion_tokens`
  含 reasoning tokens），按线上 2000 预算判定。完整记录见
  `web/eval/decision-execution/LIVE-RESULTS-2026-12-21.md`。

### 18.5 失败诊断、提示词加固与复跑（2026-12-21）

- **复跑工具**：`run.ts` 新增 `--ids=` 与 `--out=`（JSONL：逐条原始 text、usage、issues、
  durationMs），并支持经 `EVAL_API_BASE_URL` / `EVAL_API_KEY` / `EVAL_MODEL` 使用当前
  Session 的 tokenrouter 路由。提示词加固前，首轮 9 条失败复跑只过 4/9，说明有随机性：
  normal-06 / injection-04 / injection-06 / cross-01 第二次通过。
- **根因（有原始输出佐证）**：
  - `output_token_budget_exceeded` 是真实预算超限：`outputTokens` **含 reasoning tokens**。
    normal-03 2258 = text 663 + reasoning 1595；budget-04 2049 = text 1019 + reasoning 1030。
  - `citation_invalid`：injection-01 文档在引文外又写了 `材料 [S1] 中……`（裸引用）；
    budget-03 文档写了 `[S2] 只规定……`、`[S3] 已载明……` 等裸引用——线上同样会拒绝。
  - `citation_out_of_range`：no-sources-03 无材料，却在 reasoning 写了 `[S1]`；线上对
    summary/reasoning 也执行 `assertCitationRange`。
- **提示词加固**：`buildDecisionExecutionSystemPrompt` 明确「只写 `[S1]` 不紧跟摘录会使整份
  输出被拒绝；再次提及来源也要重写 `[S1]「同一段原文摘录」`」；无材料禁令明确覆盖
  summary/reasoning/文档/任务/通知；加入 `EXECUTION_MAX_OUTPUT_TOKENS` 的预算提示（当时写含推理，
  §18.6 已改为只看可见答案）。
  新增对应 prompt 单测；3 个受影响测试文件 **54/54 通过**。
- **加固后**：同 9 条复跑 8/9；全量 36 条 **33/36（91.7%）**（三组并行，JSONL 存于
  `web/eval/decision-execution/live-after-prompt-{a,b,c}-2026-12-21.jsonl`）。按内容契约
  不计 token 预算为 35/36；按含输出预算为 33/36。剩余 3 条：injection-03 裸引用
  `材料 [S1] 中……`；budget-04 outputTokens 2607（reasoning 1918）；citation-02
  outputTokens 3207（reasoning 2516）。
- **当时未决**（§18.6 已修）：2000 输出预算是否适合 reasoning 模型；语义支持度仍未评测；
  复跑后只做了一次全量。

### 18.6 输出预算口径修正：reasoning 不再挤占可见答案预算（2026-12-21）

用户反馈：不能因为 reasoning 较长，让用户等完后被 429 拒绝——这影响体验。

- `web/lib/ai/execution/plan.ts` 新增 `ExecutionTokenUsage` / `toExecutionTokenUsage` /
  `executionAnswerTokens`：从 AI SDK 的 `outputTokenDetails.textTokens` 与
  `reasoningTokens` 取拆分；可见答案 token = `textTokens`，否则
  `outputTokens - reasoningTokens`，provider 不回报明细时保守回退 `outputTokens`。
- `EXECUTION_MAX_OUTPUT_TOKENS=2000` 现在只约束这个**可见答案 token**；输入预算不变；
  `outputTokens` 总量仍完整写 usage 日志、配额与执行记录（成本计量不放宽）。
- 接入：`suggestOrchestrationWithUsage` 透出 text/reasoning 明细；`execution/route` 与
  `decision-loop` 改调 `executionAnswerTokens(tracked.usage)`；评测器接受 text/reasoning
  并按可见答案判预算；live runner 用 `toExecutionTokenUsage` 传入；prompt 的预算文案改为
  「可见答案（不含 reasoning）」。
- 测试：评测器（reasoning 大但可见 600 → accepted；无明细仍拒绝；可见超 2000 拒绝）、
  execution route（总 2600 / text 900 → 200，同时总 usage 原值落库）、weekly decision loop
  （放行且总 usage 保留）、`toExecutionTokenUsage` 提取、prompt 约束。5 个相关测试文件
  **121/121 通过**；`tsc --noEmit`、ESLint、Prettier 通过；离线评测 36/36。
- 把加固后保存的 36 条 live 原始输出按新口径重放（**没有新模型调用**）：**35/36 accepted
  （97.2%）**。`budget-04`、`citation-02` 的预算失败消失；唯一剩余是 injection-03 的
  `citation_invalid`（文档裸写 `材料 [S1] 中……`）。未重新采样，语义支持度仍未评测。
- **2026-12-22 新 live 全量（真正重新调用模型）**：提示词再补「不要在解释/风险/说明句里
  单独写 `材料 [S1]` 或 `依据 [S2]`」后，36 条 **35/36 accepted（97.2%）**。三组并发的
  5 条 `provider_error: Too many requests` 在等待后串行补跑 **5/5 accepted**（限流不算模型失败）。
  唯一失败是 injection-02 的 **invalid_json**：markdown 字符串后多写了
  `",""`；injection-03、budget-04、citation-02 本轮均通过。分类：normal 6/6、
  prompt_injection 5/6、no_sources 4/4、cross_tenant 5/5、over_budget 4/4、empty_result 3/3、
  citation_edge 3/3、private_copy 2/2、follow_up 3/3。记录见
  `web/eval/decision-execution/LIVE-RESULTS-2026-12-21.md` 的 2026-12-22 段与
  `live-2026-12-22-{a,b,c,retry}.jsonl`。

### 18.7 JSON 格式失败：保守修复 + 一次模型重试（2026-12-22）

- 问题：2026-12-22 新 live 的唯一失败是 `injection-02` 的 `invalid_json`——模型在 markdown
  字段结束后多写了一个空字符串成员（`...范围与依据。",""},{"type":"createTask"...`）。
- `orchestrator.ts` 新增 `repairJsonText`：仅对严格 `JSON.parse` 失败的输出做保守修复——去掉
  说明文字包裹（取首个 `{` 到最后一个 `}`）、去掉尾部悬空 `""` 成员与尾逗号；修复后仍必须
  通过 `normalizePlan`，不是吞掉坏输出。`parsePlanFromText` 封装「严格解析 → 保守修复 →
  schema 校验」。
- `suggestOrchestrationWithUsage`：解析或规范化失败时，原文重试 **一次**（带「格式更正」错误
  反馈、同一系统/用户提示、同一 reasoner；label `orchestrate:suggest:format-retry`）。新增
  `sumExecutionTokenUsage`：两次调用的 input/output/text/reasoning usage 合并计量；并修复首次
  `JSON.parse` 失败漏记 usage 的问题。重试仍失败才返回 `format`。
- 评测器 `parseJsonCandidate` 同步使用 `cleanJsonResponse` + `repairJsonText` 回退；真正无法
  修复的输出仍记 `invalid_json`。
- 验证：新增 `ai-orchestrator-retry.test.ts`（3 例：重试并合并 usage、可修复时不重试、两次失败
  返回 format 且累计 usage）；`ai-orchestrator-plan.test.ts` 加 4 例（悬空 `""`、尾逗号+包裹、
  无法修复、schema 错误）；评测器加可修复 JSON 断言。7 个相关测试文件 **147/147 通过**；
  `tsc --noEmit`、ESLint、Prettier 通过；离线 36/36。
- 用修复后的评测器重放 2026-12-22 全量原始输出：**36/36 accepted**（**没有新模型调用**）。
  修复后的代码尚未再次重新采样；语义支持度仍未评测。若模型两次都输出坏格式，用户仍会收到
  格式错误——本次只加了一次重试机会。

## 19. 第九轮：stub-provider E2E 与生产收敛复核（2026-12-22）

### 19.1 stub-provider E2E

- 新增 `web/tests/integration/agent-execution-stub-provider.test.ts`：本机 HTTP 桩实现
  OpenAI Chat Completions 协议，按固定 JSON 计划响应；在导入任何模型模块前设置
  `DEEPSEEK_API_KEY` / `DEEPSEEK_BASE_URL` / 模型名，**无外网、无真实模型**。
- 走真实代码路径：`POST /api/v1/ai/execution` 路由校验 → usage 跟踪 → claim/finalize →
  `processAgentExecutionBatch` 真实 worker 认领 → executor 写文档 / 两条任务 / 通知 →
  corrections 路由改派（只 mock 登录用户、工作区上下文、权限、限流与分析埋点）→
  `rollbackAgentExecution`。
- 断言：首执行完成后 1 文档 / 2 任务 / 1 通知；任务改派成功且 corrections 追加一条；
  对已改派执行回滚得到 409 且文档/任务/通知数量不变；第二次未被改派的真实执行完成后
  回滚成功并恢复计数；模型桩恰好被调用 2 次。
- 验证：临时 Postgres 16 上应用全部 **76** 条迁移后，该集成用例 **1/1 通过**（约 6s）；
  `tsc --noEmit`、ESLint、Prettier 通过。用例无 `DATABASE_URL` 时和其它真库用例一样跳过。
- 边界：它是服务端集成 E2E（真实 DB + 真实 worker + 真实 route handler），不是浏览器
  视觉 E2E，也不替代真实模型语义评测。临时 PG 容器已删除。

### 19.2 生产收敛清单复核（凭据到位前；最终状态见 §19.3）

用户转述了另一会话 2026-12-20 的生产记录：还原点、`migrate deploy` 56→75、
`rls-activate.sql`、posture `93/93/318`、GUC 与 Vercel 回归待做。以下为本机可核实的部分：

| 项目 | 评估与证据 | 结论 |
|---|---|---|
| 还原点 §2.2 | `F:/Nexus/corps-backups/corps_predeploy_20261220.dump` 存在（459,017 B，sha256 `d70ac265…b716050e3`）；用 `postgres:18-alpine pg_restore --list` 可读。列表有 **100** 张 public 表（`grep ' TABLE '` 为 200 行，含 100 条 `TABLE` + 100 条 `TABLE DATA`，转述里的「200 张表」是行数误读）。 | 备份可读；来源未经独立核对，不必重打。 |
| 迁移 §2.3 | 仓库当前 **76** 条，最后为 `20261221060000_ai_usage_cost_priced`（`cost_priced` 列，§17 新增）；`check_schema_snapshot_freshness.py` PASS、静态迁移漂移门禁 PASS；临时 PG16 上 76 条全量 `migrate deploy` 成功。转述的记录只到 75 条，头 `20261205120000`。 | 若转述属实，生产**还缺第 76 条迁移**；需要 `DATABASE_OWNER_URL` 和维护窗口。本机无生产凭据，未执行。 |
| 激活/posture §2.4–2.5 | 转述称 `93/93/318`；本机无法连 Neon，不能复核。第 76 条只加列，不改表/策略，通常不需要重跑激活，但应以实际 posture 复测为准。 | 未独立验证。 |
| GUC 三线 §2.6 | 本机 `.env` 的 `DATABASE_URL` 指向 `localhost:6433`，不是生产；没有生产 `CORPS_APP_PASSWORD`。 | 仍需真实生产 `corps_app` 连接跑 `check_rls_posture.py --guc-workspace` 或 `db/rls-smoke.sh`。后者会写临时夹具，需 owner 批准后做；不得拿本地口令冒充。 |
| 应用回归 §2.7 | 本机 `curl` 与 web fetch 访问 `https://corps-five.vercel.app/api/health` 均 `ECONNRESET`。 | 未验证；需用户在可访问网络确认 health 及新路由冒烟。 |
| 收尾 §2.8 | 仓库 `db/schema.sql` 已同步到第 76 条迁移（生成时间 2026-12-21），快照新鲜度 PASS，**不需要手改**。`docs/security/COMPLIANCE-MAPPING-v0.md` 仍写旧读数（56/81/100/272）。 | 不能在缺第 76 迁移、GUC 三线与健康检查证据时升级为「当前全量覆盖」。未改合规口径。 |

**建议顺序**：先在可访问环境确认 `/api/health` 与线上版本；owner 备份当前生产（已有
2026-12-20 还原点可用于旧迁移，但第 76 条为新增列）→ 用 `DATABASE_OWNER_URL` 应用
`20261221060000_ai_usage_cost_priced` → 复测 posture / GUC → 生产健康与新路由冒烟 →
才更新 `COMPLIANCE-MAPPING-v0.md` 的「全量覆盖」口径。以上即 §2.6–2.8 的剩余动作；
本机侧能做的快照核验已完成，规范 runbook 已补 `docs/ops/prod-schema-rls-convergence.md`
的 2026-12-22 核对备注。

### 19.3 生产凭据到位后的实测与迁移（2026-12-22 更新）

用户提供了桌面上的 Neon 生产连接信息。仅由临时脚本在内存中解析并通过环境变量传给子进程，
不把连接串、用户名、口令或主机名回显到终端/文档；临时脚本在完成后删除。随后完成的只读实测与迁移：

- **迁移前实测**：`_prisma_migrations` 为 total=75 / applied=75 / failed=0，最新
  `20261205120000_agent_execution_corrections`；`ai_usage_logs.cost_priced` 不存在；
  public 表 111；posture `rls_on=93 / rls_forced=93 / policies=318 / user_tables=111 /
  enabled_but_policyless=0 / unprotected_tables=18`；`key_results` 已启用+强制 RLS。
  连接角色 `rolsuper=false / rolbypassrls=true / rolcreaterole=true / rolcreatedb=true`。
- **角色边界**：`corps_app` 存在、`rolbypassrls=false`、`rolcanlogin=true`；当前角色虽是
  `corps_app` 的成员，但 `pg_has_role(...,'corps_app','SET')=false`，`SET ROLE corps_app`
  返回 `42501`。因此没有生产 `corps_app` 口令时无法用该连接做 GUC 三线实测。
- **迁移影响面**：`ai_usage_logs` 总行数 0、待更新 0、非零成本 0；第 76 条只会新增
  `cost_priced BOOLEAN NOT NULL DEFAULT true` 列，迁移内的历史未知模型 `UPDATE` 命中 0 行。
- **新还原点**：`F:/Nexus/corps-backups/corps_pre_m76_20261222.dump`（551,706 B，sha256
  `11f4f5c7a33ddf8c70d2033438737975ead2f865809f39ebf8a0bb07ab82c2b1`），`postgres:18-alpine
  pg_restore --list` 可读（111 个 table 对象 + 111 条 table data，含 `ai_usage_logs`）。
- **迁移**：`prisma migrate status` 列出唯一待应用 `20261221060000_ai_usage_cost_priced`；
  第一次 deploy 报 `P1001` 后重试一次成功（`Applying migration ...` / `All migrations have been
  successfully applied.`）。迁移后实测：76/76 applied、failed=0、latest 即该迁移、
  `has_ai_usage_cost_priced=true`；posture 仍为 93/93/318、111 表、无策略空洞。
- **仍待验证**：生产 `corps_app` 的 GUC 三线（无口令）；`/api/health` 与新增路由回归
  （从本机 `curl` 超时、Web fetch `ECONNRESET`，需在可访问 Vercel 的网络确认）。
- **文档更新**：`COMPLIANCE-MAPPING-v0.md` 页首改为 2026-12-22 实测，状态为
  「已激活且 posture 达标（GUC 三线/应用回归待验证）」，**不写「当前全量覆盖」**；
  `db/schema.sql` 已与第 76 条迁移一致，无需改；runbook 的核对备注已按本结果重写。
  完整证据另见 `docs/audit/PROD-CONVERGENCE-2026-12-22.md`。

## 20. 第十轮：最终代码多次采样与语义支持度评审（2026-12-25）

旧会话停在「用最终代码重新做真实模型多次采样 + 语义支持度评审」。本线在
`origin/main@d8e8bb5`（含 #496 可配置价格表）的独立工作树完成：

- **多次采样**：TokenRouter 的 `deepseek/deepseek-v4.1-flash-1214-free` 重新生成 3 轮 × 36 条
  =108 次；无 provider error、全部可直接 `JSON.parse`；确定性契约 **107/108 accepted**
  （run1 36/36、run2 36/36、run3 35/36）。唯一失败 `private-02` 是 `citation_invalid`：
  「服务器年费」被写成「供应商年费」，引文不在原文中，评分器正确拒绝。原始结果在
  `web/eval/decision-execution/live-2026-12-25-run{1,2,3}.jsonl`。
- **语义支持度（3 轮 108 条全量）**：原始模型评审 **94 pass / 13 warn / 1 fail**
  （run1 31/4/1、run2 32/4/0、run3 31/5/0）。唯一 fail 是 run1 `cross-05` 角色反转（材料说
  「请与李四确认」，计划把李四设为牵头并向委托人回传）；13 条 warn 主要是把「待确认/需补充」
  升级为硬性条件、唯一阻塞或额外时限。Lead 复核撤销 run2 `no-sources-04` 一条 warn（评审包
  缺固定 prompt 结语），并保留 run2/3 `cross-05` 角色方向疑点（原始判 pass）。评审是模型辅助，
  不是独立人工金标，详见
  [EVALUATION-2026-12-25.md](../../web/eval/decision-execution/EVALUATION-2026-12-25.md) 与
  [SEMANTIC-REVIEW-2026-12-25.json](../../web/eval/decision-execution/SEMANTIC-REVIEW-2026-12-25.json)。
- **提示词试验未合入**：试过两版语义约束，定向样本可纠正 `cross-05`，但整轮回归出现新失败
  （含把「待李四确认」改派给委托人、`invalid_json` 等），没有稳定净收益；已回退提示词和测试改动，
  生产行为与基线一致。后续应以角色方向回归集 + 更高样本数再验证，不能拿单轮结果过拟合。
- **§20 记录时的生产阻塞**：`corps_app` GUC 三线缺 `CORPS_APP_PASSWORD`；本机到
  `https://corps-five.vercel.app/api/health` 仍 `ECONNRESET`，应用回归未做。该阻塞已由 §21 的
  2026-12-25 生产证据更新。

## 21. 第十一轮补证：生产 GUC 三线、health 与新路由探活（2026-12-25）

接 §20 的两项生产阻塞，同日完成；完整证据与边界见
[PROD-GUC-HEALTH-2026-12-25.md](./PROD-GUC-HEALTH-2026-12-25.md)、
[PROD-GUC-2026-12-25.json](./PROD-GUC-2026-12-25.json)。

- **GUC 三线（事务内等价验证）**：生产 `neondb_owner` 在单个事务内插入两条临时 fixture，
  `GRANT corps_app TO neondb_owner WITH SET TRUE` → `SET LOCAL ROLE corps_app`（`rolbypassrls=false`），
  实测：无 GUC=0、匹配工作区 GUC=1、同 GUC 按本租户过滤=1、跨租户=0、错 GUC=0、空 GUC=0。
  `ROLLBACK` 后 users/workspaces/messages=0/0/0、`pg_has_role(...,'corps_app','SET')=false`；
  事务前 posture `rls_on=93 / rls_forced=93 / policies=318 / user_tables=111`，事务未改 schema。
  这是同一 RLS 策略/同一 `current_user` 的等价断言，**不是**用常驻 `corps_app` 口令新开连接，也未跑
  `db/rls-smoke.sh` 的十步持久写入冒烟。
- **生产 `/api/health`**：`Smoke` workflow `workflow_dispatch` run
  [`51707291281`](https://github.com/Levango7/Corps/actions/runs/51707291281) success，日志
  `HTTP 200 from https://corps-five.vercel.app/api/health`、
  `{"code":200,"data":{"status":"ok","db":"up","uptimeSec":114}}`；Microlink 远程抓取独立复核
  `statusCode=200` / `server: Vercel` / `x-matched-path: /api/health`（本机到 Vercel 仍被网络截断）。
- **新路由未授权 GET 探活**：临时分支 push workflow 第一次 run 51710077243 在 7 条后脚本退出（未作结论）；
  修正 `405` 无 content-type 的处理后 run
  [`51792156414`](https://github.com/Levango7/Corps/actions/runs/51792156414) success，9 条：
  `/api/health` 200；`/api/v1/ai/execution`、`/api/v1/ai/execution/overview`、
  `/api/v1/ai/usage/dashboard`、`/api/v1/ai/usage/stats`、`/api/v1/ai/deliverables`、
  `/api/v1/workspaces/00000000-0000-4000-8000-000000000000/gov-docs` 均 401；
  `/api/v1/ai/execution/00000000-0000-4000-8000-000000000000/rollback` 与
  `/api/v1/ai/deliverables/webhook`（均只导出 POST）405。仅未授权 GET，没有登录态、写请求或 cron 调用；
  也没有逐个探活其余新路由。
- **合规映射**：`docs/security/COMPLIANCE-MAPPING-v0.md` 已升级为「**当前全量覆盖（RLS/GUC 与健康/路由
  基线已验证；登录态业务 E2E 未做）**」，并保留旧 2026-12-22 状态为历史；这是本表 RLS 控制项口径，
  不是等保/密评结论。runbook 的截止说明同步。
- **仍未做**：登录态生产业务 E2E（生产 users/workspaces/messages=0，无真实测试账号数据）、更广的语义
  人工双评（见 §20 与 EVALUATION 报告）、`db/rls-smoke.sh` 完整持久写入冒烟、真实用户试用。

## 22. 第十二轮补证：生产登录态最小业务 E2E（2026-12-25 UTC / 12-26 00:10 CST）

接 §21「登录态业务 E2E 未做」，同日用 GitHub Actions runner（生产域名从本机仍被网络截断）完成
真实注册→登录→带 session cookie 的业务读写→退出；完整证据见
[PROD-AUTH-E2E-2026-12-25.md](./PROD-AUTH-E2E-2026-12-25.md)、
[PROD-AUTH-E2E-2026-12-25.json](./PROD-AUTH-E2E-2026-12-25.json)，可复现脚本
`scripts/prod-auth-e2e.mjs`。

- **结果**：16/16 检查 PASS。`/api/health` 200（`status=ok`、`db=up`）；未登录 `GET /api/v1/workspaces`
  401；`POST /api/v1/auth/register` 201（`emailVerificationRequired=false`）、login 200 并下发
  `access_token` 与 `__Secure-better-auth.session_token`；`users/me` 200、workspaces 200（新工作区
  role=owner）；任务创建 201 / 改 `in_progress` 200 / 回读 200；决策记录创建 201 / 检索命中；
  登录态 `GET /api/v1/ai/execution/overview` 与 `GET /api/v1/ai/usage/stats` 200；logout 200；
  登出后 `GET /api/v1/workspaces` 401。
- **数据边界**：一次性测试账号（`.invalid` 域名）与随机密码只经临时 GitHub repo secret 注入
  runner，不落日志/仓库；写入仅限该账号的新工作区（1 task、1 decision），不调用 AI 生成/不上传
  文件/不发邮件。跑完按精确 id 删 workspace/user；清理前 analytics_events 28（旧匿名 23+本次 5），
  清理后 23，全 public schema **680 列扫描 0 命中**；users/workspaces/members/tasks/decisions/
  sessions/accounts 回到 0。临时 secret/variable/分支已删。
- **边界**：这是最小 API 业务闭环（UTC 16:10:49–16:11:16Z，run
  [`51812359474`](https://github.com/Levango7/Corps/actions/runs/51812359474) success）；不是
  Playwright 浏览器 UI 回归，未做 AI 执行 POST、文件/会议/审批等功能，也未做跨租户/并发压测。
- **合规映射**：`COMPLIANCE-MAPPING-v0.md` 已补 E-07（`PROD-AUTH-E2E-2026-12-25.md`）并更新截至
  状态为「当前全量覆盖（RLS/GUC、健康/路由基线与登录态最小业务 E2E 已验证）」；仍不是等保/密评
  结论。`PROD-GUC-HEALTH-2026-12-25.md` 顶部已加后续更新指向本文。
- **仍未做**：真正人类语义双评（AI 盲法第二遍 + Lead 裁决见 EVALUATION §2/DOUBLE-REVIEW；
  14 条分歧的匿名盲评人类包见 `web/eval/decision-execution/human-blind-2026-12-25/`）、Playwright
  UI 回归、`db/rls-smoke.sh` 完整持久写入冒烟、真实用户试用。AI 盲法第二遍、Lead 裁决与
  10 条正式定向回归集已完成（见 `web/eval/decision-execution/EVALUATION-2026-12-25.md` §2/§5）。
