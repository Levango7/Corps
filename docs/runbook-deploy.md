# corps 部署手册（Runbook）

> 基于仓库现状整理：`docker-compose.yml`（根目录，生产部署编排）、`web/Dockerfile`、
> `.github/workflows/ci.yml`、`db/schema.sql` 头部注释、`.env.example`。
> 更新日期：2026-08-31（v0.2.0 发版：镜像公开拉取、compose 内置 cron 调度容器）。

---

## 1. 前置条件

### 1.1 CI 产物（GHCR 镜像，2026-08-31 更新）

- CI 的 `docker-publish` job 在 push 到 `main` 或打 `v*` tag 时，通过 lint + audit +
  test + test-hardened + build 全部关卡后，把镜像发布到 GitHub Container Registry：
  `ghcr.io/<owner>/<repo>`，tag 含分支名（`main`）、语义化版本（`v*` tag，如
  `v0.2.0` → `:0.2.0` 与 `:0.2`）与 commit SHA（`sha-<hash>`）。
- 镜像已设为 **public**，生产服务器可匿名拉取：
  `docker pull ghcr.io/levango7/corps:0.2.0`。
  如需收回公开性，在 GitHub → Packages → corps → Package settings 调整可见性；
  私有镜像则需为服务器配置 GHCR read 权限 token。
- 生产环境不需要 CI 侧额外 secrets；服务器侧唯一前置是安装 Docker/
  Docker Compose 并配置 `.env`（§1.2）。

### 1.2 密钥与环境变量清单（源自 `.env.example` 与 `docker-compose.yml`）

| 变量 | 必填 | 用途 |
|---|---|---|
| `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` | 是 | 数据库初始化（compose 默认值仅为示例，生产必须覆盖） |
| `DATABASE_URL` | 是 | 应用连接串（加固模式为 `corps_app` 角色）；compose 内 host 为 service 名 `db` |
| `DATABASE_OWNER_URL` | 是 | 属主连接串，仅供容器启动时 migrate deploy + rls-activate.sql |
| `CORPS_APP_PASSWORD` | 是 | RLS 加固模式运行时角色 `corps_app` 密码（`openssl rand -hex 16`） |
| `JWT_ACCESS_SECRET` / `BETTER_AUTH_SECRET` | 是 | 认证签名密钥，`openssl rand -hex 32` |
| `NEXT_PUBLIC_APP_URL` | 是 | 应用对外 URL（生产改为实际域名） |
| `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` / `STRIPE_PRICE_ID` / `STRIPE_PRICE_ID_YEARLY` | 否 | Stripe（年付需 `STRIPE_PRICE_ID_YEARLY`） |
| `PAYMENT_PROVIDER` / `ALIPAY_*` / `WECHAT_*` | 否 | 国内支付通道（未配置时前端隐藏入口） |
| `CRON_SECRET` | 启用 cron 容器时必填 | 定时作业 Bearer 鉴权（compose `cron` 服务自动调度：due-reminders 每日、cleanup-uploads 每周一） |
| `CRON_TZ` | 否 | cron 调度时区，默认 UTC（北京时间填 `Asia/Shanghai`） |
| `CALENDAR_CRYPTO_KEY` | 启用日历时必填 | OAuth token AES-256-GCM 加密主密钥（`openssl rand -hex 32`）；生产缺失时启动即抛错（见 web/lib/crypto.ts） |
| `CALENDAR_STATE_SECRET` / `GOOGLE_*` / `OUTLOOK_*` | 否 | 日历集成 OAuth2（state 签名密钥缺省回退 JWT_ACCESS_SECRET；client 未配置时设置页隐藏连接入口） |
| `RESEND_API_KEY` / `EMAIL_FROM` | 否 | 邮件服务（Resend），`EMAIL_FROM` 为已验证发件域 |
| `CORS_ORIGINS` | 否 | 跨源白名单（逗号分隔精确 Origin） |

### 1.3 CI 流水线总览

push/PR 到 main 触发 lint + audit + test（PostgreSQL 18 service + migrate deploy +
vitest 集成）+ **test-hardened**（应用以 corps_app 最小权限角色连接 + FORCE RLS
激活后的端到端回归，与生产加固模式同构）+ build；`docker-publish` 仅在 push
（main / v* tag）且上述全部通过后发布镜像到 GHCR。

---

## 2. 构建与镜像产出

构建上下文为 `./web`（根目录 compose 的 `app.build` 配置），多阶段 Dockerfile：

