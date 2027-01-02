# Runbook：生产应用连接角色切回 `corps_app` 与 P0 复测

> 状态：**已闭环（2027-01-02）**：2026-12-31 owner 已完成 Vercel Production 的 `CORPS_APP_DATABASE_URL` 切换与 Redeploy；#520 给出 `usename=corps_app` 直证，2027-01-02 真实 RLS 下登录态 E2E **16/16 PASS** 并完成清理（[PROD-RLS-AUTH-E2E-2027-01-02.md](../audit/PROD-RLS-AUTH-E2E-2027-01-02.md)）。本文保留为操作、验收与回滚清单，不自动执行，不含任何口令/连接串。
> 关联：#516（2026-12-29 发现生产应用实际以 `neondb_owner` 连接，RLS 对应用流量不生效）、#518（运行时支持 `CORPS_APP_DATABASE_URL` 优先覆盖）、[PROD-RLS-ORIGINAL-SMOKE-2026-12-29.md](../audit/PROD-RLS-ORIGINAL-SMOKE-2026-12-29.md)、[COMPLIANCE-MAPPING-v0.md](../security/COMPLIANCE-MAPPING-v0.md)。
> 日期：2026-12-31 CST；2027-01-02 CST 更新为已闭环。P0 口径自 2026-12-30 起、至 2027-01-02 恢复前为历史状态，见 [COMPLIANCE-MAPPING-v0.md](../security/COMPLIANCE-MAPPING-v0.md)。

## 0. 为什么必须做这次复测

生产引擎层 RLS 的 posture 一直成立（`rls_on=93 / rls_forced=93 / policies=318`），但
2026-12-29 与 `/api/health` 请求一一对应的 `pg_stat_activity` 采样抓到应用会话
`usename=neondb_owner`（`rolbypassrls=true`）。`neondb_owner` 是表 owner 且带 `BYPASSRLS`，
即使 `FORCE ROW LEVEL SECURITY` 也绕过策略 → **RLS 对生产应用流量不生效**。

2026-12-30：
- `neondb_owner` 的 Vercel 集成密钥已被 owner 轮换（旧本地 owner 串失效）；`corps_app` 口令不受影响。
- Vercel 控制台里 Neon 集成托管的 `DATABASE_URL` 没有 Edit 入口。落地路径是给 Vercel 加普通
  环境变量 **`CORPS_APP_DATABASE_URL`**（`corps_app` 连接串），#518 的运行时已让它非空时优先于
  `DATABASE_URL`（trim；空串/空白视为未设置回退；同样补齐连接池参数）。迁移/运维脚本仍读 `DATABASE_URL`。
- 本 runbook 的验证对象就是：**部署之后，应用流量是否真的以 `corps_app` 连接，并在真实 RLS 下
  完成登录态读写。**

## 1. 角色与前置条件

### Owner / Vercel 控制台（唯一能改生产 env 的人）

1. 项目 `corps` → Settings → Environment Variables → **Production** 新增普通（非 Neon 集成）变量
   `CORPS_APP_DATABASE_URL`；值为本机 `Desktop/api key/corps_app_url.txt` 中的 `corps_app` 连接串
   （不入库、不贴聊天/日志）。
2. **保持** Neon 集成托管的 `DATABASE_URL` 不变（迁移/运维用 owner）；不要把 `DATABASE_URL`
   改成 owner 以外的新手写值，也不要在仓库写连接串。
3. **Redeploy Production**。新增 env 只对之后的部署生效；确认新部署 SHA 包含 #518（`f387468` 或之后）。
4. 告知验证人：本次部署时间、SHA、Vercel 部署 URL（或 deploy id），并确认 Production 的
   `CORPS_APP_DATABASE_URL` 是生效的（不用发送其值）。

### 验证人（本地 + GitHub runner）

- 本地以 `psql` 或 Node `pg` 读 `Desktop/api key/corps_app_url.txt` 建立**只读监测连接**，
  不打印连接串/口令、不把文件提交进仓库。
