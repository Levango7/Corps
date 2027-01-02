# 生产 RLS 角色切换后的登录态业务 E2E（2027-01-02）

> 目的：补上 [PROD-RLS-ORIGINAL-SMOKE-2026-12-29.md](./PROD-RLS-ORIGINAL-SMOKE-2026-12-29.md) §7
> 残留的边界——应用在 2026-12-31 已切到 `corps_app`，但当时没有在真实 RLS 下做登录态业务读写。
> 本文件记录一次**真实生产登录态 E2E 16/16 PASS** + 精确 id 清理 + 残留扫描结果。
> 机器可读证据：[PROD-RLS-AUTH-E2E-2027-01-02.json](./PROD-RLS-AUTH-E2E-2027-01-02.json)。

## 1. 前置与角色直证

- 2026-12-31：#518 的运行时 `CORPS_APP_DATABASE_URL` 优先覆盖已在 Vercel Production 生效；
  #520 的记录显示 `2026-12-31T14:02:28Z` smoke HTTP 200（`db: up`），且 owner 在
  `14:02:33.250Z` 捕获到对应会话：`usename=corps_app`、`application_name=pgbouncer`、`query=SELECT 1`
  （[§7](./PROD-RLS-ORIGINAL-SMOKE-2026-12-29.md)）。本 E2E 未并发采样 `pg_stat_activity`；角色依据是
  #520 的直证 + 同一生产部署/本线未改环境。
- 本 E2E 跑在 `main@1c30eff` 的 `scripts/prod-auth-e2e.mjs` 上；本机到 Vercel 不通，仍由 GitHub runner
  作客户端。
- 本地 `Desktop/neon.txt`（owner，仅内存读取）与 `Desktop/api key/corps_app_url.txt` 在跑前均连接成功；
  本文件不记录任何口令/连接串。

## 2. 运行

- 临时分支：`tmp/prod-rls-auth-e2e-20270102`（head `6392aac`，仅新增一次性 workflow，未入 main）。
- 运行：[53257154666](https://github.com/Levango7/Corps/actions/runs/53257154666)（`success`）。
- `prod-auth-e2e` job：05:59:12Z–05:59:28Z；脚本本体 `startedAt=05:59:16.198Z`，
  `finishedAt=05:59:24.660Z`，`outcome=pass`。
- **16/16 检查 PASS**（与 [2026-12-25 E2E](./PROD-AUTH-E2E-2026-12-25.md) 同一脚本、同一口径）：
  - `GET /api/health` 200；
  - 未登录 `GET /api/v1/workspaces` 401；
  - `POST /api/v1/auth/register` 201（`emailVerificationRequired=false`）；
  - `POST /api/v1/auth/login` 200，下发 `access_token` + `__Secure-better-auth.session_token`；
  - `/api/v1/users/me` 200；`/api/v1/workspaces` 200（新工作区 role=owner）；
  - 任务创建 201 → `PATCH` `status=in_progress` 200 → 回读 200；
  - 任务决策记录创建 201 → 搜索读回 200（`total=1`）；
  - 登录态 `GET /api/v1/ai/execution/overview` 200、`/api/v1/ai/usage/stats` 200；
  - `POST /api/v1/auth/logout` 200（清 `access_token`）；登出后 `GET /api/v1/workspaces` 401。
- 关键 id（已删除，仅用于对账）：user `01421f10-c400-46be-8881-29fcd1661365`；
  workspace `aa4cd5a6-e097-425d-b1b5-6eb4d69d0be4`；task `93f6035f-bb75-4b8b-9ea4-2f63d4533676`；
  decision `37c01a17-3b21-4065-bb77-ba268ec72d81`。

## 3. 清理与残留在核

- E2E 后**立即**用 owner 连接（`current_user=neondb_owner`）按上面精确 id 删除 workspace（级联）与
  user（事务提交）。`deletedWorkspace=1`、`deletedUser=1`。
- 清理前后表计数：

| 表 | 清理前 | 清理后 |
| --- | ---: | ---: |
| users | 1 | 0 |
| workspaces | 1 | 0 |
| members | 1 | 0 |
| tasks | 1 | 0 |
| decisions | 1 | 0 |
| sessions | 1 | 0 |
| accounts | 1 | 0 |
| analytics_events | 38（旧匿名 33 + 本次 5） | 33（仅旧匿名） |
| notifications / documents / agent_executions / ai_usage_logs | 0 | 0 |

- 清理后：`recentAnalytics`（`created_at >= 2027-01-02T05:50Z`）为 **0 行**（`max=null`）；
  全 public schema **680 个 text/uuid/varchar 列**搜索 userId/workspaceId/测试邮箱，**0 命中**。
- 临时 repo secret/variables 和临时分支均已删除；一次性账号密码只在内存/临时文件中用过，未写入
  文档/提交/日志。

## 4. 结论

- 在应用已经使用 `corps_app`（NOBYPASSRLS）的前提下，登录态业务 E2E **16/16 通过**并完成清理；
  #519 runbook 的 §2 D 硬判据已补上。结合 #520 的 `usename=corps_app` 直证、切换后 `health 200`
  与 `RLS 93/93/318`，本表此前「**当前全量覆盖（RLS/GUC、健康/路由基线与登录态最小业务 E2E 已验证）**」
  的 12-25 口径现在可恢复（历史读数 + 新证据链）。
- 另：本次 E2E 后触发的 smoke [53258101997](https://github.com/Levango7/Corps/actions/runs/53258101997)
  在 `06:08:34Z` 仍 `success`，`/api/health` 正常。
- **边界仍在**：HTTP API 级而非 Playwright 浏览器 UI；未调用 AI 执行 POST；单用户/单工作区，
  未做多用户并发或 API 级跨租户负向；角色直证来自 #520 的当天采样，本 E2E 未并发采样
  `pg_stat_activity`；不能声称等保/密评结论或全部业务路径已验。