1. **deps 阶段**：`node:22-alpine`，corepack 启用 pnpm，仅复制
   `package.json` + `pnpm-lock.yaml` + `prisma/`，
   `pnpm install --frozen-lockfile --ignore-scripts`（跳过 pnpm 11 默认拦截的构建脚本），
   再 `npx prisma generate` 生成客户端。
2. **builder 阶段**：复制源码后直接调用 `npx next build`（绕过依赖仓库根
   `design/design-tokens.css` 的 prebuild 钩子——**部署脚本需先把
   `../design/design-tokens.css` 同步进构建上下文的 `app/design-tokens.css`**）；
   随后手动复制 Prisma 引擎与 client 产物到 `.next/standalone`。
3. **runner 阶段**：全局安装 `prisma@6.15.0`（供启动时迁移），非 root 用户 `nextjs`
   运行 standalone 产物；入口为 `docker/entrypoint.sh`：
   先 `prisma migrate deploy`（幂等，失败即退出），再 `node server.js`。
   内置 HEALTHCHECK 访问 `/api/health`。

本地等价构建：

```bash
docker build -t corps-web:<tag> ./web
```

CI 的 `docker-publish` job 使用同样的 `./web` 构建上下文产出镜像并推送到
GHCR（tag = 分支名 / 语义化版本 / commit SHA，见 §1.1）。

---

## 3. 部署步骤

```bash
# 1. 准备 .env（cp .env.example .env），填入真实密钥（见 §1.2；勿用示例密码）
# 2. 拉取 CI 发布的镜像（或在服务器上本地构建 docker build -t corps-web:<tag> ./web）
docker pull ghcr.io/<owner>/<repo>:main   # 或 :<version> / :sha-<hash>

# 3. 启动/更新编排（根目录 docker-compose.yml 会以镜像运行；如需固定 CI 镜像，
#    把 compose 中 app.build 替换为 image: ghcr.io/<owner>/<repo>:<tag>）
docker compose up -d --build

# 4. 数据库迁移
#    容器 entrypoint 已自动执行 prisma migrate deploy；如需手动执行：
#    docker exec -it corps-app prisma migrate deploy --schema=/app/prisma/schema.prisma

# 5. RLS 生产加固：compose 默认 RLS_ACTIVATE=true，entrypoint 自动执行
#    db/rls-activate.sql（角色/FORCE/策略，含 v2 扩面表）；手动激活见 §7.2

# 6. 健康验证
curl -sf http://<host>:3000/api/health
```

### 3.1 cron 调度容器（2026-08-31 新增）

compose 编排内置 `cron` 服务（`corps-cron` 容器），复用 app 镜像以
busybox crond 运行调度（无需外部 crontab）：

- **计划**：due-reminders 每天 `01:00`（CRON_TZ 时区，默认 UTC=北京时间 09:00）、
  cleanup-uploads 每周一 `04:00`；通过内网 `http://app:3000/api/cron/*` 调用，
  Bearer 鉴权用 `CRON_SECRET`。
- **启动顺序**：`depends_on: app(service_healthy)`——app 健康后 cron 才启动，
  避免启动期空调用。
- **前置**：`.env` 中必须设置 `CRON_SECRET`（未设置时 cron 容器启动即报错退出，
  app 的 cron 路由也拒绝服务）；时区按需设 `CRON_TZ=Asia/Shanghai`。
- **日志**：`docker logs corps-cron`（crond notice 级 + 每次调用的 HTTP 响应尾行）。

```bash
# 只重启调度容器（app 不动）
docker compose up -d cron
```

---

## 3.2 发版流程（tag → CI → GHCR）

1. 更新 `web/package.json` version 与 `CHANGELOG.md`（Keep a Changelog 惯例），
   提交 push 到 main，等 CI 全绿。
2. 打 annotated tag 并推送：

   ```bash
   git tag -a v0.2.0 -m "v0.2.0：双语 i18n / 国内支付 / 筛选视图 / 账户删除 / 安全收口"
   git push origin v0.2.0
   ```

3. tag push 触发全量 CI（lint/audit/test/test-hardened/build/e2e），全绿后
   `docker-publish` 向 GHCR 发布三个 tag：`:0.2.0`、`:0.2`、`:sha-<hash>`。
   **注意**：ci.yml 的 `on.push.tags: ["v*"]` 是 tag 触发的前提（v0.2.0 时修复，
   此前缺声明导致打 tag 后 CI 静默不跑）。
