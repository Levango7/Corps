# 生产 schema 收敛与 RLS posture 实测 — 2026-12-22

> 生产目标：Neon PostgreSQL 18，`public` schema。凭据来自用户桌面文件，只在内存中解析并通过环境变量传给子进程；
> 本文件与日志不包含连接串、用户名、口令或主机名。生产只读查询与迁移均由本次会话执行。
> 相关：`docs/ops/prod-schema-rls-convergence.md`、`docs/security/COMPLIANCE-MAPPING-v0.md`、审查报告 §19。

## 1. 迁移前只读实测

| 项目 | 读数 |
|---|---|
| Prisma 迁移 | `total=75`、`applied=75`、`failed=0`；最新 `20261205120000_agent_execution_corrections` |
| 待应用迁移 | 唯一：`20261221060000_ai_usage_cost_priced` |
| `ai_usage_logs.cost_priced` | 不存在 |
| `public` 基础表 | 111 |
| RLS posture | `rls_on=93`、`rls_forced=93`、`policies=318`、`user_tables=111`、`enabled_but_policyless=0`、`unprotected_tables=18` |
| `key_results` | `relrowsecurity=true`、`relforcerowsecurity=true`、`policies=4` |
| 迁移的数据影响面 | `ai_usage_logs` 总行数 0、未知模型待更新 0、非零成本行 0 |
| 连接角色 | `rolsuper=false`、`rolbypassrls=true`、`rolcreaterole=true`、`rolcreatedb=true`（owner 类角色，不是超级用户） |
| `corps_app` 角色 | 存在、`rolbypassrls=false`、`rolcanlogin=true`；当前角色是成员但 `pg_has_role(...,'corps_app','SET')=false`，`SET ROLE corps_app` 返回 `42501` |

上述 posture 数字与 `rls_on + unprotected_tables = 111` 一致；`key_results` 已启用并强制 RLS。

## 2. 迁移前还原点

- 新备份：`F:/Nexus/corps-backups/corps_pre_m76_20261222.dump`
- 大小：551,706 字节
- SHA-256：`11f4f5c7a33ddf8c70d2033438737975ead2f865809f39ebf8a0bb07ab82c2b1`
- 用 `postgres:18-alpine pg_restore --list` 验证可读：111 个 `TABLE public` 对象、111 条 `TABLE DATA` 行，包含 `ai_usage_logs`
- 旧还原点 `corps_predeploy_20261220.dump` 仍保留（迁移前 100 表版本）；两份都不是本仓库文件。

## 3. 迁移应用

- `prisma migrate status`：确认唯一待应用项为 `20261221060000_ai_usage_cost_priced`。
- 第一次 `prisma migrate deploy` 返回 `P1001` 连接超时（未应用迁移）；重试一次后成功：
  `Applying migration 20261221060000_ai_usage_cost_priced`、`All migrations have been successfully applied.`
- 该迁移 SQL：为 `ai_usage_logs` 增加 `cost_priced BOOLEAN NOT NULL DEFAULT true`，并将未知模型历史行
  `cost` 归零；迁移前实测该表 0 行，因此数据写入影响 0 行。
- 迁移后实测：`total=76`、`applied=76`、`failed=0`；最新 `20261221060000_ai_usage_cost_priced`；
  `has_ai_usage_cost_priced=true`；`public_tables=111`。
- 迁移后 posture 不变：`93 / 93 / 318 / 111`，`enabled_but_policyless=0`，`key_results` 仍启用+强制 RLS。

## 4. 尚未验证的项目

- **GUC 三线未跑**：本次只有 `rolbypassrls=true` 的 owner 连接，`SET ROLE corps_app` 被拒；缺少生产
  `corps_app` 口令，不能运行 `check_rls_posture.py --guc-workspace` 或 `db/rls-smoke.sh`。
- **生产 `/api/health` 与路由回归未跑**：从当前机器 `curl` 访问 `https://corps-five.vercel.app/api/health`
  超时/连接被重置，Web fetch 也返回 `ECONNRESET`。需在可访问 Vercel 的网络验证。
- 因此合规口径仍是「**已激活且 posture 达标（GUC 三线/应用回归待验证）**」，不是「当前全量覆盖」；
  等 GUC 三线与生产健康/路由冒烟有证据后再升级。

## 5. 结论

生产 schema 已收敛到当前仓库第 76 条迁移；RLS 结构不变量在迁移后保持达标；迁移前备份可读。
本文件只记录本次实测，不替代 GUC 引擎级三线或应用回归证据。
