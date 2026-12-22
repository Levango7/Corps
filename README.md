# corps — 把一次委托，变成可执行的决策

![CI](https://github.com/Levango7/Corps/actions/workflows/ci.yml/badge.svg)

面向 **5–30 人项目团队**的 AI 原生办公系统：把一次委托变成**有依据、有责任人、可纠偏、可回滚的决策执行**。

> 2026-11-30 起，唯一主线是「AI 原生决策执行系统」（ADR-018）：输入目标与最多 3 份真实材料 → AI 生成带来源编号的决策文档、指派给真实成员的任务和站内通知 → 人查看执行台账、纠偏或回滚 → 每周回访上周任务的真实状态。统一口径见 [产品定位 v3](docs/design/POSITIONING-2026-12.md)。

> 15 分钟上手 · 中英双语 · 免费版最多 10 人（非"全功能"，受限项见下方定价行）

---

## 为什么是 corps

小团队的日常：会上结论都说清了，会后还得有人手动把结论搬进任务工具，搬着搬着"为什么这么定"就再也找不到了。约 1/4 的任务因为这个流程断裂而超期。

corps 把这个断点补上：

| 能力 | 说明 |
|---|---|
| **决策记录** | 每条任务可携带"为什么这么定"——markdown + Mermaid 图表（流程图/时序图/思维导图），版本留痕，双向回链 |
| **子任务 + 阻塞** | 大任务拆子任务，父任务看板卡自动显示 done/total 进度条；被依赖卡住的任务标红写原因 |
| **文档中心** | 团队公约 / 新人手册沉淀（与决策正交），支持**公开只读分享链接**——发给客户、外包不用拉进工作区 |
| **任务内轻沟通 IM** | 附件上传、实时推送、已读回执；附件点击直接预览（图片放大 / PDF 内嵌） |
| **一键导出 PDF** | 任务决策记录与文档导出为排版良好的 PDF（打印 CSS 方案，深色主题自动浅色输出） |
| **Markdown 工具栏 + 模板库** | 粗体/表格/代码块一键插入；三个决策模板（方案对比 / 事故复盘 / 立项决议） |
| **中英双语** | 全站 UI 完整双语，`/en` 前缀路由 + 一键切换 |
| **AI 决策执行** | 一次委托自动产出**决策文档 + 指派任务 + 站内通知**；只执行受限白名单动作，执行前做来源/权限/计划校验与幂等占位；人查看台账、改派/改期/关闭、整笔回滚。旧有的 17 类建议型 AI 能力保留为辅助入口 |

**Free 可用 17 项（22 项功能中：14 项全量 + 3 项受限——≤10 人 / 最近 10 条决策 / 10MB 附件）** · Pro ¥29.9/人/月（年付 ¥299）。逐项 Free/Pro 归属以站内定价页 `web/lib/pricing.ts` 的矩阵为准，本文件不再重复罗列，避免两处口径漂移。

## AI 决策执行：一条主线，辅助能力在外围

2026-11-30 用户拍板「路径 A」（见 [ADR-018](docs/decisions/ADR-018-AI原生决策执行系统.md)）后，AI 从建议层提升为**执行层**，但只开放一条楔子，不扩张成通用 Agent：

> **一次委托 → 带来源编号的决策文档 → 分配给真实成员的任务 → 站内通知 → 周回访 → 人工纠偏 / 整笔回滚**

- **委托**：在 `/w/{wid}/assistant` 用一句话说明目标，可选最多 3 份文档或会议纪要。服务端逐条鉴权、只接受引用、不接受客户端提交的正文。
- **执行**：模型只生成受限计划；worker 只执行白名单动作 `createDocument` / `createTask` / `notify`。`planning` 占位与 `(workspaceId, delegationId)` 唯一键防并发重复；输入/输出/动作数都有上限。
- **信任边界**：材料与用户输入作为不可信数据进入 user 段；AI 写动作必须挂在已有决策（建议通道）或服务端持有的 `agent_execution` 租约（执行通道）上。`[S#]` 必须紧跟 `[S#]「原文摘录」`，服务端对摘录做归一化后校验它是对应编号材料实际送入模型片段的连续子串（至少 8 个字符）；**仍不宣称**摘录在语义上支持结论。
- **人的位置**：人是委托者、纠偏者和最终责任人。**没有单独的「批准执行」步骤**——委托即授权；人在执行台账查看产物与 KPI，改派 / 改期 / 关闭 / 写备注，仅未修改的产物可整笔回滚。纠偏与回滚全程留痕。
- **周循环**：每个工作区可配置一条周运营决策计划；cron 到期生成下一次执行，并把上一周任务事实注入回访。

### 辅助 AI 能力（保留，但不是增长方向）

17 类面向用户的建议型 AI 能力（续写、摘要、翻译、问答、任务拆解、日报、项目洞察、会议流程、日程排程等）仍嵌在文档、知识、协作、日程各入口，实现面为 38 个 AI 生成端点（一个能力可由多个端点支撑）。它们属于**辅助入口**；冻结期内只修安全、正确性和必要回归，不再作为新功能扩张方向。

| 域 | 能力 |
|---|---|
| **文档** | 续写（completion）· 格式化（format）· 摘要（summarize）· 翻译（translate） |
| **知识** | 智能问答（knowledge-qa）· Wiki 搜索（wiki-search） |
| **任务与工作流** | 任务拆解（task-breakdown）· 工作流构建（workflow-build）· 项目洞察（project-insight）· 日报生成（daily-report） |
| **协作沟通** | IM 回复建议（im-reply）· 公告起草（announcement-draft）· 审批建议（approval-advice）· 会议流程（meeting-flow）· 追问建议（follow-up-suggestions） |
| **日程** | 日程排程（calendar-schedule） |
| **编排** | 跨能力编排（orchestrate）——多能力串联，一次完成复合意图 |

**8 方向深化**：

- **A 上下文聚合**：scope 13 → 20 种，AI 看到的上下文更完整
- **B 执行引擎扩展**：action 3 → 8 种，AI 建议可直接落位为任务/文档/日程等结构化对象
- **C 多轮对话与追问**：上下文内连续对话，追问建议引导深入
- **D 反馈循环**：每条 AI 结果可点赞 / 点踩 / 修正反馈，闭环优化
- **E 流式进度阶段反馈**：长任务分阶段实时回传进度
- **F 跨能力联动**：一次请求可串联多个能力
- **G 使用统计与限额**：Token / 调用次数 / 成本三维计量，按工作区限额
- **H Prompt 工程**：few-shot + 思维链（CoT）+ 输出格式校验，结果更稳更可控

## 工程上的硬承诺

- **租户隔离（双层防御）**：`schema.prisma` 共 110 张表（110 个模型，全部显式 `@@map`，表名不靠猜）。其中 **84 张含 `workspaceId` 的租户表全部启用 `ENABLE + FORCE ROW LEVEL SECURITY` 并配有策略，另有 9 张虽无 `workspaceId` 但也已入引擎层**（`workspaces` 按成员资格、`conversation_members` / `chat_presences` / `message_reads` / `calendar_connections` / `task_calendar_events` / `task_labels` / `push_subscriptions` / `push_tokens` 按用户或成员关系），合计 **93 张受保护、318 条策略**——这 9 张的存在同时说明"按 `app.user_id` 做引擎层判定"的机制已在激活脚本与 CI 加固模式里实际运转，不是纸面能力。**激活通道 2026-12-02 已打通到任意形态**：`db/rls-activate.sql` 改造为纯 SQL（无 psql 元命令/变量），既可 `psql -f`，也可 `prisma db execute --file`（serverless 形态此前正因含 psql 专有语法而无路可走）；口令独立成 `db/rls-set-app-password.sql`，回滚为 `db/rls-deactivate.sql`，操作手册见 `docs/runbook-rls-activation.md`。**2026-12-06 生产只读实测：RLS 已激活（81/81/272，100 表），应用连接 `corps_app`（NOBYPASSRLS）；但生产 schema 停在 2026-11-13/56 迁移，缺当前 11 张新表，尚未收敛到 110 表/93/318。迁移 + 重跑激活前只能标「已激活但覆盖不完整」**，通电状态与对外口径以 `docs/security/COMPLIANCE-MAPPING-v0.md` 页首声明为准（证据 `docs/audit/RLS-PRODUCTION-POSTURE-2026-12-06.md`）。由 CI 的 `rls-coverage`（租户表 ENABLE + FORCE + 策略三态齐备 + **激活通道形态门禁**：激活脚本若退回 psql 专有语法即红）、`schema-drift`（schema ↔ 已部署库逐项比对）与 `check_rls_exemptions.py`（**豁免登记表，只允许收缩**）三道门禁守护。

  余下 **17 张未入引擎层**，按成因分四类，处置代价并不相同（详见 `docs/decisions/ADR-010-RLS豁免登记表.md`）：**P · 有租户父级 9 张**（`ai_messages`、`assistant_messages`、`database_fields`/`database_records`/`database_views`、`decision_action_items`、`file_versions`、`meeting_participants`、`yjs_persistence`）——同事务内会被父表策略拒绝而整体回滚，属**纵深防御少一层**而非当前越权面，但独立事务写或只改子表的路径拦不住——已按 ADR-010 登记为**已接受残余风险**（维持同事务回滚兜底）；**G1 · Better Auth 身份域 4 张**（`users`/`sessions`/`accounts`/`verifications`，无租户键、由认证层自管，永久豁免）；**G2 · 支付幂等 2 张**（`processed_payment_events`/`processed_stripe_events`，webhook 须跨租户判重，永久豁免）；**G3 · 用户级有主表 2 张**（`notification_preferences`/`ai_voice_preferences`，都有 `userId → users`，机制现成，是**最便宜的可收编项**；原第三张 `push_tokens` 已于 2026-10-01 试点收编入引擎层，见上文 93 张之列）。原 **G4 · 无归属键 1 张**（`share_access_logs`，装分享访问审计含 IP/UA）已于 2026-10-01 以"写入时反查实体行落 `workspace_id` 列"方式收编（迁移 `20261001000001`，历史孤儿行落 NULL、对应用不可见）——至此"无任何归属键"一类清零。这 17 张**一张都没有 `workspaceId` 列**，因此都不受"应用层 workspaceId 过滤"的保护。**原 P 类的 `key_results` 已于 2026-12-02 收编**：评估复核发现 `objectives/[oid]/key-results/[krid]` 路由缺租户归属校验，而该表原不在引擎层保护范围；在 `workspace_id` 迁移上生产前，父表回滚兜底不成立 ⇒ 跨租户改/删他人关键结果可达（已实测复现）；现已补 `workspace_id` 列（迁移 `20261202000000_add_key_results_workspace_id`）+ 四条策略 + 应用层归属校验，豁免基线 18 → 17。
- **CI 关卡**（14 个 job）：lint（eslint + prettier + `tsc --noEmit`）/ 覆盖率棘轮（四档百分比 + **零行覆盖文件清单只允许收缩**：实测 707 个文件里 646 个行覆盖为 0，而它们照样往 functions/branches 计数器里送条目，把全库 functions 抬成 58.73%、只看被测到的那 61 个文件实为 46.86%——所以百分比之外另立清单口径）/ RLS 覆盖率（租户表 ENABLE+FORCE+策略三态 + **豁免登记表**）/ schema 漂移 / API 契约 / **角色权限门禁**（写 handler 是否真的调用权限矩阵，四档基线只允许收缩）/ 安全审计 / 单测+集成 / **加固模式回归**（以 `NOBYPASSRLS` 最小权限角色 + RLS 激活跑集成测试）/ 浏览器 E2E / 生产构建 / 镜像发布。**新增的两道登记表门禁自身也进 CI 跑注入式自检**（RLS 豁免登记表 4 类红因 / 5 条变异，零覆盖棘轮 3 类红因 / 6 条变异），防止判据悄悄失效后永远绿灯。状态见页首徽章——**徽章是刻意加的：此前长红三周无人发现，正因为仓库里没有任何 CI 状态出口**
- **可复现的部署**：镜像发布到 GHCR，`docker compose up -d` 一键起全栈（app + PostgreSQL + Redis + cron 调度器 + LiveKit）
- **AI 安全约束（2026-12-02 起由代码强制，不再只是口径）**：① **服务端确认态**——跨能力联动方案落库到 `ai_execution_plans`（状态机 proposed → executing → executed/rejected，30 分钟过期），执行只接受 `planId`，**服务端执行的是自己持有的动作**，客户端至多选择执行其中哪几个，不再能提交服务端没提议过的动作；② **决策锚点强制绑定**——AI 写操作（建任务/文档/会议/公告/通知、改任务状态、写知识图谱）必须携带一条属于本工作区的**已存在决策**，无引用即被拒（`createDecision` 豁免：决策本身正在产生）；③ **prompt 注入隔离**——system 段只放固定指令，一切工作区内容与用户输入放 user 段并用 `wrapUntrusted` 包裹为「不可信数据」。三条各有 CI 门禁守护（`scripts/check_ai_write_binding.py`，带注入式自检）；旧口径「所有 AI 建议均需用户确认后才落位」在此之前只是文档承诺——客户端可直接提交任意动作执行；AI 用量按工作区**计量 + 超限拦截**（Token / 调用次数 / 成本三维写入 `AiUsageLog`；达 `AiUsageLimit` 后接入计量的 AI 路由在调用前返回 429，计量与判定均走 RLS GUC 事务——加固模式下同样生效）

## 快速开始（自部署）

```bash
# 1. 准备 .env（参考 .env.example，必填项见 docs/runbook-deploy.md）
cp .env.example .env

# 2. 本地构建镜像并启动全栈（docker-compose.yml 使用本地镜像 corps-web:latest）
docker compose up -d --build

# 3. 健康检查
curl http://localhost:3000/api/health

# 宿主机 3000 被别的服务占用时（例如本机 Grafana），改用 APP_PORT 避让：
# 在 .env 里设 APP_PORT=3001，然后 curl http://localhost:3001/api/health
```

### 可选：启用 Nexusloom AI 交付运行时

默认 `docker compose up -d --build` 不会启动 Nexusloom。需要文档生成/审批交付链路时，
先从 Nexusloom 源码仓库构建基础镜像，再启用 `ai-delivery` profile：

```bash
docker build -t nexusloom:staging /path/to/nexusloom
# 在 .env 设置强随机 NEXUSLOOM_API_KEY（openssl rand -hex 32）
docker compose --profile ai-delivery up -d --build
```

该 profile 启动 Admin API 与 worker，并持久化状态库、任务队列和产物；Corps 会等待
Admin API 健康后才启动。完整启停、日志、备份与恢复命令见
[docs/runbook-deploy.md §3.3](docs/runbook-deploy.md#33-可选-nexusloom-ai-交付运行时)。

部署形态、URL 约束、密钥来源与配置自检见
[docs/nexusloom-environment-contract.md](docs/nexusloom-environment-contract.md)。

本地开发：

```bash
cd web
pnpm install
cp .env.local.example .env.local   # 修改密码
npx prisma generate && npx prisma migrate dev
pnpm dev                           # http://localhost:3000
```

### 开发环境体检（"怎么又不通了"的第一步）

本机环境有一类间歇性故障反复出现且症状相似——Docker Desktop 自行退出、重启后
个别端口转发丢失（容器 healthy 但连不上）、Windows Hyper-V 保留段吞端口。
排查不必再逐项人工做：

```bash
bash scripts/dev-doctor.sh
```

一条命令查六项（引擎 / 容器与 healthy / 宿主端口监听器 / Windows 保留段 /
应用真探活 / 备份新鲜度），每条失败都附可执行的修复命令。

## 技术栈

Next.js 16（App Router / Turbopack）· React 19 · Tailwind CSS 4 · Prisma 7.10 · PostgreSQL 18（RLS）· Better Auth · next-intl · mermaid · Stripe / 微信 / 支付宝三通道

## 仓库结构

```
web/          # Next.js 应用（app/ + components/ + lib/ + prisma/ + e2e/ + tests/）
db/           # rls-activate.sql（加固模式一键激活）+ rls-smoke.sh（引擎级冒烟）
scripts/      # CI 门禁脚本：check_rls_coverage / check_rls_exemptions / check_schema_migration_drift / check_api_contract / check_zero_coverage_ratchet
docs/         # ADR 决策记录 / runbook / 市场与定价文档
design/       # 设计系统（design-tokens.css 双主题）
api/          # openapi.yaml 契约
.github/      # CI workflow
```

## 链接
- **试用 / 演示**：<https://corps-five.vercel.app>（Vercel 上的试用实例，**非正式交付形态**，可用性可能波动；正式交付走客户侧私有化部署包，见 [部署手册](docs/runbook-deploy.md)）。演示入口由 `DEMO_LOGIN_ENABLED` 控制，默认关闭。
- **变更日志**：[CHANGELOG.md](./CHANGELOG.md)
- **部署手册**：[docs/runbook-deploy.md](./docs/runbook-deploy.md)
- **发布页**：[Releases](https://github.com/Levango7/Corps/releases)（v0.5.0–v0.7.2 已于 2026-10-01 补齐，v0.8.0 起逐个补齐；其中 v0.7.1 无容器镜像）
- **镜像**：`docker pull ghcr.io/levango7/corps:0.9.0`（由 `v0.9.0` tag 触发的 CI 发布，`:0.9.0` / `:0.9` / `:sha-<commit>` 三标签同 digest；`0.9.0` 起不再有"文档宣称有镜像、实际没发出去"的历史问题；历史 `0.7.1`、`0.8.0`、`0.8.1` 镜像实际不存在——`0.8.0` 的 Security Audit 判红导致 `Build` 与 `Publish image` 连锁 skip；`0.8.1` 虽全绿，但 Dockerfile 写死的第三方镜像源 `docker.m.daocloud.io` 已失效（GitHub runner 上 NXDOMAIN），Docker 构建失败。修复见 `web/Dockerfile` 的 `ARG NODE_IMAGE`：默认回 Docker Hub 官方 `node:22-alpine`，国内/内网换源用 `--build-arg NODE_IMAGE=...` 覆盖）
- **定价**：内置定价页（Pro ¥29.9/人/月，年付 ¥299）。两处数字分属两张表，勿混用——`web/lib/pricing.ts` 的 `PRICING_MATRIX` 是**功能对比表**：22 个功能行中 Free 全量 14 行 + 受限 3 行（决策条数 / 人数 / 附件大小）= 可用 17 行；同文件 `PRICING_PLANS.free.features` 是**套餐卡要点列表**：21 条（`pricing.features.free.f01–f21`，中英词条齐备）。逐项 Free/Pro 归属以 `PRICING_MATRIX` 为准。

---

*个人开发者长期项目 · 安全问题请通过 GitHub Security Advisories 报告*