4. 生产升级到该版本：

   ```bash
   docker pull ghcr.io/levango7/corps:0.2.0
   # compose 中 app.image 指向该 tag 后：
   docker compose up -d
   ```

### 3.3 可选 Nexusloom AI 交付运行时

`docker-compose.yml` 用 `ai-delivery` profile 定义 `nexusloom-admin` 与
`nexusloom-worker`。**不传 profile 时默认服务集不变**，不会启动 sidecar；启用后 Corps
通过 `http://nexusloom-admin:8910` 访问它，并等待 Admin API 健康后才启动。条件依赖使用
Compose 2.20+ 的 `required: false`；生产 overlay 本身已要求 2.24+。

#### 启用

1. 先从 Nexusloom 源码检出构建基础镜像（标签必须与 `.env` 的
   `NEXUSLOOM_BASE_IMAGE` 一致）：

   ```bash
   docker build -t nexusloom:staging /path/to/nexusloom
   ```

2. 在 `.env` 设置强随机 `NEXUSLOOM_API_KEY`（`openssl rand -hex 32`），按需填写
   `BOCHA_API_KEY` / `TAVILY_API_KEY` / `SERPER_API_KEY` / `METASO_API_KEY` 与 LLM
   供应商变量。**不要提交 `.env`。**

3. 启动：

   ```bash
   docker compose --profile ai-delivery up -d --build
   docker compose --profile ai-delivery ps
   ```

   `NEXUSLOOM_API_KEY` 为空时两个 sidecar 容器都会启动失败；Admin API 不映射宿主机
   端口，只允许 Corps 在同一 Docker 网络内访问。使用生产 overlay 时：

   ```bash
   docker compose -f docker-compose.yml -f deploy/docker-compose.prod.yml \
     --profile ai-delivery up -d --build
   ```

#### 日志与健康检查

```bash
docker compose --profile ai-delivery logs --tail=200 nexusloom-admin
docker compose --profile ai-delivery logs --tail=200 nexusloom-worker
docker compose --profile ai-delivery exec nexusloom-admin \
  python -c "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8910/health', timeout=3).read().decode())"
docker compose --profile ai-delivery exec nexusloom-worker sh -c 'kill -0 1'
```

Admin API 的 `/health` 免鉴权；任务与下载接口需要 `Authorization: Bearer`。
应用侧地址可用 `NEXUSLOOM_URL` 覆盖，但客户端只接受回环、私网或 compose 服务名
`nexusloom-admin`；Vercel 等公网 Serverless 形态须同时设置
`NEXUSLOOM_DEPLOYMENT_MODE=public` 并使用 `https://` sidecar 地址。部署形态矩阵、
密钥轮换与配置自检见
[docs/nexusloom-environment-contract.md](nexusloom-environment-contract.md)。

#### 停用与删除

停用 sidecar 但保留 Corps 和全部数据卷：

```bash
docker compose --profile ai-delivery stop nexusloom-admin nexusloom-worker
```

连同 sidecar 容器一起删除（**不加 `-v`，不删数据卷**）：

```bash
docker compose --profile ai-delivery rm -f nexusloom-admin nexusloom-worker
```

#### 备份与恢复

状态库、任务队列、版本、产物、日志、checkpoint 与 SafeWriter 备份分别落在
`<compose-project>-nexusloom-{state,versions,output,logs,checkpoints,backups}` 六个命名卷。
生产 overlay 的项目名是 `corps`；自部署时项目名默认取仓库目录名，可用
`COMPOSE_PROJECT_NAME` 固定。`docker compose down` 不删卷；**`docker compose down -v`
会删除这些卷，不要在日常停服时使用。**

SQLite 使用 WAL，备份前先停两个 sidecar 容器，避免拷到半状态。以下以生产项目名
`corps` 为例；自部署先把 `P` 改成实际 Compose 项目名：

```bash
docker compose --profile ai-delivery stop nexusloom-admin nexusloom-worker
P=corps
mkdir -p backups
docker run --rm \
  -v "${P}-nexusloom-state:/state" \
  -v "${P}-nexusloom-versions:/versions" \
  -v "${P}-nexusloom-output:/output" \
  -v "${P}-nexusloom-logs:/logs" \
  -v "${P}-nexusloom-checkpoints:/checkpoints" \
  -v "${P}-nexusloom-backups:/backups" \
  -v "$PWD/backups:/backup" alpine:3.21 \
  sh -c 'tar czf "/backup/nexusloom-$(date +%Y%m%d-%H%M%S).tgz" -C / state versions output logs checkpoints backups'
```

