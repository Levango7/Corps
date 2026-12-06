# Runbook：生产 RLS 激活 / 回滚 / 验证

> 适用范围：corps 的引擎层租户隔离（PostgreSQL Row Level Security）。
> 状态：本文是**当前唯一**的 RLS 激活操作手册。相关文档：
> - 策略与信任模型：`docs/decisions/ADR-006-RLS激活机制与op信任模型.md`
> - 豁免登记表（哪 17 张表仍不在引擎层保护范围）：`docs/decisions/ADR-010-RLS豁免登记表.md`
> - 对外合规口径（唯一事实源）：`docs/security/COMPLIANCE-MAPPING-v0.md`
> - 部署形态（Vercel / Docker 双轨）：`docs/DEPLOY-VERCEL.md`、`docs/runbook-deploy.md`
>
> **一句话现状（2026-12-06，生产只读实测）**：生产 RLS 已激活（`rls_on=81 / rls_forced=81 / policies=272 / user_tables=100`），应用实际连接 `corps_app`（NOBYPASSRLS）；但生产 schema 停在 **2026-11-13 / 56 迁移**，缺当前仓库 11 张新表，尚未收敛到 **110 表 / 93 受保护 / 318 策略**。下一次维护窗口必须先 `prisma migrate deploy`，再重跑本文 §2 的幂等激活，posture 到 93/93/318 后才算当前全量覆盖。证据见 `docs/audit/RLS-PRODUCTION-POSTURE-2026-12-06.md`。

---

## 0. 为什么需要这份 runbook

2026-12-02 的评估复核确认了两件事实：

1. **激活通道此前在 serverless 形态下是断的。** `db/rls-activate.sql` 此前含 psql 元命令
   （`\gexec`）与 psql 变量（`:'app_password'`），只能由 `psql` 执行；而 Vercel/Neon 的
   serverless 部署没有 entrypoint、通常也没有 psql ⇒ 引擎层隔离在生产长期"未激活"，
   线上租户隔离实际只靠应用层的 `workspaceId` 过滤。
2. **这条断裂没有任何门禁看守。** `check_rls_coverage` / `check_rls_exemptions` 只解析表名与
   策略名，不看执行通道；哪天有人为图方便加回一行 `\gexec`，通道又断了且 CI 全绿。

修复与守护：

| 动作 | 落点 |
|---|---|
| 激活脚本改造成纯 SQL（无 psql 元命令/变量） | `db/rls-activate.sql` |
| 口令拆成独立一步（唯一含凭据的文件） | `db/rls-set-app-password.sql` |
| 回滚脚本（按库现状发现表，不维护表清单） | `db/rls-deactivate.sql` |
| 通道形态门禁 + 注入式自检 | `scripts/check_rls_activation.py`（CI `rls-coverage` job） |
| 引擎层冒烟（10 步断言，含 key_results） | `db/rls-smoke.sh` |

---

## 1. 激活前必须知道的三件事

1. **激活会改变运行时语义。** FORCE RLS 生效后，**未注入 `app.*` GUC 的查询会静默返回空集**
   （不是全集、不是报错）。历史缺陷形态见 `docs/DEPLOY-VERCEL.md`（订阅查不到 → 恒 400）。
   应用侧所有读写都应经 `runWithWorkspace` / `runWithAuthOp` / `withGuc`；
   裸 `prisma.*` 直连在加固模式下会"静默返空"。
2. **激活需要属主/超级用户连接。** `DATABASE_URL` 必须是能 `CREATE ROLE` / `ALTER TABLE` 的角色。
   应用自己的连接串不是。
3. **激活不是"打开一个开关"。** 它会改全库的表级安全属性 ⇒ 建议在**预发库先跑一遍**，
   用 §4 的验证脚本确认，再动生产。

---

## 2. 执行激活

### 2.1 通道 A：有 psql 的环境（Docker / K8s / 本机 / 一次性运维容器）

```bash
# ① 激活（纯 SQL，幂等）
psql "$DATABASE_OWNER_URL" -v ON_ERROR_STOP=1 -f db/rls-activate.sql

# ② 设置运行时角色口令（唯一含凭据的一步）
psql "$DATABASE_OWNER_URL" -v ON_ERROR_STOP=1 \
     -v app_password="$CORPS_APP_PASSWORD" -f db/rls-set-app-password.sql
```

### 2.2 通道 B：无 psql 的 serverless 环境（Vercel / Neon）

```bash
# ① 激活：同一份文件，改用 prisma db execute（Prisma 7 从 prisma.config.ts 读连接串）
cd web
DATABASE_URL="$DATABASE_OWNER_URL" npx prisma db execute --file ../db/rls-activate.sql

# ② 设置口令：在 Neon 控制台执行，或用一次性本地 psql 容器
#    ALTER ROLE corps_app WITH PASSWORD '<新口令>';
```

> Docker 自建形态不需要手工执行：`web/docker/entrypoint.sh` 在 `RLS_ACTIVATE=true` 时
> 已自动跑这两步（`web/docker/entrypoint.sh:28-54`）。

### 2.3 激活后：应用改用最小权限角色连接

```bash
# 应用连接串应指向 corps_app（NOBYPASSRLS），而不是属主
DATABASE_URL=postgresql://corps_app:${CORPS_APP_PASSWORD}@<host>:5432/<db>?schema=public
```

