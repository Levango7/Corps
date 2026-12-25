# 生产登录态业务 E2E（2026-12-25 UTC / 2026-12-26 00:10 CST）

> 动机：上一轮（[PROD-GUC-HEALTH-2026-12-25.md](./PROD-GUC-HEALTH-2026-12-25.md)）只做了未授权 GET；
> 本轮按用户要求做**真实注册 → 登录 → 带 session cookie 的业务读写 → 退出**。
> 开工前已确认：协调认领表无未过期认领、无开放 PR、无开放 issue；随后认领了 `corps-eval-d94e`
> 的评测相关路径。机器可读证据：[PROD-AUTH-E2E-2026-12-25.json](./PROD-AUTH-E2E-2026-12-25.json)。
> 运行：[51812359474](https://github.com/Levango7/Corps/actions/runs/51812359474)（`success`，
> `tmp-prod-auth-e2e-20261225` 临时分支 push workflow；本机到 `*.vercel.app` 的连接仍被网络截断，
> 和上一轮探针一样由 GitHub runner 作客户端）。runner 的 job `prod-auth-e2e` 16:10:49–16:11:16Z。

## 1. 方法与安全边界

- 用 `web/app` 的**真实生产 endpoints**（`https://corps-five.vercel.app`）与 Node `fetch`，
  不启动本地 server、不 mock、不连预发。
- **一次性测试账号**：随机一次性的 `corps-prod-e2e-20261225-6f090306@e2e.corps.invalid`，
  随机密码只经 GitHub repo 临时 secret 注入（未出现在日志/仓库/本文件）；跑完即删 secret/variable/
  临时分支和本地账号文件。`emailVerificationRequired=false`（生产没有开启邮箱验证门），未改任何开关。
- 所有会话 cookie 只存在 runner 内存/内存 `Map`；证据 JSON 只记录 **cookie 名**
  (`access_token`, `__Secure-better-auth.session_token`)，不记录值。日志也不打印密码/token。
- 真实写入只落在该测试账号自己的新工作区：1 个 task、1 条 decision；不调用 AI 生成、不上传文件、
  不发送邮件。读接口只调 `/api/v1/ai/execution/overview` 与 `/api/v1/ai/usage/stats`。
- **数据清理**：用 owner 连接按精确 id 删 workspace（级联）与 user，事务提交；随后
  **全 public schema 680 个 text/uuid/varchar 列**搜索 userId/workspaceId/测试邮箱，0 命中。
  生产回到 users=0 / workspaces=0 / tasks=0 / decisions=0 / sessions=0 / accounts=0。
  `analytics_events` 的 23 条是 2026-10-20..2026-12-08 的旧匿名事件（测试前本来就在）；
  本次新增的 5 条随工作区级联删除。
- 可复现脚本：`scripts/prod-auth-e2e.mjs`（`--phase=register` 或 `--phase=login`；环境变量见文件头）。
  凭据/临时 secret 已删除，别把本文件当登录凭据。

## 2. 结果：16/16 检查 PASS

| # | 检查 | 结果 |
| ---: | --- | --- |
| 1 | `GET /api/health` | 200，`status=ok`、`db=up`（`uptimeSec` 由响应返回） |
| 2 | 未登录 `GET /api/v1/workspaces` | 401 `未授权`（负向控制） |
| 3 | `POST /api/v1/auth/register` | 201；下发 `access_token` + `__Secure-better-auth.session_token`；`emailVerificationRequired=false` |
| 4 | `POST /api/v1/auth/login` | 200，1 个工作区，service 重新下发两类 cookie |
| 5 | 登录 cookie 检查 | 响应包含 `access_token` |
| 6 | `GET /api/v1/users/me` | 200，id 与登录用户相同 |
| 7 | `GET /api/v1/workspaces` | 200，列表含新工作区，role=`owner` |
| 8 | `POST /api/v1/workspaces/{wid}/tasks` | 201，创建任务 |
| 9 | `PATCH .../tasks/{id}` → `status=in_progress` | 200 |
| 10 | `GET .../tasks/{id}` | 200，回读 `status=in_progress` |
| 11 | `POST .../tasks/{id}/decisions` | 201，创建决策记录（真实 `decisions` 行） |
| 12 | `GET .../decisions?q=…` | 200，`total=1` 且 id/taskId 匹配 |
| 13 | 登录态 `GET /api/v1/ai/execution/overview?wid=…` | 200 |
| 14 | 登录态 `GET /api/v1/ai/usage/stats?workspaceId=…` | 200 |
| 15 | `POST /api/v1/auth/logout` | 200，下发清 `access_token` 的 set-cookie；内存 jar 立即无该 cookie |
| 16 | 登出后 `GET /api/v1/workspaces` | 401 `未授权` |

关键 id（已删除，仅对账用）：user `0268fac2-c411-47f9-aa67-9d8fe364d8f1`；workspace
`356bc28c-c54c-4b5e-ac8e-be955f7355b5`；task `2e6a145c-3389-4493-ab73-a8611a2e8084`；
decision `3b7dcee3-6aa2-44eb-8190-bc88e284d67e`。

## 3. 持久化与清理核对

| 表 | E2E 后（清理前） | 清理后 |
| --- | ---: | ---: |
| users | 1 | 0 |
| workspaces | 1 | 0 |
| members | 1 | 0 |
| tasks | 1 | 0 |
| decisions | 1 | 0 |
| sessions | 1 | 0 |
| accounts | 1 | 0 |
| analytics_events | 28（旧匿名 23 + 本次新增 5） | 23（仅旧匿名） |
| notifications / documents / agent_executions / ai_usage_logs | 0 | 0 |

`analytics_events` 的实测：清理前 28，删 workspace 后 23，剩余 23 条均为 2026-10-20..12-08 的旧匿名
事件（无 user_id/workspace_id），本次新增 5 条已随 workspace 级联删除。遗留扫描：**680 列 / 0 命中**。

## 4. 结论与局限

- **已做**：生产登录态的最小业务闭环（注册→登录→带 cookie 访问用户/工作区→任务写改读→决策记录
  写读→登录态执行概览/用量读→退出→401）**16/16 通过**；真实业务数据落库、回读、清理完成。
- **不是**：Playwright 浏览器 UI 回归；没有登录态调用 AI 执行 POST（未产生模型费用），没有做
  文件/会议/审批等其它功能；单成员单工作区，不做跨租户或并发压测；邮箱验证流程未触发
  （服务端返回 `emailVerificationRequired=false`）。因此不能把这条测试当作"完整生产功能验收"。
- 该 E2E 结束后生产用户数回到 0（无账号可复用）。下次复跑必须重新创建一次性账号并清理，
  或由 owner 提供长期生产测试账号（凭据不入仓）。
- 结论只针对本次 commit 的生产部署（`4509edf` 合并后的当前 Vercel 生产）与抓取时点。