恢复会覆盖对应卷，先确认备份完整并停掉 sidecar：

```bash
docker compose --profile ai-delivery stop nexusloom-admin nexusloom-worker
P=corps
docker run --rm \
  -v "${P}-nexusloom-state:/state" \
  -v "${P}-nexusloom-versions:/versions" \
  -v "${P}-nexusloom-output:/output" \
  -v "${P}-nexusloom-logs:/logs" \
  -v "${P}-nexusloom-checkpoints:/checkpoints" \
  -v "${P}-nexusloom-backups:/backups" \
  -v "$PWD/backups:/backup:ro" alpine:3.21 \
  sh -c 'find /state /versions /output /logs /checkpoints /backups -mindepth 1 -delete && tar xzf /backup/nexusloom-<timestamp>.tgz -C /'
docker compose --profile ai-delivery up -d nexusloom-admin nexusloom-worker
```

---

## 4. 回滚流程

依据 SPEC §10 可回滚要求："每次部署可一键回滚；DB migration 必须可逆（down migration）"。

### 4.1 应用回滚（镜像 tag 回退）

```bash
# 回退到上一个已验证的镜像 tag（CI 同时以 commit SHA 打 tag）
# 在 docker-compose.yml 中把 app 的 image 指回旧 tag（或修改 .env 中的镜像变量）：
#   image: ghcr.io/<owner>/<repo>:sha-<prev-commit>
docker compose up -d
```

### 4.2 数据库回滚（注意：Prisma migrate 不自动回滚）

- 容器入口每次启动只做**前滚**（`prisma migrate deploy`），回退旧镜像**不会**自动
  还原数据库 schema。
- 因此每个上线迁移必须预先准备可逆方案，二选一：
  1. 提前编写并在演练环境验证过的 down 迁移 SQL，回滚时手动执行
     （可用 `npx prisma migrate resolve --rolled-back <migration>` 校正迁移账本）；
  2. 迁移执行前完成数据库备份（如 `pg_dump`），回滚时从备份恢复。
- 回滚后务必再次 `curl /api/health` 并抽查核心接口（注册/看板/计费状态）。

---

## 4.5 备份与恢复

### 备份机制：backup 容器（2026-10-13 起，取代 crontab）

备份由 compose 的 `backup` 服务承担（`docker-compose.yml` 的 `backup`，入口
`db/backup.sh`），**不需要也不应该再配 crontab**：

- **机制**：`restart: unless-stopped`，"先备后睡"——启动即备一次，然后睡
  `BACKUP_INTERVAL_SECONDS`（默认 86400s）再备；
- **产出**：`corps-YYYYMMDD-HHMMSS.dump`，`pg_dump --format=custom`（与
  `deploy.sh` 上线前还原点同格式，**整包只有一种格式、一条恢复路径**）；
- **落点**：`${BACKUP_DIR}`（prod overlay 把 `/backups` 重新绑定到宿主目录，
  见 `deploy/docker-compose.prod.yml` 的 backup 段）；
- **轮转**：`BACKUP_RETENTION_DAYS`（默认 7 天）之前的自动清理。

变量名以 `db/backup.sh` 与 `deploy/.env.prod.example` 为准。

> ⚠️ **已删除**：`scripts/backup-db.sh`（crontab + `pg_dumpall | gzip`，
> 产 `corps_*.sql.gz`，读 `RETENTION_DAYS`）已于 2026-10-24 摘除。它当时
> 已零接线（compose 里没有任何服务引用它，唯一引用只剩这份文档），留着只会
> 让人以为还有两条备份路径。它产出的 `.sql.gz` **从来就不支持恢复**（灌库命令
> 用的是 `psql --force` 这个非法选项；且 `pg_dumpall` 产物含 `\connect <生产库>`，
> 修好参数会写进生产库）。**见到这类遗留文件只当垃圾清理，不要拿它恢复**——
> 恢复只走 `restore.sh`。

### 恢复步骤

```bash
# ① 列备份 + 逐个验完整性
bash deploy/scripts/restore.sh --list

# ② 挑最新一份做 dry-run（只恢复临时库，生产库零接触）
bash deploy/scripts/restore.sh --dry-run "${BACKUP_DIR}/corps-<ts>.dump"
```

真恢复必须显式 `--force`（会要求输入 `RESTORE` 二次确认，并先用 `pg_dump --format=custom` 自动备份当前生产库）。

