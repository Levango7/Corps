# 生产原版 RLS 冒烟（持久路径）+ 应用连接角色复核（2026-12-29）

> 性质：在生产 Neon 库（`neondb`）执行了原版 `db/rls-smoke.sh`（10/10 PASS，持久写入路径）并清理夹具；随后用 `pg_stat_activity` 实测生产 Vercel 应用的连接角色。
> **核心发现（P0）**：生产 Vercel 应用当前以 `neondb_owner`（`rolbypassrls=true`）连接数据库，不是 `corps_app` → **生产 RLS 虽已激活（93/93/318），但对应用流量不生效**；需 owner 修改 Vercel `DATABASE_URL` 后复测。
> 前序：`PROD-RLS-TX-SMOKE-2026-12-29.md`（事务回滚版 17/17）、`RLS-PRODUCTION-POSTURE-2026-12-06.md`（12-06 观测应用角色为 `corps_app`，与本次实测不一致，见 §3）。

## 1. 原版 `db/rls-smoke.sh` 执行结果（10/10 PASS）

- **执行方式**：本机无 `psql`，用 `docker run --rm postgres:18-alpine bash /tmp/db/rls-smoke.sh`（仓库 `db/` 只读挂载），环境变量经临时 env-file 传入、跑完删除，未打印连接串/口令。
- **连接**：`DATABASE_OWNER_URL` 用桌面生产 owner 凭据（`neondb_owner`，仅内存读取）；脚本的 `APP_DATABASE_URL` 用 `corps_app` + 当次设置的 `CORPS_APP_PASSWORD`；`DB_HOST` 用**去 `-pooler` 的直连主机**（见下）。
- **结果**：直连重试后 10/10 通过，末行输出 `✅ RLS 引擎级冒烟通过：租户隔离在读（全表/定向）与写（UPDATE）三方向由数据库层强制；push_tokens 用户级隔离…；share_access_logs 工作区级隔离…；key_results 工作区级隔离…`。
  - tasks：全表 `count=1`、跨租户 SELECT `0`、跨租户 UPDATE `0` 行
  - push_tokens：自可见 `1`、跨用户 SELECT `0`、跨用户 UPDATE `0` 行、未注入 `app.user_id` 可见 `0`
  - share_access_logs：自可见 `1`（孤儿 NULL 行不可见）、跨租户 SELECT `0`、跨租户 UPDATE `0` 行、孤儿 NULL 行 UPDATE `0` 行、未注入 `app.workspace_id` 可见 `0`
  - key_results：自可见 `1`、跨租户 SELECT `0`、跨租户 UPDATE `0` 行、跨租户 DELETE `0` 行、未注入 `app.workspace_id` 可见 `0`
- **障碍 1（pooler 不兼容，非缺陷）**：走 Neon `-pooler` 主机时，脚本 `PGOPTIONS="-c app.workspace_id=…"` 启动参数被 pooler 拒绝：`unsupported startup parameter in options: app.workspace_id` → 原版脚本必须走 **unpooled 直连主机**。
- **障碍 2（瞬态网络）**：首次直连尝试报 `SSL error: unexpected eof while reading`；未改脚本与库，重试后完整通过。
- **清理复核（POST_STATE）**：8 张夹具表（`users`/`workspaces`/`tasks`/`members`/`push_tokens`/`share_access_logs`/`objectives`/`key_results`）固定 UUID 行均为 0；总表 `users=0 / workspaces=0 / tasks=0 / members=0`；RLS `enabled=93 / forced=93 / policies=318` 与执行前一致。
- 注：脚本第 1/10 步会幂等执行 `db/rls-activate.sql`（角色/FORCE/策略）；执行前后 RLS 计数一致（93/93/318）。

## 2. `corps_app` 口令轮换（事故记录，必须知晓）

- **经过**：`db/rls-smoke.sh` 第 1/10 步会执行 `db/rls-set-app-password.sql`（`ALTER ROLE corps_app WITH PASSWORD :'app_password'`）。原计划先读出 `pg_authid.rolpassword` 的 SCRAM 哈希、跑完写回；但 Neon **拒绝预加密哈希写回**（`Neon only supports being given plaintext passwords`），而原明文只存在于 Vercel 环境变量、本机没有 → **原 `corps_app` 口令不可恢复，已被新生成的随机口令覆盖**。
- **新口令**：32 位随机 hex，保存在本机凭据文件 `Desktop/api key/corps_app.txt`（未写入仓库、文档、日志或聊天输出）。
- **复核**：新口令直连 `SELECT current_user` 返回 `corps_app`、`is_superuser=off`；owner 连接可读 `pg_authid` 哈希（非明文）。
- **对线上影响**：由于生产应用当前连的是 `neondb_owner`（见 §3），口令轮换**未影响**生产 `/api/health`：轮换后（2026-12-28T23:48Z 之后）的 smoke 运行 `52429622186`（02:00Z）、`52430016582`（02:03Z）、`52435893171`（03:01Z）均返回 `HTTP 200` 且 `db: up`。

