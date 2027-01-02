# Runbook：生产 schema 收敛 + RLS 全量激活

> 适用范围：把 Neon 生产库从 2026-11-13 schema 收敛到当前 main，并重跑幂等 RLS 激活。
> 性质：**生产 DDL 变更**，需 owner 维护窗口 + 写库凭据。本文是执行清单，不自动执行任何步骤。
> 依据：`docs/audit/RLS-PRODUCTION-POSTURE-2026-12-06.md` §4.4、`docs/runbook-rls-activation.md`、`docs/runbook-migration-rollback.md`。
>
> **2026-12-22 实测更新**：使用提供的生产连接核实并应用了第 76 条迁移
> （`20261221060000_ai_usage_cost_priced`）：生产 76/76 迁移、无失败；posture
> 93/93/318、111 表、`enabled_but_policyless=0`，`key_results` 启用+强制 RLS。
> 迁移前已生成并验证 `F:/Nexus/corps-backups/corps_pre_m76_20261222.dump`。
> **2027-01-02 闭环更新**：2026-12-31 生产应用已切至 `corps_app`（#520：`14:02:33Z` `pg_stat_activity` 捕获 `usename=corps_app`、`query=SELECT 1`；health 200）；2027-01-02 在真实 RLS 下完成登录态业务 E2E **16/16 PASS**（run 53257154666）并按精确 id 清理，详见 `docs/audit/PROD-RLS-AUTH-E2E-2027-01-02.md` / `.json`。`COMPLIANCE-MAPPING-v0.md` 已恢复「**当前全量覆盖（RLS/GUC、健康/路由基线与登录态最小业务 E2E 已验证）**」；仍不是浏览器 UI/全功能验收。
> 历史（2026-12-29–2027-01-02 P0）：#516 实测生产应用曾以 `neondb_owner`（BYPASSRLS）连接，RLS 对应用流量不生效；#518 加运行时 `CORPS_APP_DATABASE_URL` 优先覆盖，#520 确认角色切到 `corps_app`；**2026-12-30–2027-01-02 的 P0 未闭环说法仅为历史**，不得再当作当前状态。
> 历史（2026-12-25）：`corps_app` GUC 三线（事务内 `SET LOCAL ROLE corps_app`，ROLLBACK 后无残留）、`/api/health` 200、新路由未授权 GET 探活（6×401 / 2×POST-only 405）与登录态最小业务 E2E 16/16 均完成，测试账号已清理、生产回到 users=workspaces=messages=0；这些读数是引擎策略存在与 API 可用的证据，但**应用当时实际连接 owner，不能单独当作应用流量受 RLS 强制的证据**；不是浏览器 UI 回归或全功能验收，真实用户试用仍未做。

## 0. 现状（2026-12-06 只读实测）

| 项 | 生产 | 当前 main |
|---|---|---|
| 迁移条数 | 56（最后 `20261028000000_add_decision_reviewed_at`） | 76（最后 `20261221060000_ai_usage_cost_priced`） |
| 用户表 | 100 | 110 |
| RLS ENABLE / FORCE | 81 / 81 | 93 / 93 |
| 策略 | 272 | 318 |
| 应用连接角色 | `corps_app`（NOBYPASSRLS） | — |

生产缺 11 张新表（`agent_executions`、`agent_decision_loops`、`ai_execution_plans`、`deliverables`、`delivery_outbox`、`deliverable_webhook_events`、`deliverable_reconciliation_audit`、`gov_docs`、`gov_doc_attachments`、`gov_doc_exchanges`、`gov_doc_opinions`），且 `key_results` 的 `workspace_id` 迁移未上生产。当前 main 已部署到 Vercel Production（`4abbf56`），**引用这些表的线上功能不可用或会报错**。

## 1. 前置条件（缺一不可）

1. owner 维护窗口确认（生产 DDL）。
2. 写库凭据通路：`DATABASE_OWNER_URL`（能 `CREATE/ALTER TABLE`、`CREATE ROLE`）。
3. 回滚还原点：Neon branch 或 `pg_dump --format=custom` 快照（`db/backup.sh` / `db/restore.sh`）。
4. 激活脚本已就绪：main 的 `db/rls-activate.sql` 已纯 SQL 化且角色无关（`db/rls-activate.sql:44-66`），无需再合 `fix/neon-rls-activate-role`（其修复已被 main 以更彻底形式覆盖）。
5. CI 16/16 必检绿（含 `Deliverable Fullchain`）。