### RPO 声明

逻辑备份（pg_dump），非 WAL 连续归档。RPO ≈ 备份间隔（默认 24 小时），不保证零数据丢失。

### 4.5.1 Staging 的 sidecar 同栈备份

文档交付 Staging 使用 `deploy/docker-compose.staging.yml` 与 `deploy/.env.staging`，
不要拿生产 `.env.prod` 混用。完整执行口径见 `deploy/README.md` §12；启动、冒烟、备份与
恢复只允许走同目录的 `staging-*.sh`，不要手工拼另一组 compose 参数。

与生产数据库备份不同，这条链还必须保护 NexusLoom 的任务/审批/成本 SQLite（含 WAL）、
checkpoint、输出文件、日志与版本。它们统一固定在 `${NEXUSLOOM_DATA_DIR}`；Admin API 与
独立 worker 共用该目录，两个进程都必须在运行。LiveKit 仅 `--profile livekit` 时启用。

```bash
bash deploy/scripts/staging-up.sh
bash deploy/scripts/staging-smoke.sh
bash deploy/scripts/staging-backup.sh
bash deploy/scripts/staging-restore.sh <备份.dump>          # 临时库 dry-run
printf 'RESTORE\n' | bash deploy/scripts/staging-restore.sh <备份.dump> --force
```

备份会短暂停止 app/cron，并 `pause` 两个 sidecar 进程（不能 `stop`，否则待审任务会被
取消）。dump 与 sidecar tar 按同一时间戳同名配对；缺配对归档必须在任何覆盖前失败。
恢复验收不能停在 `/api/health`：还要核对持久待审可批准续跑、历史交付可下载，以及
恢复后能新建并完成交付任务。

---

## 5. 安全事项（2026-08-24 泄密轮换要求）

2026-08-24 发现示例密码 `cde5c8ed4f42f7bf880d0e46` 曾随 `.env.example` 与
`docker-compose.yml` 的默认值提交进版本库。处理要求：

- **所有环境必须轮换以下全部密钥**，任何环境不得继续使用版本库中出现过的值或
  示例占位值：
  - `POSTGRES_PASSWORD`
  - `JWT_ACCESS_SECRET`
  - `BETTER_AUTH_SECRET`
  - 如使用 RLS 加固模式，一并轮换 `CORPS_APP_PASSWORD`
- 生成方式：`openssl rand -hex 32`；密钥仅经 GitHub secrets / 部署平台环境变量注入，
  禁止写入任何入库文件。
- `db/schema.sql` 中 `app_migrator` / `corps_app` 角色的 `CHANGE_ME_*` 占位密码同理，
  创建角色时必须替换。

---

## 6. PostgreSQL 16 → 18 升级注意事项

根目录 `docker-compose.yml` 的 `db` 服务已于 2026-08-24 升级为 `postgres:18-alpine`
（与 CI service 容器、SPEC 宣称版本对齐）。既有数据卷 `corps-postgres-data` 为
PG16 数据目录格式，PostgreSQL 主版本的数据目录不兼容，**不能原地升级**：

- 升级 compose 镜像到 `postgres:18-alpine` 前，必须先删除旧 PG16 数据卷重建：
  ```bash
  docker compose down -v   # 删除 corps-postgres-data 卷（连同其中 PG16 数据）
  docker compose up -d db
  ```
- ⚠️ **PG18 镜像挂载点变更**：官方 `postgres:18` 镜像要求数据卷挂载到
  `/var/lib/postgresql`（数据存放于其下的主版本子目录），不能再沿用 PG16 的
  `/var/lib/postgresql/data` 挂载方式——两个 compose 文件均已按新约定修改；
  若从旧卷迁移，需先 `pg_dump` 导出、以新挂载点重建后再导入。
- ⚠️ 仅限开发环境数据：`down -v` 会**永久删除**卷内全部数据。若需保留数据，
  应先 `pg_dump` 导出、升级后再导入，或使用 `pg_upgrade` 流程（生产环境不适用
  本节简化做法）。
- 参考：CI 的 test job 已经运行在 PostgreSQL 18 服务容器上，应用侧兼容性已有回归覆盖。

---

## 7. 生产加固必选步骤

部署到生产环境前，以下步骤**必须全部完成**（非可选）：

### 7.1 密钥轮换

所有密钥必须在首次部署前生成全新值（见 §5 泄密轮换要求）。

### 7.2 RLS 激活