> 若继续用属主连接：FORCE RLS 会约束**表 owner**，但 **BYPASSRLS 角色（如 Neon `neondb_owner`，`rolbypassrls=true`）仍会绕过策略**；不能把“FORCE”当成 owner 旁路的完整封堵。生产 2026-12-06 已实测应用连接 `corps_app`（NOBYPASSRLS），符合要求。

---

## 3. 回滚

```bash
psql "$DATABASE_OWNER_URL" -v ON_ERROR_STOP=1 -f db/rls-deactivate.sql
```

**回滚 = 回到"未激活"状态，不是回到"安全"状态**：

- 会关闭本库所有已启用 RLS 的表（含 `temporary_grants`——它的 RLS 来自迁移
  `20260912000002`，本脚本一并处理；恢复需重跑 §2 的两步）；
- 回滚期间引擎层隔离失效，租户隔离只剩应用层过滤；
- 已写入的数据不做任何改动。

---

## 4. 验证（激活后必做）

### 4.1 引擎层冒烟（最强证据）

```bash
DATABASE_OWNER_URL="postgresql://postgres:***@host:5432/corps" \
CORPS_APP_PASSWORD="***" \
APP_DATABASE_URL="postgresql://corps_app:***@host:5432/corps" \
bash db/rls-smoke.sh
```

10 步断言，期望结尾输出 `✅ RLS 引擎级冒烟通过`。覆盖：无 WHERE 全表查询只见本租户 /
跨租户读不可见 / 跨租户写影响 0 行 / push_tokens 用户级隔离 / share_access_logs 工作区级
隔离（含孤儿 NULL 行不可见）/ **key_results 工作区级隔离（2026-12-02 新增）** /
未注入 GUC 时零可见。

### 4.2 直接查库读数（不依赖脚本）

```sql
-- 当前仓库静态期望：rls_on = 93、rls_forced = 93；以 scripts/check_rls_exemptions.py 当前输出为准。
-- 2026-12-06 生产实测：81 / 81 / 272（100 表，schema 停在 2026-11-13；迁移+重跑激活前低于当前静态值）。
SELECT count(*) FILTER (WHERE relrowsecurity)     AS rls_on,
       count(*) FILTER (WHERE relforcerowsecurity) AS rls_forced
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind = 'r';

-- 策略条数
SELECT count(*) FROM pg_policies WHERE schemaname = 'public';

-- 运行时角色形态（应为 NOSUPERUSER + NOBYPASSRLS）
SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'corps_app';
```

### 4.3 应用侧加固模式回归

以 `corps_app` 连接启动应用，跑集成测试（CI 的 `test-hardened` 腿同构）：

```bash
cd web
DATABASE_URL="postgresql://corps_app:***@host:5432/corps" \
JWT_ACCESS_SECRET=*** JWT_REFRESH_SECRET=*** BETTER_AUTH_SECRET=*** \
npx next dev -p 3000 &
TEST_BASE_URL=http://localhost:3000/api/v1 \
RLS_SMOKE_OWNER_URL="postgresql://postgres:***@host:5432/corps" \
RLS_SMOKE_APP_URL="postgresql://corps_app:***@host:5432/corps" \
npx vitest run tests/integration
```

关键用例：`tests/integration/rls-engine.test.ts`（引擎层断言，含 key_results）、
`tests/integration/cross-tenant-write-isolation.test.ts`（应用层跨租户写隔离）。

---

## 5. 常见故障与处置

| 症状 | 成因 | 处置 |
|---|---|---|
| 查询静默返回空集（不是报错） | 激活后该路径未注入 `app.*` GUC | 用 `runWithWorkspace` / `runWithAuthOp` 包裹该读写；查 `web/tests/unit/rls-bare-query-guard.test.ts` 的受保护模型清单 |
| `must be owner of table` | 连接串不是属主/超级用户 | 换 `DATABASE_OWNER_URL` 执行激活 |
| `role "corps_app" does not exist` | 激活脚本未跑（只有口令步骤跑了） | 先跑 `db/rls-activate.sql` |
| `permission denied for schema public` | 应用连接串指向未授权角色 | `GRANT USAGE ON SCHEMA public TO corps_app`（激活脚本已含，幂等重跑即可） |
| 应用报连接超时 / P2024 | 属主连接 + 多实例打满 `max_connections` | 用 `corps_app` + 连接池上限（`web/lib/db-pool.ts`） |
| Neon 上 `ALTER DEFAULT PRIVILEGES` 报权限错 | 旧版脚本写死 `FOR ROLE postgres` | 2026-12-02 已改为"跟随执行者角色"，升级脚本即可 |

---

## 6. 相关门禁（改动本方案必须同步）

| 门禁 | 守护什么 | 自检 |
|---|---|---|
| `scripts/check_rls_coverage.py` | 租户表三态齐备（ENABLE+FORCE+策略） | — |
| `scripts/check_rls_exemptions.py` | 豁免登记表只允许收缩（现 17 张） | `--self-test` |
| `scripts/check_rls_activation.py` | 激活脚本保持纯 SQL、口令与回滚独立成步、ENABLE/FORCE/策略三集合一致 | `--self-test` |
| `scripts/check_schema_migration_drift.py` | schema ↔ 已部署库漂移 | — |
| `web/tests/unit/rls-bare-query-guard.test.ts` | 裸 prisma 直连不碰受保护表 | — |

改动策略或表结构后，依次跑：

```bash
python scripts/check_rls_coverage.py
python scripts/check_rls_exemptions.py
python scripts/check_rls_activation.py
python scripts/check_zero_coverage_ratchet.py   # 需先跑 vitest --coverage
```