## 3. 生产应用连接角色复核（P0 发现）

- **触发**：GitHub Actions `smoke.yml` run `52435893171`（`workflow_dispatch`，2026-12-29T02:48:11Z 入队，约 03:00:55Z 开始执行），结果 success：
  - `2026-12-29T03:01:02.615Z HTTP 200 from https://corps-five.vercel.app/api/health`
  - 响应：`{"code":200,"data":{"status":"ok","db":"up","uptimeSec":1}}`（冷启动实例，`uptimeSec=1`）
- **同期采样**：owner 直连、高速轮询 `pg_stat_activity`（9 分钟共 5333 次查询），在 `2026-12-29T03:01:02.599Z` 捕获到与 health 一一对应的数据库会话：
  - `usename=neondb_owner`、`application_name=pgbouncer`、`datname=neondb`、`state=idle`、`query=SELECT 1`
  - 时间戳与 health 日志相差 16ms，语句与 `/api/health` 的 `SELECT 1` 探测一致。
- **结论**：**Vercel 生产应用的 `DATABASE_URL` 使用的是 `neondb_owner`（`rolbypassrls=true`）**，不是 `corps_app`。`neondb_owner` 是表 owner 且带 `BYPASSRLS`，即使表已 `FORCE ROW LEVEL SECURITY` 也绕过全部策略 → 当前生产库 RLS 计数虽是 93/93/318，**对应用流量实际不生效**（租户隔离未在引擎层强制）。
- **与 12-06 文档的差异**：`RLS-PRODUCTION-POSTURE-2026-12-06.md` 记载当时观测到应用角色为 `corps_app`；本次（12-29）实测为 `neondb_owner`。两者至少一侧已过期或当时的观测不在同一路径；本次有 health 时间戳与 `SELECT 1` 语句级对应，以本次为准并请 owner 复核（不排除期间 Vercel 环境变量被改动过）。
- **附带观察**：该库业务表当前全空（`users=0 / workspaces=0 / tasks=0 / conversations=0 / messages=0 / decisions=0 / documents=0 / members=0 / ai_usage_logs=0`），与 12-06 文档「生产库当前没有 messages/tasks 等业务行」一致。

## 4. 待办（owner 动作，需 Vercel 管理权限）

1. Vercel 项目 `corps` → Settings → Environment Variables → **Production** 修改 `DATABASE_URL`：用户名从 `neondb_owner` 改为 `corps_app`，口令使用本机 `Desktop/api key/corps_app.txt` 中的新口令（连接串形如 `postgresql://corps_app:<新口令>@ep-…-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`）。
2. Redeploy Production，确认 `/api/health` 返回 200（`db: up`）。
3. 复测 `pg_stat_activity`：生产请求期间的连接应为 `usename=corps_app`；并在应用内做一次登录/任务读写回归（验证加固模式下 GUC 注入与 RLS 策略工作正常）。
4. 回滚预案：Vercel 环境变量可随时改回 owner，但等于 RLS 继续失效，不建议。

## 5. 边界

- 本机直接访问 `https://corps-five.vercel.app` 出现 `ECONNRESET`（本机网络原因，未定位），生产健康验证均通过 GitHub Actions `smoke.yml` 执行，未绕过鉴权。
- 本机持有 Vercel token 为 `limited=true`：`/v9/projects` 返回空列表、team 列表 403 → **无法由本机修改 Vercel 环境变量或触发 Redeploy**，§4 需 owner 在 Vercel 控制台完成。
- 原版脚本的持久写入夹具已全部清理（§1 POST_STATE）；`rls-activate.sql` 为幂等执行，前后 RLS 计数一致。
- 未打印/写入任何连接串或口令；`pg_stat_activity` 采样为只读查询。

## 6. 2026-12-30 更新：集成密钥轮换与落地路径