```bash
# entrypoint.sh 在 RLS_ACTIVATE=true 时自动执行，手动激活（两步）：
docker exec -i corps-db psql -U postgres -d corps \
  -f /path/to/db/rls-activate.sql
docker exec -i corps-db psql -U postgres -d corps \
  -v app_password="$CORPS_APP_PASSWORD" \
  -f /path/to/db/rls-set-app-password.sql
```

> 2026-12-02：激活脚本已纯 SQL 化，serverless 形态可改用
> `prisma db execute --file db/rls-activate.sql`；完整流程、验证与回滚见
> `docs/runbook-rls-activation.md`。

验证：
```bash
# 确认 RLS 已启用
docker exec corps-db psql -U postgres -d corps -c \
  "SELECT tablename, relrowsecurity FROM pg_class c
   JOIN pg_tables t ON c.relname = t.tablename
   WHERE t.schemaname='public' AND relrowsecurity=true;"
```

### 7.3 HSTS 边缘确认

middleware.ts 已在非 localhost 环境自动注入 `Strict-Transport-Security` 头。确认反向代理（Nginx/Cloudflare）未覆盖此头。

### 7.4 CSP nonce 验证

```bash
curl -sI https://your-domain.com/ | grep -i content-security-policy
# 应包含 nonce-xxxxx
```

### 7.5 备份落地核验

备份由 `backup` 容器承担，**无需 crontab**。核它有没有真的在产：

```bash
# 容器在跑且 restart 策略正确
docker inspect --format '{{.State.Status}} {{.HostConfig.RestartPolicy.Name}}' corps-backup

# 落点有现行格式的 .dump，且最新一份是新的
ls -lht "${BACKUP_DIR}" | head -5

# 逐个验归档完整性（.dump 走 pg_restore --list）
bash deploy/scripts/restore.sh --list
```

见 §4.5。**不要配 crontab 做备份**——备份由 `backup` 容器承担；旧的
`scripts/backup-db.sh` 已删除，其产物 `corps_*.sql.gz` 不支持恢复。

### 7.6 反向代理与 HTTPS 前置要求（审计 2026-08-29）

限流器（`web/lib/rate-limit.ts`）采用"可信对端"模型还原客户端 IP：
- socket 对端为公网地址 → 直接采信 socket 地址，忽略一切代理头；
- socket 对端为私网/容器网桥 → 采信 `X-Forwarded-For` **尾段** 与 `X-Real-Ip`。

**生产必须满足（否则限流键可被伪造头绕过）：**
1. 所有流量经可信反向代理入口（客户端不可绕过代理直连应用）；
2. 反代将客户端真实 IP **append 到 X-Forwarded-For 尾部**（而非覆写整串）；
3. 强制覆写 `X-Real-Ip`（剥离客户端传入值）。

Nginx 参考：

```nginx
proxy_set_header X-Real-IP $remote_addr;
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
```

同时：`NEXT_PUBLIC_APP_URL` 生产必须为 `https://` 地址（middleware 的 HSTS 与 secure cookie 均依赖 HTTPS 前置）。compose 默认 `3000:3000` 为全网卡暴露，上线前应收敛为 `127.0.0.1:3000:3000` 仅由反代访问。

### 7.7 IM 附件存储（uploads 持久卷）

- `docker-compose.yml` 的 app 服务挂载命名卷 `uploads_data`（`corps-uploads-data`）到 `/app/uploads`。
- **不要移除该挂载**：重建容器若不挂卷，`uploads/` 落到容器可写层，重启即清空，而 DB 中的 `message_attachments` 记录仍指向这些文件 → 下载 404。
- 备份：`docker run --rm -v corps-uploads-data:/data -v /opt/corps/backups:/backup alpine tar czf /backup/uploads-$(date +%Y%m%d).tgz -C /data .`
- 升级路径：对象存储（S3/OSS）签名 URL 重定向，见 `app/api/uploads/[...path]/route.ts` 头注释。
- **卷属主必须是 uid 1001（nextjs）**：应用以非 root 运行，写不进 `/app/uploads` 时 IM 附件上传
  **每个请求都 500**，而健康检查照样 healthy、其它功能照常（症状容易被误判成"上传偶发失败"）。
  - 新部署无需处理：镜像已在 `USER nextjs` 之前 `mkdir -p /app/uploads && chown -R nextjs:nodejs`
    （`0f780699`）；挂空命名卷时 Docker 会把这份属主带进卷，本机实测可写。
  - **存量部署要一次性修**：早先建的卷（如 2026-08-31 那个 `corps-uploads-data`，实测
    `drwxr-xr-x root root`）换镜像也不会自动纠正，需宿主侧执行一次
    `docker run --rm -v corps-uploads-data:/v alpine chown -R 1001:1001 /v`
  - 自查：`docker exec corps-app sh -c 'ls -ld /app/uploads; touch /app/uploads/.p && echo WRITABLE'`；
    启动时 `entrypoint.sh` 也会探测，不可写就打
    `[entrypoint] 错误：/app/uploads 对当前用户（uid 1001）不可写`（不阻断启动，避免整机崩溃循环）。

