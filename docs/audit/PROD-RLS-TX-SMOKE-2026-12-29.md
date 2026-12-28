# 生产 RLS 引擎级冒烟（事务回滚版，2026-12-29）

> 性质：**单事务内临时夹具 + 临时角色切换，全部 `ROLLBACK`**；未持久写入、未改口令、未执行 `rls-activate.sql` / `rls-set-app-password.sql`。
> 为什么不是直接跑原脚本：`db/rls-smoke.sh` 第 1 步会执行 `rls-set-app-password.sql`（`ALTER ROLE corps_app WITH PASSWORD`）；生产应用在 Vercel 上使用的 `DATABASE_URL` 是 `corps_app`（2026-12-06 实测见 `RLS-PRODUCTION-POSTURE-2026-12-06.md`），而当前 `CORPS_APP_PASSWORD` 只在 Vercel 环境变量中，本机与仓库都没有；直接用新口令会改掉生产 `corps_app` 角色口令，可能让线上应用连不上库。故采用与 `PROD-GUC-HEALTH-2026-12-25.md` 相同的 owner 事务内 `SET LOCAL ROLE corps_app` 等价路径，把 `db/rls-smoke.sh` 的 10 步引擎断言补齐。

## 1. 前态（只读）

- 连接：桌面生产 owner 凭据（`neondb_owner` @ `ep-…ap-southeast-1.aws.neon.tech/neondb`），只在脚本内存中读取，未打印连接串/口令。
- `users=0 / workspaces=0 / tasks=0 / members=0`。
- RLS：`enabled=93 / forced=93 / policies=318`；迁移 76 条（最末 `20261221060000_ai_usage_cost_priced`）。
- 角色：`corps_app`（`rolcanlogin=true, rolbypassrls=false`）、`neondb_owner`（`rolbypassrls=true`）。

## 2. 方法

1. `BEGIN`；以 owner 写入与 `db/rls-smoke.sh` 完全相同的固定 UUID 夹具（`users`/`workspaces`/`members`/`tasks`/`push_tokens`/`share_access_logs` 含孤儿 NULL 行/`objectives`/`key_results`）。
2. `GRANT corps_app TO neondb_owner WITH SET TRUE`；`SET LOCAL ROLE corps_app`（断言时 `current_user=corps_app`、`session_user=neondb_owner`，当前角色 `rolbypassrls=false`）。
3. 注入 GUC（`set_config(..., true)`）：`app.workspace_id=WA`、`app.user_id=UA`、`app.auth_op=login`；按 10 步脚本逐项断言（拆成 17 条）。
4. `ROLLBACK`；随后按固定 UUID 复查夹具 0 行、总表 0 行、`pg_has_role('neondb_owner','corps_app','SET')=false`。

## 3. 结果（17/17 PASS）

| 表                | 断言                           | 实测 |
| ----------------- | ------------------------------ | ---- |
| tasks             | 无 WHERE 全表只可见本租户      | 1    |
| tasks             | 跨租户 SELECT                  | 0    |
| tasks             | 跨租户 UPDATE 影响行数         | 0    |
| push_tokens       | 自可见                         | 1    |
| push_tokens       | 跨用户 SELECT                  | 0    |
| push_tokens       | 跨用户 UPDATE 影响行数         | 0    |
| push_tokens       | 未注入 `app.user_id` 可见      | 0    |
| share_access_logs | 自可见（孤儿 NULL 行不可见）   | 1    |
| share_access_logs | 跨租户 SELECT                  | 0    |
| share_access_logs | 跨租户 UPDATE 影响行数         | 0    |
| share_access_logs | 孤儿 NULL 行 UPDATE 影响行数   | 0    |
| share_access_logs | 未注入 `app.workspace_id` 可见 | 0    |
| key_results       | 自可见                         | 1    |
| key_results       | 跨租户 SELECT                  | 0    |
| key_results       | 跨租户 UPDATE 影响行数         | 0    |
| key_results       | 跨租户 DELETE 影响行数         | 0    |
| key_results       | 未注入 `app.workspace_id` 可见 | 0    |

回滚后复核：`users/workspaces/tasks/push_tokens/share_access_logs/objectives/key_results` 固定夹具计数均 0；总表 `users=0/workspaces=0/tasks=0/members=0`；`pg_has_role('neondb_owner','corps_app','SET')=false`。

## 4. 边界

- 这是 `db/rls-smoke.sh` 的**事务回滚等价路径**：覆盖相同策略/相同 `current_user=corps_app` 的 17 项引擎断言，但**不是**原脚本的持久写入路径——没有用独立 `corps_app` 口令连接，没有执行 `rls-activate.sql` / `rls-set-app-password.sql`，未改生产 schema/口令/持久数据。
- 若要以原脚本持久路径执行，需要生产当前 `CORPS_APP_PASSWORD`（Vercel 环境变量）或维护窗口轮换 `corps_app` 口令并同步更新 Vercel `DATABASE_URL`，再按脚本步骤运行并清理固定 UUID 夹具。
- 证据基于单次执行；未把连接串/口令写入任何文件或输出。