- 本机到 `https://corps-five.vercel.app` 常被网络截断：触发 HTTP 请求、写 E2E 都用
  GitHub Actions runner（与 `smoke.yml` 同源）；不要因为本机 curl 失败判断应用故障。
- 先只做**只读**验证（§2 A–B）；登录态写 E2E（§2 D）须先满足 cleanup 闸门。

## 2. 验收顺序与硬判据（全部通过才算 P0 闭环）

### A. 部署与 `/api/health`（不能单独证明 RLS）

- 用 `workflow_dispatch` 触发 `smoke.yml`（目标 `SMOKE_TARGET_URL`）；记录 run id、UTC 时间和响应。
- 期望：HTTP 200，`data.status="ok"`、`data.db="up"`。
- ⚠️ owner 路径也同样会 200；**健康检查绿不是本次复测通过**，必须继续 B/C。

### B. 运行时连接角色证明（关键硬判据）

1. 本地监测连接每 ~200ms 查询一次、持续覆盖一次真实 `/api/health` 请求（约 60 秒窗口）：

```sql
SELECT pid, usename, application_name, state, backend_type, query, query_start
FROM pg_stat_activity
WHERE datname = current_database()
  AND pid <> pg_backend_pid()
ORDER BY query_start DESC NULLS LAST;
```

> 普通 `corps_app` 角色对其它会话可能看不到完整 `query` 文本；`usename`、`application_name`、
> `state` 足够定角色。若权限受限，使用 owner 侧只读监测通道（不要把口令写入任何文件）。
> 查询应排除自己的监测 session（`pid <> pg_backend_pid()`），并与请求时间/`SELECT 1` 做对应。

2. 并行用 runner 触发 `/api/health`（可从 `smoke.yml` 触发，或临时 GitHub workflow 发真实请求）。
3. **PASS 判据（必须同时满足）**：
   - 请求时间窗内至少一条**与 health 请求对应**的会话 `usename='corps_app'`；
   - 同一窗口内没有可归属于该应用流量的 `usename='neondb_owner'` 会话（排除验证人自己的 owner 监测）；
   - 角色属性：`SELECT rolbypassrls FROM pg_roles WHERE rolname='corps_app'` 仍为 false；
     连接自身的 `SELECT current_user` = `corps_app`（不是 owner）。
4. 若只看到 `neondb_owner`、看不到任何 `corps_app` 应用会话：**FAIL，保持 P0 口径**；检查
   `CORPS_APP_DATABASE_URL` 是否在 Production 生效、是否 redeploy 到含 #518 的构建、字符串是否指向
   `corps_app`，以及连接池/函数是否缓存旧连接（必要时再次 redeploy/等待旧实例清空后复测）。

### C. 未授权基线（只读，确认鉴权没被打断）

- 用 runner 发 `GET /api/v1/workspaces`（不带 cookie）→ 期望 401；`GET /api/health` → 200。
- 记录 status；这不是 RLS 生效的充分证据，只是上线后基线。

### D. 登录态业务 E2E（写路径；必须先过 cleanup 闸门）

**硬闸门：在确认能清理测试账号/工作区之前，不得在生产跑写 E2E。** 2026-12-25 的 cleanup 曾用
本地 owner 连接；2026-12-30 owner 密码已轮换，`neon.txt` 旧 owner 串失效，**旧 cleanup 路径不再可用**。
先选定并验证以下一种（不验证就停手）：

1. **owner 提供当前 owner 连接**（仅通过临时 GitHub secret/内存注入，不写入文档/日志），
   再用 2026-12-25 的精确 id 清理 SQL；或
2. **在事务中先验证 `corps_app` 的 cleanup 路径**：以 RLS GUC 上下文连接、插入临时 fixture 后
   `ROLLBACK`（或验证 delete 影响行数）；未经验证不得假定 `corps_app` 可删。
3. 使用 **preview/staging**（不是生产）做写 E2E 只能作为补充，不能取代生产 P0 的生产流量验收。

闸门通过后：