### 7.8 附件孤儿文件清理

未发送消息的附件（上传后未 send）不会被下载端点服务（无 `message_attachments` 记录 → 404），但仍占用磁盘。运维侧定期清理（示例：清理 90 天前的文件，执行前先人工比对 DB 记录）：

```bash
find /opt/corps/uploads -type f -mtime +90 -delete
```

> 注意：`/opt/corps/uploads` 为卷挂载点示例，实际路径以 `docker volume inspect corps-uploads-data` 为准。
---

## 8. 监控与可观测性

### 8.1 健康检查端点

- **端点**：`GET /api/health`
- **行为**：执行 `SELECT 1` 探测数据库（2s 超时），返回 `{ code: 200, data: { status: "ok", db: "up", uptimeSec } }`
- **Docker**：Dockerfile 已配置 `HEALTHCHECK`（15s 间隔、5s 超时、40s 启动宽限）
- **CI**：集成测试启动等待循环依赖此端点判断服务就绪

### 8.2 Prometheus 指标端点

- **端点**：`GET /api/metrics`
- **格式**：Prometheus exposition format（`text/plain; version=0.0.4`）
- **指标**：
  - `corps_uptime_seconds` — 进程运行时间
  - `corps_memory_rss_bytes` — RSS 内存使用
  - `corps_memory_heap_used_bytes` / `corps_memory_heap_total_bytes` — 堆内存
  - `corps_memory_external_bytes` — 外部内存
  - `corps_node_version{version="..."}` — Node.js 版本（info metric）
  - `corps_process_pid` — 进程 ID
- **安全**：默认不要求认证（Prometheus scraper 无 cookie），生产环境应通过网络层（防火墙/ingress）限制访问；如需端点级控制，设置 `METRICS_TOKEN` 后即要求 `Authorization: Bearer <token>`，未携带/错误返回 401
- **Prometheus scrape 配置示例**：
  ```yaml
  scrape_configs:
    - job_name: 'corps'
      scrape_interval: 15s
      static_configs:
        - targets: ['localhost:3000']
      metrics_path: /api/metrics
      # 配置了 METRICS_TOKEN 时启用（值与 .env 一致）；未配置则删除这两行
      authorization:
        type: Bearer
        credentials: '<METRICS_TOKEN 值>'
  ```

### 8.3 结构化日志

- **工具**：`web/lib/logger.ts`（零依赖，生产 JSON 格式，开发可读格式）
- **日志级别**：`debug` / `info` / `warn` / `error` / `fatal`，通过 `LOG_LEVEL` 环境变量控制
- **请求 ID**：`generateRequestId()` 生成 UUID，用于关联同一请求的多条日志
- **生产格式**（单行 JSON，便于 ELK/Loki/Datadog 聚合）：
  ```json
  {"ts":"2026-09-17T01:50:00.000Z","level":"info","msg":"用户登录","reqId":"a1b2c3d4-...","ctx":{"userId":"u123"}}
  ```
- **开发格式**（可读）：
  ```
  [2026-09-17T01:50:00.000Z] INFO [a1b2c3d4] 用户登录 {"userId":"u123"}
  ```

### 8.4 环境变量验证

- **工具**：`web/lib/env.ts`（Zod schema 启动时校验）
- **行为**：缺失必需变量时 fail-fast 并列出所有缺失项，避免运行时静默降级
- **必需变量**：`DATABASE_URL`、`JWT_ACCESS_SECRET`（≥32 字符）、`JWT_REFRESH_SECRET`（≥32 字符）、`BETTER_AUTH_SECRET`（≥32 字符）、`NEXT_PUBLIC_APP_URL`
- **可选变量**：`DEEPSEEK_API_KEY`、`STRIPE_SECRET_KEY`、`STRIPE_WEBHOOK_SECRET`、`REDIS_URL`、`LOG_LEVEL`、`RATE_LIMIT_DISABLED`
- **测试环境**：跳过验证（`NODE_ENV=test` 时返回 `process.env as Env`）