- owner 在 Vercel 对该集成变量执行了 **Rotate Integration Secrets（轮换集成密钥）**：`neondb_owner` 密码已被轮换（本机旧 owner 串实测 `password authentication failed for user 'neondb_owner'`；`corps_app` 口令不受影响、仍可连接）。轮换后需 Redeploy Production 让 Vercel 更新后的环境变量生效。
- 实测 Vercel 控制台中 Neon 集成托管的 `DATABASE_URL` **没有 Edit**（菜单仅 Manage Connection / Rotate Integration Secrets / Copy to Clipboard / View History / Delete），无法直接把连接用户改为 `corps_app`。因此落地路径改为：应用运行时支持普通环境变量 **`CORPS_APP_DATABASE_URL`**（非空时优先于 `DATABASE_URL`，未设置回退；见 `web/lib/db-pool.ts` 与 `docs/DEPLOY-VERCEL.md`）；在 Vercel 手工 Add Environment Variable `CORPS_APP_DATABASE_URL` = `corps_app` 连接串（本机 `Desktop/api key/corps_app_url.txt`），Redeploy 后应用流量即走 NOBYPASSRLS 角色并受 RLS 约束。

## 7. 2026-12-31 闭环：生产应用已切换到 `corps_app`（直证）

- **前置问题与修复**：2026-12-30 首次加入 `CORPS_APP_DATABASE_URL` 后的一次 Redeploy（与环境变量保存时间窗重叠 / 集成密钥已轮换）导致 `/api/health` 返回 503 `db: down`（`prismaCode: P2010`）；2026-12-31 09:45Z 左右在 Vercel **Overview → Production Deployment** 重新 Redeploy `main`（#519 `1a36bcd`）后恢复：`09:47:44Z` smoke 返回 `HTTP 200`、`db: up`（run `52942406465`）。
- **最终直证（owner 侧 `pg_stat_activity` 采样）**：
  - 触发：`smoke.yml` workflow_dispatch run `52977942451`
  - `2026-12-31T14:02:28.478Z`：`HTTP 200 from https://corps-five.vercel.app/api/health`，响应 `{"code":200,"data":{"status":"ok","db":"up","uptimeSec":1}}`
  - 同日 `14:02:33.250Z`（owner 连接高速轮询 `pg_stat_activity`）捕获到唯一一条对应健康检查的会话：
    `usename=corps_app`、`application_name=pgbouncer`、`datname=neondb`、`state=idle`、`query=SELECT 1`
  - 采样脚本输出（不含口令）：`SAMPLER_IDENTITY owner:neondb_owner`、`ROWS [["corps_app|pgbouncer|neondb|idle|SELECT 1","2026-12-31T14:02:33.250Z"]]`
- **结论**：生产 Vercel 应用当前以 **`corps_app`（NOBYPASSRLS）** 连接数据库，健康检查的 `SELECT 1` 不再由 `neondb_owner` 执行；§3 记录的「生产 RLS 对应用流量不生效」已闭合，RLS 策略（93 表启用/FORCE、318 条策略）对应用流量生效。
- **配置现状**：Vercel Production 环境变量 `CORPS_APP_DATABASE_URL` 已设置为 `corps_app` 连接串（敏感值，不落文档）；集成托管的 `DATABASE_URL` 保留（仍为 owner，供迁移/运维工具与回退使用，但应用运行时已不被选用）。`neondb_owner` 仍为 BYPASSRLS 角色，勿改回 `DATABASE_URL` 指向它。
- **残留边界**：本次直证覆盖 `/api/health` 的 `SELECT 1` 连接角色；**未**在生产做登录/任务读写的端到端 RLS 回归（生产库业务表为空，需真实工作区才能验 GUC 正样本），该回归留待有真实数据或有维护窗口时执行；`smoke` 仍为 `SELECT 1` 探活，不代表全部业务路径已验。


## 8. 2027-01-02 闭环补记：真实 RLS 下的登录态业务 E2E

- [PROD-RLS-AUTH-E2E-2027-01-02.md](./PROD-RLS-AUTH-E2E-2027-01-02.md) / [JSON](./PROD-RLS-AUTH-E2E-2027-01-02.json)：2027-01-02T05:59:16–05:59:24Z 用 GitHub runner 运行生产登录态业务 E2E（run 53257154666），**16/16 PASS**（注册→登录→用户/工作区→任务写改读→决策读回→overview/usage→logout→401）。
- 测试数据已按精确 id 用 owner 连接删除：业务表回到 0；全 public schema 680 个 text/uuid/varchar 列扫描 0 残留；`analytics_events` 38→33（近时段 0）。
- 结合 §7 的 `usename=corps_app` 直证，#519 runbook 的 §2 D 硬判据已补齐；`COMPLIANCE-MAPPING-v0.md` 已恢复「当前全量覆盖（RLS/GUC、健康/路由基线与登录态最小业务 E2E 已验证）」。
- 边界：HTTP API 级，不是浏览器 UI 回归；未调用 AI 执行 POST；单用户/单工作区，未做并发/API 级跨租户负向；角色直证来自 §7，本 E2E 未并发采样 `pg_stat_activity`。不得把 12-25 的 owner 路径 E2E 当作新角色证据。