## 2. 执行步骤

### 2.1 只读预检（不动生产）

```bash
python3 scripts/check_rls_posture.py "$DATABASE_OWNER_URL"
# 记录基线：rls_on=81 rls_forced=81 policies=272 user_tables=100
```

### 2.2 还原点

- Neon：从生产库创建 branch；或
- 逻辑备份：`DATABASE_OWNER_URL=... BACKUP_DIR=... bash db/backup.sh`（或 `pg_dump --format=custom`）。

### 2.3 迁移（前滚，无 down）

```bash
cd web
DATABASE_URL="$DATABASE_OWNER_URL" npx prisma migrate deploy --schema=prisma/schema.prisma
```

预期 56 → 76 条迁移（+20）。**失败即停**，按 §4 回滚，不得「重跑失败的迁移」。

### 2.4 激活（幂等，可重复执行）

有 psql：

```bash
OWNER_PSQL_URL="${DATABASE_OWNER_URL%%\?*}"
psql "$OWNER_PSQL_URL" -v ON_ERROR_STOP=1 -f db/rls-activate.sql
psql "$OWNER_PSQL_URL" -v ON_ERROR_STOP=1 \
     -v app_password="$CORPS_APP_PASSWORD" -f db/rls-set-app-password.sql
```

无 psql（serverless）：

```bash
cd web
DATABASE_URL="$DATABASE_OWNER_URL" npx prisma db execute --file ../db/rls-activate.sql --schema prisma/schema.prisma
# 口令另设：db/rls-set-app-password.sql（唯一含凭据步骤）
```

### 2.5 posture 验证（结构不变量）

```bash
python3 scripts/check_rls_posture.py "$DATABASE_OWNER_URL"
# 期望：rls_on=93 rls_forced=93 policies=318 enabled_but_policyless=0
```

### 2.6 GUC 三线（需真实工作区）

```bash
python3 scripts/check_rls_posture.py "$DATABASE_URL" --guc-workspace <真实工作区 uuid>
```

连接角色必须是 `corps_app`（NOBYPASSRLS）；`neondb_owner`（rolbypassrls=true）测了是假绿。生产当前无业务行，需先造 scratch workspace 或等真实数据。或跑 `bash db/rls-smoke.sh`（10 步引擎冒烟，需 `DATABASE_OWNER_URL` / `CORPS_APP_PASSWORD` / `APP_DATABASE_URL`）。

### 2.7 回归

- `GET /api/health` → 200 `{"status":"ok","db":"up"}`。
- 新增路由冒烟：`agent_executions` / `deliverables` / 交付 webhook / `gov_docs` 域。

### 2.8 收尾

- 重新生成 `db/schema.sql` 快照（`pg_dump --schema-only` + RLS 层），使快照与生产一致（**不可手改生成物**）。
- 仅当应用连接角色复测通过（`usename=corps_app`、`rolbypassrls=false`，见 `docs/ops/prod-rls-app-role-cutover.md`）后，才把 `docs/security/COMPLIANCE-MAPPING-v0.md` 页首口径恢复为「当前全量覆盖」；P0 未闭环期间不得写全量覆盖。

## 3. 彩排（强烈建议，在动生产前）

在 Neon branch 上完整跑一遍 §2.2–§2.6，验证 `migrate deploy` + 幂等激活 + posture 93/93/318 + GUC 三线全部成立，再动生产。

## 4. 回滚

- 迁移失败 / 上线后异常：按 `docs/runbook-migration-rollback.md` §2 SOP——镜像回退 + **从迁移前快照整库还原**（Prisma migrate 无 down）。
- 激活本身幂等可重跑；若需退回未激活：`db/rls-deactivate.sql`（注意：回退 = 回到未激活，引擎层隔离失效，只剩应用层过滤）。

## 5. 证据留存

迁移前后 `check_rls_posture.py` 读数、`migrate deploy` 输出、posture 93/93/318、GUC 三线输出、`/api/health` 与新路由回归结果。