### 8.5 优雅关闭

- **工具**：`web/lib/shutdown.ts`（SIGTERM/SIGINT 信号处理）
- **清理步骤**：收到信号 → 停止接受新请求 → 关闭 Prisma 连接池（最多 10s）→ 退出进程
- **使用场景**：Docker stop/compose down（SIGTERM）、K8s pod termination（SIGTERM，30s grace period）、PM2 reload（SIGINT）
- **启用方式**：在 Next.js standalone server 入口调用 `setupGracefulShutdown()`
- **未捕获异常**：`uncaughtException` / `unhandledRejection` 记录后以退出码 1 退出

---

## 9. 上线前检查清单（2026-10-04 补）

> 以下每一项都对应一次**实测踩过的坑**，不是理论风险。

### 9.1 部署前：跑前置检查

```bash
python scripts/preflight.py
```

它会一次查出两类问题：

| 检查 | 不修的后果 |
|---|---|
| compose 的 `${VAR:?}` 必填项在 `.env` 中缺失 | `docker compose up -d` **直接报错退出**（实测：LiveKit 凭据缺失导致整条部署路径断裂） |
| `NEXT_PUBLIC_APP_URL` 端口 ≠ `APP_PORT` | 应用能起来，但**邀请链接 / 邮件 CTA / 支付回调全部指向错误地址**，且不报任何错 |

配套 CI 门禁：`scripts/check_compose_env_sync.py`（已在 lint job 中）确保
compose 新增必填变量时 `.env.example` 同步更新，防止"CI 全绿但新人按文档部署必失败"。

### 9.2 HTTPS 是硬性要求（不是优化项）

会话 cookie 名为 `__Secure-better-auth.session_token`，带 `Secure` 属性，
**浏览器只在 HTTPS 下发送它**。以 HTTP 直接暴露的后果是：
用户登录成功 → 跳转后立刻掉线 → 所有后续请求 401。

这个问题**在本地测不出来**（localhost 有安全上下文例外），只在生产暴露。
因此对外服务必须先有 HTTPS 反代：

- Caddy（自动证书）：`docs/deploy/Caddyfile.example`
- Nginx：`docs/deploy/nginx.conf.example`
- compose 已把 app 收敛到 `127.0.0.1:${APP_PORT}:3000`，不经过反代无法从外部访问

### 9.3 数据安全：确认备份在跑

```bash
docker compose up -d backup          # 启动备份服务（独立容器）
docker logs corps-backup             # 应看到「成功：corps-<时间戳>.dump」
```

- 默认每日一次、保留 7 天，可用 `BACKUP_INTERVAL_SECONDS` / `BACKUP_RETENTION_DAYS` 调整
- **恢复演练**（务必在正式使用前做一次，否则备份不可信）：
  ```bash
  docker compose exec backup sh
  /db/restore.sh /backups/corps-<时间戳>.dump          # dry-run 校验
  /db/restore.sh /backups/corps-<时间戳>.dump --yes    # 真正恢复
  ```

### 9.4 监控：不配置等于没有监控

```bash
gh variable set SMOKE_TARGET_URL --body https://你的域名
```

未配置时 `.github/workflows/smoke.yml` 的 job 会被跳过（`.github/workflows/smoke.yml:23`），
**不会报红**——即"以为有监控、实际没有"。配置后每 15 分钟探测一次
`/api/health`，检查 HTTP 200 且 `db=up`。

### 9.5 实例清洁度（试用/演示前）

```bash
./scripts/reset-demo-db.sh          # dry-run
./scripts/reset-demo-db.sh --yes    # 重置为干净演示实例
```

清掉历次测试残留的账号与工作区，只保留演示数据
（demo 工作区：10 任务 / 3 子任务 / 1 阻塞 / 2 决策 / 2 文档 / 2 评论）。
演示账号见脚本输出。

### 9.6 上线后立即做

1. `WRITE_POLICY_MODE=shadow` 跑一轮真实流量，确认 `[write-policy] shadow-deny`
   日志无意外误杀，再切 `enforce`（见 ADR-011）
2. 用演示账号走一遍：注册 → 建工作区 → 邀请成员 → 建任务 → 写决策 → 导出 PDF
3. 确认邀请邮件真实到达（需先配 `RESEND_API_KEY` + 已验证域名的 `EMAIL_FROM`；
   未配置时邀请链接需手工复制给对方）
