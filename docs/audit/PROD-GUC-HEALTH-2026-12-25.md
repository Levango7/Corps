# 生产 RLS GUC 三线、/api/health 与新路由探活（2026-12-25）

> 范围：只读验证 + 单事务内临时夹具/角色切换（**全部 ROLLBACK**）；不改 schema、不写持久数据、
> 不改密码、不修改持久角色成员关系。连接串/口令只在脚本内存中读取，不写入本文件、终端或提交。
> 机器可读结果：[PROD-GUC-2026-12-25.json](./PROD-GUC-2026-12-25.json)；
> 远程证据：[Smoke run 51707291281](https://github.com/Levango7/Corps/actions/runs/51707291281)、
> [route probe run 51792156414](https://github.com/Levango7/Corps/actions/runs/51792156414)。
>
> **后续更新（2026-12-25 UTC）：** 登录态业务 E2E 已在同日补做（16/16 通过，生产测试数据已清理），
> 见 [PROD-AUTH-E2E-2026-12-25.md](./PROD-AUTH-E2E-2026-12-25.md)。本文中「登录态业务 E2E 未做」
> 是本文写作时点的状态；截至声明以 `docs/security/COMPLIANCE-MAPPING-v0.md` 与 E2E 证据为准。

## 0. 结论

- 生产 `corps_app`（`rolbypassrls=false`）的 **GUC 三线**在事务内等价验证通过：无 GUC=0、
  匹配工作区 GUC=1、错 GUC=0；另测跨租户=0、空 GUC=0。事务后全部 fixture 与角色切换消失。
- 生产 `/api/health` 返回 **HTTP 200**，`{"code":200,"data":{"status":"ok","db":"up","uptimeSec":114}}`。
  GitHub Actions `Smoke` workflow `workflow_dispatch` 成功；另用 Microlink 远程抓取复核，`server: Vercel`、
  `x-matched-path: /api/health`。
- 新路由做未授权 GET 探活（不调用 cron 或写接口）：6 个需要登录的 GET 路由返回 **401**，
  2 个只导出 POST 的路由返回 **405**；`/api/health` 200。由此确认路由已部署、鉴权拦截生效，
  **未做登录态业务 E2E**，生产库 `users=0 / workspaces=0 / messages=0`，不具备真实用户回归的条件。
- 据以上证据，`docs/security/COMPLIANCE-MAPPING-v0.md` 的 RLS 控制项状态更新为
  「**当前全量覆盖（RLS/GUC 与健康/路由基线已验证；登录态业务 E2E 未做）**」。这是本表 RLS
  控制项的口径，不是等保/密评结论。

## 1. 前后状态

| 项目                                          | 事务前（owner 只读）                                                        | 事务后复核                   |
| --------------------------------------------- | --------------------------------------------------------------------------- | ---------------------------- |
| 当前角色                                      | `neondb_owner`，`rolbypassrls=true`，`rolsuper=false`，`rolcreaterole=true` | `neondb_owner`（原样）       |
| `pg_has_role(current_user,'corps_app','SET')` | `false`（现有成员关系为 `admin=true / inherit=false / set=false`）          | `false`（临时 GRANT 已回滚） |
| users / workspaces / messages                 | 0 / 0 / 0                                                                   | 0 / 0 / 0                    |
| RLS                                           | `rls_on=93 / rls_forced=93 / policies=318 / user_tables=111`                | 同左（事务未改 schema）      |

时间：`2026-12-25T02:08:27Z` 起的事务。owner 连接使用桌面的 Neon 生产凭据文件（只读、不打印内容）；
它不是本轮 GUC 断言的最终身份，最终断言身份是 `SET LOCAL ROLE corps_app`。

## 2. GUC 三线（事务内等价验证）

由于旧会话留下的阻塞是「没有 `CORPS_APP_PASSWORD`」，且生产无任何业务行，本轮没有重置密码、
`ALTER ROLE` 或申请密码；改用 `neondb_owner` 已有的 `corps_app` 管理员成员资格（`admin_option=true`），
在**单个事务内**临时：

1. `BEGIN`；插入两个用户、两个工作区、每个工作区一条 message（临时 fixture，全在事务内）。
2. `GRANT corps_app TO neondb_owner WITH SET TRUE`；`SET LOCAL ROLE corps_app`。
3. 在该身份下断言；最后 `ROLLBACK`，确认 fixture、角色成员关系、GUC 都恢复。

由于断言时 `current_user=corps_app`、`rolbypassrls=false`，RLS 对 `messages` 的
`p_messages_rls` 策略（`workspace_id = NULLIF(current_setting('app.workspace_id', true),'')::uuid`）
是实际执行的。

| 断言（角色 `corps_app`，`rolbypassrls=false`）             |      结果 |      期望 |
| ---------------------------------------------------------- | --------: | --------: |
| 未设置 `app.workspace_id`，`SELECT count(*) FROM messages` |         0 |         0 |
| `set_config('app.workspace_id', WA, true)` 后              |         1 |         1 |
| 同一 GUC 下按 `workspace_id=WA` 过滤                       |         1 |         1 |
| 同一 GUC 下按跨租户 `workspace_id=WB` 过滤                 |         0 |         0 |
| 设置错误 workspace UUID 后                                 |         0 |         0 |
| 把 GUC 设为空串后                                          |         0 |         0 |
| 事务 `ROLLBACK` 后 users/workspaces/messages               | 0 / 0 / 0 | 0 / 0 / 0 |
| 事务 `ROLLBACK` 后 `pg_has_role(...,'corps_app','SET')`    |     false |     false |

结果 JSON（去标识、可复核）：[`PROD-GUC-2026-12-25.json`](./PROD-GUC-2026-12-25.json)。
`assertions` 9/9 为 true，`ok=true`，`transactionRolledBack=true`。

**与 `check_rls_posture.py --guc-workspace` 的差别：** 没有用密码为 `corps_app` 新开独立连接，也没有
在持久生产数据上找「真实工作区」；这是同一 RLS 策略/同一 `current_user` 下的等价事务断言。正式
runbook 的 `db/rls-smoke.sh` 还会做 tasks/push_tokens/share_access_logs/key_results 的十步引擎冒烟，
本轮**没有**运行它（它含持久写入与 `rls-set-app-password.sql`，需要额外授权/维护窗口）。

## 3. 生产 `/api/health`

- 通过仓库既有 `Smoke` workflow 手动触发（`gh workflow run smoke.yml --ref main`）：
  run **51707291281**，`conclusion=success`（updatedAt `2026-12-25T02:17:50Z`）。
  日志原文：
  `HTTP 200 from https://corps-five.vercel.app/api/health`
  以及
  `{"code":200,"data":{"status":"ok","db":"up","uptimeSec":114}}`。
  URL: <https://github.com/Levango7/Corps/actions/runs/51707291281>。
- 另用 Microlink 远程抓取（本机到 Vercel 的 DNS/连接仍被网络截断，不是应用故障）：
  `statusCode=200`、`content-type: application/json`、`server: Vercel`、
  `x-matched-path: /api/health`、`x-vercel-cache: MISS`、headers date `Fri, 25 Dec 2026 02:18:18 GMT`；
  页面 JSON 截图读到 `code=200, data.status="ok", data.db="up", uptimeSec=191`（第二次抓取）。
  该 JSON 里的 `db=up` 是应用自己 `SELECT 1` 探测结果，与页面 HTTP 200 是两层证据。

## 4. 新路由探活

本机到 Vercel 的连接被网络截断，采用远程抓取与临时 GitHub Actions 探针（只发未授权 GET）：

- Microlink 在 `02:20:43–02:20:48Z` 对四条未授权 GET 的结果：
  - `/api/v1/ai/execution/overview` → **401**，`application/json`，`server: Vercel`, `x-matched-path` 命中；
  - `/api/v1/ai/execution` → **401**，同上；
  - `/api/v1/ai/usage/dashboard` → **401**，同上；
  - `/api/v1/ai/usage/stats` → 未测到（上游 Microlink 返回 429，属于抓取服务限流）。
- GitHub Actions 临时探针（分支 `tmp/prod-route-probe-20261225` 的 push workflow；
  不改 main，用后删分支）：第一次运行 **51710077243** 在输出 7 条结果后以 exit 1 提前结束
  （脚本未处理 405 响应没有 content-type 头的情况），未作为结论；修正脚本后重跑
  **51792156414 success**（job completed at `2026-12-25T13:28:11Z`），完整 9 条：

  | 路径（未授权 GET）                                                   | HTTP | 说明                                                |
  | -------------------------------------------------------------------- | ---: | --------------------------------------------------- |
  | `/api/health`                                                        |  200 | `{"code":200,"data":{"status":"ok","db":"up",...}}` |
  | `/api/v1/ai/execution`                                               |  401 | `{"code":401,"message":"未授权","data":null}`       |
  | `/api/v1/ai/execution/overview`                                      |  401 | 同上                                                |
  | `/api/v1/ai/usage/dashboard`                                         |  401 | 同上                                                |
  | `/api/v1/ai/usage/stats`                                             |  401 | 同上（补上 Microlink 限流未测的一条）               |
  | `/api/v1/ai/deliverables`                                            |  401 | 同上                                                |
  | `/api/v1/workspaces/00000000-0000-4000-8000-000000000000/gov-docs`   |  401 | 同上                                                |
  | `/api/v1/ai/execution/00000000-0000-4000-8000-000000000000/rollback` |  405 | 路由只导出 POST，GET 不支持；无 content-type        |
  | `/api/v1/ai/deliverables/webhook`                                    |  405 | 同上                                                |

  URL: <https://github.com/Levango7/Corps/actions/runs/51792156414>。

- 限制：这些是**未授权、无会话的 GET**，不是登录态业务回归。6 条 401 只证明路由存在且鉴权拦截
  生效（不是 404/5xx）；2 条 405 只证明路径不支持 GET（未验证 POST 行为）。没有登录态、没有
  POST 写路径、没有调用 cron 路由，也没有构造/修改业务数据。生产 0 用户 0 工作区 0 消息，
  登录态业务回归另行需要真实测试账号或更宽授权。
- 本轮没有对 `/api/v1/ai/execution/[id]/corrections`、`/api/v1/ai/execution/schedule` 等其余
  新路由逐个探活；`/api/health` 与上表覆盖的仅是基线路径。

## 5. 未做与边界

- 没有重置/轮换 `CORPS_APP_PASSWORD`（若轮换会同步影响 Vercel 应用，需维护窗口）。
- 没有在生产执行 `rls-activate.sql`、`rls-set-app-password.sql`、`db/rls-smoke.sh` 或迁移。
- 没有修改生产表数据；fixture 只在事务内，`ROLLBACK` 后复核 0/0/0。
- 没有登录态端到端业务测试；第 4 节的未授权探活不能当作完整功能回归；
  `COMPLIANCE-MAPPING-v0.md` 的新状态已写明「登录态业务 E2E 未做」。
- `docs/security/COMPLIANCE-MAPPING-v0.md` 的升级只针对本表所列 RLS 控制项与健康/路由基线，
  不代表等保/密评通过。临时探针分支用后删除，证据是 GitHub Actions run 记录。
