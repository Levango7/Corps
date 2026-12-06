# 生产 RLS 姿态与 schema 落后实测（2026-12-06）

> 性质：**只读取证**，未执行任何 DDL/DML。
> 用途：替换 `COMPLIANCE-MAPPING-v0.md` 中“生产 RLS 未激活”的旧口径，并登记生产库落后当前 schema 的运维缺口。
> 相关：`docs/runbook-rls-activation.md`、`docs/DEPLOY-VERCEL.md`、`docs/decisions/OPEN-DECISIONS.md`。

## 1. 测量方法

1. 在 Vercel 项目 `corps` 的 Neon 集成资源页取得 **Neon 生产库**连接信息（owner 连接，仅用于只读查询）。
2. 运行 `python scripts/check_rls_posture.py <owner-url>`；该脚本只读 `pg_class` / `pg_policies`，不打印连接串或密码。
3. 通过外部请求访问生产 `/api/health`，随后以 owner 连接查询 `pg_stat_activity`，确认应用实际连接角色。
4. 用 `_prisma_migrations` 与 `to_regclass` 只读核对迁移头和新表是否存在。

## 2. 生产读数

- 测量时间（posture）：`2026-12-06T05:11:25Z`
- 数据库：Neon `ap-southeast-1`（production，`neondb`）
- 读连接角色：`neondb_owner`（`rolbypassrls=true`，仅用于观测）
- **应用实际连接角色：`corps_app`**（`rolsuper=false`、`rolbypassrls=false`、`rolcanlogin=true`），由生产请求后的 `pg_stat_activity` 观测到
- 服务端：PostgreSQL 18.7

```text
user_tables=100
rls_on=81
rls_forced=81
policies=272
enabled_but_policyless=0
```

未受引擎层保护的表（19）：

```text
_prisma_migrations, accounts, ai_messages, ai_voice_preferences,
assistant_messages, database_fields, database_records, database_views,
decision_action_items, file_versions, key_results, meeting_participants,
notification_preferences, processed_payment_events, processed_stripe_events,
sessions, users, verifications, yjs_persistence
```

## 3. 生产 schema 落后

- `_prisma_migrations`：**56 条**，最后完成时间 `2026-11-13T10:32:09Z`；最后一条为 `20261028000000_add_decision_reviewed_at`。
- 当前仓库 schema：110 表、93 张受保护、318 条策略、17 张豁免；当前迁移头为 `20261205120000_agent_execution_corrections`。
- 生产库缺少当前 main 已经使用的 11 张新表（`to_regclass` 实测均为 false）：

```text
agent_executions
agent_decision_loops
ai_execution_plans
deliverables
delivery_outbox
deliverable_webhook_events
deliverable_reconciliation_audit
gov_docs
gov_doc_attachments
gov_doc_exchanges
gov_doc_opinions
```

- Vercel **Production Deployment** 实测为 `4abbf56`（当前 main，Ready）。因此当前代码与生产库 schema 不一致。

## 4. 结论

1. **81/81/272 是真实生产读数**，不是本机一次性库（本机开发库同日实测为 `82/82/276/111`，两者不同）。`COMPLIANCE-MAPPING-v0.md` 旧页首“生产未激活”必须订正。
2. **生产 RLS 已在引擎层激活，且应用没有用 owner 绕过**：`corps_app` 是 NOBYPASSRLS；对已纳入 RLS 的表，引擎层隔离真实生效。
3. **但生产覆盖不完整**：schema 停在 2026-11-13，只有 100 表 / 81 受保护 / 272 策略；当前仓库是 110 表 / 93 / 318。新增表（尤其 `agent_executions`、交付、公文域）和 `key_results` 的 workspace_id 迁移都没上生产。当前 main 部署在这些表上的功能不可用或会报错；不能把“生产已激活”写成“当前全量覆盖”。
4. **下一步必须是一次受控生产变更**（建议顺序）：Neon branch/备份 → 对生产执行 `prisma migrate deploy` → 重跑 `db/rls-activate.sql`（幂等）→ posture 到 93/93/318 且 `enabled_but_policyless=0` → 用 `corps_app` 连接做 GUC 三线（无 GUC 0 / 对 GUC >0 / 错 GUC 0）→ 回归 `/api/health` 与新增路由。迁移与激活是 DDL，需 owner 维护窗口确认。

## 5. 证据边界

- 本次只做了 SELECT / `pg_stat_activity` / `to_regclass`；没有执行迁移、激活、回滚或任何业务写。
- 生产库当前没有 messages/tasks 等业务行（`guc_path` 无法以真实工作区做三线正样本），因此 GUC 三线仍需在迁移后用真实工作区补测。
- 81/272 与 2026-10-28 本机一次性库读数同数属巧合；两个读数不能互证。