- 从包含 `scripts/prod-auth-e2e.mjs` 的临时分支用 GitHub Actions runner 跑（本机到 Vercel 不通）。
- 期望：`outcome=pass`，16/16 checks 全 PASS（真实注册→登录→带 cookie→用户/工作区→任务写读→
  决策写读→执行概览/用量读→logout→401）。
- 同时记录创建的用户/工作区/任务/决策 id；跑完按该次 cleanup 路径删除，并复核总表回到
  `users=workspaces=tasks=decisions=0`、`analytics_events` 回到旧匿名基线（此前为 23 条）、
  全列残留扫描 0 命中。
- 若任一步失败：记录 HTTP 状态/错误（不要记录 cookie/token/口令）；不要为了绿而改数据或绕过 RLS；
  先保持 P0，按 §4 回滚。

> 旧的 12-25 生产登录态 E2E 16/16 是在应用走 owner 的时期跑的；它证明 API 可用，**不再证明**
> `corps_app` + 真实 RLS 下的业务正确性。新的 D 通过前不能把它当闭环。

## 3. 通过后的文档更新（顺序不能反）

1. 新建审计证据（例如 `docs/audit/PROD-RLS-APP-ROLE-<date>.md` + JSON）：记录部署 SHA、run id、
   health 响应、`pg_stat_activity` 采样窗口/结果、E2E outcome、cleanup 后再核对的行数。
2. 才可以把 `docs/security/COMPLIANCE-MAPPING-v0.md` 的当前状态从
   `P0 未闭环（应用连接 neondb_owner 绕过 RLS；CORPS_APP_DATABASE_URL 待验证）` 恢复为
   `当前全量覆盖（RLS/GUC、健康/路由基线与登录态最小业务 E2E 已验证）`，并链接新证据；
   `docs/ops/prod-schema-rls-convergence.md` 同步。
3. 若任一硬判据不通过：**保持 P0 口径**，记录失败原因；不要把「/api/health 200」或「脚本直连
   corps_app 的 rls-smoke 10/10」写成应用流量受 RLS 强制。

## 4. 回滚 / 应急

- **服务不可用或登录/注册被 RLS/权限阻断**：owner 在 Vercel 删除或清空 Production 的
  `CORPS_APP_DATABASE_URL` 并 Redeploy → 运行时回退到 `DATABASE_URL`（owner）；
  `/api/health` 应恢复 200，但 **RLS 继续对应用流量失效**，只能作为临时可用性回滚，**不能标全量覆盖**，
  且应立即记录事故与后续重试计划。
- 不要把 `DATABASE_URL` 改写成 `corps_app`（Neon 集成变量不可 Edit，且迁移/运维仍需 owner 能力）；
  不要轮回 owner/integration secrets 来解决应用环境变量问题。
- 回滚不修改 RLS 策略 posture（仍 93/93/318）；不做 `rls-deactivate.sql`、不改生产结构、不
  再跑会执行 `ALTER ROLE corps_app ... PASSWORD` 的 `db/rls-smoke.sh` 持久路径（2026-12-29 已
  发生一次口令覆盖事故，见 #516 §2）。

## 5. 遗留与边界

- 本 runbook 不包含设置 Vercel env 的操作（需 owner 权限）；本机 Vercel token 为 limited，不能代做。
- 在 owner 操作并复测完成前：**合规状态 = P0 未闭环**；`当前全量覆盖` 的 12-25 口径已撤回，
  仅保留为历史实测。
- `pg_stat_activity` 是时间窗观测，不是长期监控；若采样失败，按 `unknown` 处理，不用 `/api/health`
  替代。建议复测至少两个独立请求窗口，并保留原始 SQL/时间戳。
- 2026-12-25 的 GUC 三线（事务内 `SET LOCAL ROLE corps_app`）与 2026-12-29 的 `db/rls-smoke.sh`
  10/10 PASS 仍证明**策略本身**在 `corps_app` 下生效；它们不能证明生产应用当前使用的是该角色。
