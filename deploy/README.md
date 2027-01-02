# corps 生产部署包

> 目标：拿到一台干净 VPS 后 30 分钟内跑起来，且**出事能一键回退**。
> 交付版本：`v0.10.1`（本目录随该 tag 交付）。`deploy/VERSION` 入库时保持为空，
> 它是「本机尚未部署」的标记，由 `deploy.sh` 在部署时写入实际版本 —— 不要预置版本号。
> 首次部署日期：待填。部署人：待填。目标环境：客户侧环境（规格待客户确认）。
>
> 与 `docs/runbook-deploy.md` 的关系：runbook 是**知识**（为什么这么配、有什么坑），
> 本目录是**执行**（可运行的脚本与配置）。两者必须一致；改本目录的部署行为时
> 同步改 runbook，反之亦然。

---

## 0. 三十秒版本

```bash
git clone --depth 1 git@github.com:Levango7/Corps.git /opt/corps && cd /opt/corps
cp deploy/.env.prod.example deploy/.env.prod
$EDITOR deploy/.env.prod          # 填密钥、域名、镜像 tag —— 见 §2
bash deploy/scripts/preflight.sh  # 不通过就别往下走
bash deploy/scripts/deploy.sh     # 自己读 .env.prod；首装自动完整起栈
```

`preflight.sh` 会拦下所有"一定会炸"的配置。**它失败是正常的**，逐条修完再跑。

`deploy.sh` 自己判断这是首装还是升级（判据：`deploy/VERSION` 为空**且** `corps-db`
没在跑；历史占位值 `0.0.0-unset` 与空文件同等视为「未部署」），不需要传参数：

| | 首装 | 升级 |
|---|---|---|
| 第 3 步 上线前备份 | **跳过**（没有 schema 可备） | `pg_dump` 落一个 `corps_predeploy_*.dump` |
| 第 5 步 起容器 | 完整 `up -d` 拉起全部服务 | `up -d --no-deps app`，不碰 db/redis |
| 失败时 | 没有旧版本可回滚，需人工介入 | 自动回滚到上一个 tag |

库不在、又不算首装时（`deploy/VERSION` 有值但 `corps-db` 没跑），`deploy.sh`
会直接拒绝上线——没有 schema 可备，上线等于放弃唯一的还原点。

---

## 1. 30 分钟分解

| 步骤 | 动作 | 预算 |
|---|---|---|
| §2 | 装 Docker + Compose v2.24+ | 5 min |
| §3 | 配 `.env.prod`（密钥 + 域名 + tag） | 10 min |
| §4 | 放通安全组 80/443 | 2 min |
| §5 | `preflight.sh` 跑到绿 | 3 min |
| §6 | `deploy.sh` 起服务（含备份链路自检输出） | 5 min |
| §7 | 复核备份自检 + 首跑一次 `restore.sh --dry-run` | 5 min |

超出预算的常见原因：域名 ICP 备案没完成（见 §5.1）。

---

## 2. 前置：Docker 与 Compose

```bash
# Ubuntu 22.04+ 官方脚本
curl -fsSL https://get.docker.com | sh
systemctl enable --now docker

# 必须 >= v2.24：prod overlay 用 !reset 删除 db/app 的 ports 与 app 的 build 段。
# 更低版本会静默忽略这两个标签——overlay 看着生效了，db 端口其实还开着。
docker compose version
```

GHCR 在国内访问不稳定，先配镜像加速（否则 `deploy.sh` 第 4 步会卡住）：

```bash
# /etc/docker/daemon.json
{
  "registry-mirrors": ["https://docker.m.daocloud.io"]
}
sudo systemctl restart docker

# GHCR 单独配代理（registry-mirrors 对 ghcr.io 无效）：
# 在 /etc/docker/daemon.json 加 insecure-registries；断网/离线交付走下方 local 模式。
docker pull ghcr.io/levango7/corps:0.2.0   # 验证能拉通再往下
```

## 2.1 离线镜像交付（local 模式）

断网/内网环境用 `IMAGE_SOURCE=local`：脚本不执行 `corpse_compose pull app`，只校验本地已加载的
`ghcr.io/levango7/corps:${CORPS_IMAGE_TAG}`。配套离线包由 CI 侧 PR #457 产出；
**该 PR 尚未合入前此路径不可用**，不要拿手工 tar 冒充交付包。

在 `.env.prod` 中设置：

```bash
IMAGE_SOURCE=local
OFFLINE_BUNDLE_DIR=/opt/corps/offline/corps-offline-0.2.0
CORPS_IMAGE_TAG=0.2.0
```

顺序固定（装载必须人工显式执行，脚本不会自动 `docker load`）：

```bash
# 1) 完整性校验（deploy.sh 也会再校验一次）
(cd "${OFFLINE_BUNDLE_DIR}" && sha256sum -c SHA256SUMS)

# 2) 显式装载镜像
docker load -i "${OFFLINE_BUNDLE_DIR}/images/corps-app-cron-${CORPS_IMAGE_TAG}.tar"

# 3) 再跑 preflight → deploy
bash deploy/scripts/preflight.sh
bash deploy/scripts/deploy.sh

# 回滚同样不 pull；目标 tag 必须来自保留的离线包版本
# local 回滚不跑 manifest/SHA256SUMS 校验，操作者需自行确认 tar 来源与 tag
bash deploy/scripts/rollback.sh <上一版本tag>
```

红线：`CORPS_IMAGE_TAG` 不得为 `latest`；只接受 `ghcr.io/levango7/corps:<non-latest-tag>`，
app/cron 必须同 tag；`SHA256SUMS`、`VERSION`、`manifest.json`、`IMAGE-DIGESTS.txt` 缺一即失败，
且 `VERSION == manifest.app.tag == CORPS_IMAGE_TAG`、`manifest.app.digest` 必须与
`IMAGE-DIGESTS.txt` 一致。未通过校验前不得启动容器、不得写 `deploy/VERSION`。

## 2.2 一台主机只允许一套 corps 栈

同一台主机上**不要部署第二套 corps**。这不是容量建议，是当前实现的硬约束，三条原因都在代码里：

- 容器名、网络名、卷名在 `docker-compose.yml` 里是写死的 `corps-*`（`corps-app` / `corps-db` / `corps-redis` / `corps-cron` / `corps-backup` / `corps-network` / `corps-postgres-data`），两套栈会撞名；更糟的是 `corps-postgres-data` 会被两套同时挂载——两个 postgres 进程操作同一个 PGDATA 有数据损坏风险。
- `deploy.sh` 的首装判定按容器名**字面量**取数（`docker ps --format '{{.Names}}' | grep -qx 'corps-db'`）。已有 `corps-db` 时它会判定「非首装」，于是对**在跑的那套库**做上线前 `pg_dump`，再 `up -d --no-deps app` 重启**在跑的那套 app**。
- `rollback.sh` 复用 `corpse_compose`（`deploy/scripts/lib/common.sh`），该函数只拼 `docker-compose.yml` + `deploy/docker-compose.prod.yml` + `--env-file`，**没有 override 机制**；它按写死的网络名与卷名渲染，存在第二套栈时会与在跑栈的同名资源冲突（实测报 `network has active endpoints`）。

因此：

- **演练或预演不要在同一台机器上叠加第二套栈**。用一次性虚拟机、另一台主机，或先把现有栈完整 `down`（保留卷）再装。
- 若确实需要在同一主机并行验证（例如核对离线包内容），必须四重隔离：项目名（`COMPOSE_PROJECT_NAME`）、容器名、网络名、卷名全部改成专属值，且宿主不暴露端口、健康检查从容器网络内部发起。注意这类隔离只覆盖 `docker compose` 直连路径——`deploy.sh` 与 `rollback.sh` 没有 override 入口，不能用它们跑隔离栈。
- 离线包的 `docker load` 可以在已有在跑栈的机器上安全执行（只写镜像层，不碰容器与卷）；有风险的是随后的 `up`。

> 依据：2026-12-11 在 v0.10.1 离线包上做本机隔离演练时实测到上述三点（撞名、首装误判、回滚网络冲突）。

---

## 3. 配置 `.env.prod`

```bash
cp deploy/.env.prod.example deploy/.env.prod
```

三类必填，缺一不可：

**① 密钥（7 项，`preflight.sh` 逐项校验长度）**

```bash
openssl rand -hex 32   # BETTER_AUTH_SECRET / JWT_ACCESS_SECRET / JWT_REFRESH_SECRET
openssl rand -hex 32   # CRON_SECRET / CALENDAR_CRYPTO_KEY
openssl rand -hex 16   # POSTGRES_PASSWORD / CORPS_APP_PASSWORD
```

⚠️ 2026-08-24 有示例密码进过版本库（runbook §5）。**每个环境都必须用新生成的值**，
不能沿用任何在文档或历史提交里出现过的字符串。preflight 会拒绝已知坏值。

**② 对外地址**

```bash
# 备案完成后
CORPS_SITE_ADDRESS=corps.example.com
NEXT_PUBLIC_APP_URL=https://corps.example.com

# 备案期内（见 §5.1）
CORPS_SITE_ADDRESS=http://203.0.113.10
NEXT_PUBLIC_APP_URL=http://203.0.113.10
```

两者域名必须一致，否则 OAuth 回调跳错域、secure cookie 不下发。preflight 会断言。

**③ 镜像 tag**

```bash
CORPS_IMAGE_TAG=0.2.0        # 或 sha-<hash>，禁止 latest
```

为什么禁 `latest`：它是可变引用。回滚时"上一个版本"无法确定，回滚能力直接失效。
可用的 tag 由 CI `docker-publish` 产出（`.github/workflows/ci.yml:556-566`）：
分支名、语义化版本（`0.2.0` / `0.2`）、commit SHA（`sha-<hash>`）、`latest`。

---

## 4. 安全组与防火墙

| 端口 | 放通 | 用途 |
|---|---|---|
| 22 | 是 | SSH（建议限源 IP） |
| 80 / 443 | 是 | Caddy。**443/UDP 也要开**，否则 HTTP/3 静默降级 |
| 5432 / 5433 | **否** | 生产 db 无宿主机端口（preflight 断言） |
| 3000 | **否** | 生产 app 无宿主机端口，唯一入口是 Caddy |
| 7881 + 50000-50100/UDP | 用 LiveKit 才开 | RTC 媒体，**不经 Caddy** |

> **LiveKit 默认不启动**：根 compose 的 `livekit` 服务带 `profiles: ["livekit"]`（G9 出站收敛：
> 不启音视频时不运行该容器，避免 `use_external_ip` 的 STUN 探测与媒体端口暴露）。
> 启用三步：① `LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET` 换真值（与 `livekit.yaml` keys 一致）；
> ② `CORPS_LIVEKIT_SITE_ADDRESS` 填域名；③ 在 `deploy/.env.prod` 加 `COMPOSE_PROFILES=livekit`
> 后重新部署（Compose 从 `--env-file` 读取该变量激活 profile；既有部署首次启用也可执行一次
> `docker compose -f docker-compose.yml -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod --profile livekit up -d livekit`）。
> 不启用时保持哨兵值 + 空站点地址即可，`deploy.sh` 不会拉起 livekit。

---

## 5. 备案期的访问方式

ICP 备案完成前，域名解析到境内 IP 会被运营商拦截。这不是配置问题，
**唯一的合法访问方式是 `http://<服务器公网IP>` 明文访问**。

对应做法（不维护两份 Caddyfile，靠一个环境变量切换）：

```bash
# 备案期
CORPS_SITE_ADDRESS=http://203.0.113.10     # 显式 http:// 前缀 → Caddy 不申请证书
```

Caddy 的既定行为：site address 带显式 `http://` 时不申请证书、不做 HTTPS 跳转。
备案完成后改成域名并 `docker compose ... up -d caddy`，证书自动签发、**自动续期**
（这是选 Caddy 而非 Nginx 的唯一理由——Nginx 的 certbot 续期是一条会静默腐烂的链）。

备案期内这三项是**有意关闭**的，不是 bug：

- `/api/health` 对公网返回 403：它会泄露数据库是否在线（DB 探测失败返回 503），
  是免费的数据库状态探测口。健康验证走 `healthcheck.sh` 在服务器本地执行。
- `/api/metrics` 对公网返回 403：Prometheus 指标含节点内存与运行时信息。
- 无 HTTPS、无 HSTS、无 secure cookie。

---

## 6. 上线与日常运维

### 上线

```bash
CORPS_IMAGE_TAG=0.2.1 bash deploy/scripts/deploy.sh
```

固定序列，每步失败即中止并自动回滚：

```
preflight → 记录 VERSION.previous → 触发备份 → pull app
  → up -d --no-deps app → 轮询健康检查(120s) → 写 VERSION
```

`--no-deps` 是刻意的：避免连带重建 db 容器。数据在卷里不会丢，但会中断所有
连接并拉长重启窗口。

### 健康检查

```bash
bash deploy/scripts/healthcheck.sh                      # 用 .env.prod 的本地地址
bash deploy/scripts/healthcheck.sh http://127.0.0.1:3000/api/health   # 自定义
```

判定标准是 HTTP 200 **且** `status:"ok"` **且** `db:"up"`。只看状态码不够——
反代返回自己的错误页时也是 200。

失败时脚本会自动附上容器状态、健康检查历史、重启次数、日志尾部 30 行。
"健康检查失败"本身不告诉你原因，那些信息才有。

### 连数据库排查

生产 db **没有**宿主机端口，只能进容器：

```bash
docker compose -f docker-compose.yml -f deploy/docker-compose.prod.yml \
  --env-file deploy/.env.prod exec db psql -U postgres -d corps
```

### 常用命令

```bash
# 看状态
docker compose -f docker-compose.yml -f deploy/docker-compose.prod.yml \
  --env-file deploy/.env.prod ps

# 看日志
docker logs corps-app --tail 100 -f
docker logs corps-caddy --tail 100 -f

# 改完 Caddyfile 后热加载（不重启容器，连接不断）
docker compose ... exec caddy caddy reload --config /etc/caddy/Caddyfile

# 校验 Caddyfile 语法（改完先验再 reload，语法错误会让容器起不来）
docker compose ... exec caddy caddy validate --config /etc/caddy/Caddyfile
```

管理端点在 `Caddyfile` 里绑定为 `127.0.0.1:2019`（仅容器内可达、不映射到宿主机）：
`caddy reload` 与 compose 的 healthcheck 都依赖它，不要改回 `admin off`。

---

## 7. 备份与恢复

### 每日备份：由 backup 容器承担（2026-10-13 起，取代手抄 crontab）

**两套机制曾漂移共存**（本次恢复演练实测的根因）：README 一直写"手配 crontab
产出 `corps_*.sql.gz`"，而 base compose 的 `backup` 服务（`db/backup.sh`，先备后
睡、`--format=custom` 产出 `corps-*.dump`）后来也接上了——前者靠人抄、易漏，后者
自动化但**写进了 named volume，restore.sh 在宿主 `${BACKUP_DIR}` 下永远找不到它**。
现状统一为后者，并把落点对齐到宿主目录（prod overlay 的 `backup.volumes` 绑定
`${BACKUP_DIR}:/backups`）：

- **机制**：`backup` 容器（`restart: unless-stopped`，先备后睡，间隔
  `BACKUP_INTERVAL_SECONDS` 默认 86400s，保留 `BACKUP_RETENTION_DAYS` 默认 7 天）；
- **落点**：`${BACKUP_DIR}`（默认 `/opt/corps/backups`），文件形如
  `corps-YYYYMMDD-HHMMSS.dump`（**custom 格式**，`pg_restore` 可直接选表恢复）；
- **上线前还原点**：`deploy.sh` §3 用同一格式产出 `corps_predeploy_*.dump`——
  **整包只有一种格式、一条恢复路径**（演练前是两套互不相认的格式）；
- **自检**：`deploy.sh` 收尾会自动检查"容器在跑 + 备份目录可读"；人工复核用
  `bash deploy/scripts/restore.sh --list`（逐个验归档完整性）。

> **legacy 说明**：旧 crontab 方案（`pg_dumpall | gzip > corps_*.sql.gz`）已废弃。
> 那些旧文件**不再支持恢复**（演练实测：灌库端 `psql --force` 是非法选项，这条
> 链从未工作过；且 pg_dumpall 产物含 `\connect <生产库>`，修好参数会写进生产库）。
> `--list` 会把它们标为 `[legacy·不支持恢复]` 供识别清理。

**RPO 声明**：逻辑备份（pg_dump），非 WAL 连续归档。RPO ≈ 备份间隔（默认 24h），
不保证零数据丢失。要更小的 RPO 需要 WAL 归档，那是另一套设施，不在本包范围。

### 恢复演练（上线后 24h 内首跑，之后每季一次）

**没验证过的备份等于没有备份。** 备份文件存在不等于可恢复——它可能截断、可能
缺表、可能躺在磁盘上却恢复不进去、甚至根本不在你找的目录里（2026-10-13 演练
实测：格式与落点双漂移，恢复链实际是断的，演练前无人知晓）。完整姿势：

```bash
# ① 列备份 + 逐个验完整性（.dump 走 pg_restore --list，.sql.gz 走 gzip -t）
bash deploy/scripts/restore.sh --list

# ② 挑最新一份做 dry-run：恢复到临时库 + 输出核心表行数（生产库零接触）
bash deploy/scripts/restore.sh --dry-run /opt/corps/backups/corps-<ts>.dump

# ③ 判据：核心表行数与线上同量级（对照：进容器 SELECT count(*)）
#    全为 0 或"表不存在"= 这份备份不可用，换一份重验
```

`--dry-run` **只碰临时库**（`corps_restore_check`），生产库一个字节都不动。
这是刻意的：pg_dump 输出是一串顺序语句，中途失败会留下半恢复的库——
比恢复前更糟。历史多数恢复事故不是"恢复失败"，而是"恢复一半发现备份不对，
而生产库已经改了一半"。

真恢复必须显式 `--force`，且会强制：输入 `RESTORE` 二次确认 + 先自动备份
当前生产库（能退回去才允许往下走）。

---

## 8. 回滚

### 应用回滚

```bash
bash deploy/scripts/rollback.sh              # 回到 VERSION.previous
bash deploy/scripts/rollback.sh 0.2.0        # 回到指定 tag
```

回滚后健康检查仍失败，**不要盲目继续回滚**——那通常说明问题不在镜像版本。
最常见的组合故障是"旧代码 + 新 schema"（见下）。

### 回滚盲点：镜像能退，数据库不能

```
        deploy v0.3.0                rollback
时间轴  ─────────────────►  ───────────────►
        schema 迁移已应用     镜像回到 v0.2.0
        prisma migrate       prisma migrate deploy
        deploy 前滚完成       不会反向执行
                             ↓
        结果：v0.2.0 的代码 + v0.3.0 的 schema
```

**`prisma migrate deploy` 是单向的。** 容器入口每次启动只前滚，回退镜像 tag
**不会**还原数据库 schema。这不是 bug，是 Prisma 的设计（它不生成 down 迁移）。

| 迁移类型 | 回滚方式 | 风险 |
|---|---|---|
| 只加表 / 加可空列 | 直接退镜像 | 低 |
| 加非空列（有默认） | 直接退镜像，旧代码忽略新列 | 低 |
| 删列 / 改列类型 / 改约束 | **必须**从备份恢复 | 高 |
| 重命名列（删+加） | 需手写兼容或走恢复 | 高 |

**硬约束：每次上线前确认迁移是否可逆。** 不可逆的迁移必须**拆分发布**——
先上线兼容新旧两种 schema 的代码（双写/双读），确认稳定后再清理旧字段。
一次发布里同时改 schema 和依赖它的代码，等于放弃回滚能力。

`deploy.sh` 成功后会打印这条提醒，因为它是最容易被忘记的事。

---

## 9. 反代配置要点

配置分片在 `deploy/Caddyfile.d/`，主 `Caddyfile` 只做全局块与 import。

### X-Forwarded-For 必须 append —— 这里最容易踩坑

限流器（`web/lib/rate-limit.ts`）用"可信对端"模型还原客户端 IP：socket 对端是
公网就采信 socket 地址，私网/网桥就采信 `X-Forwarded-For`。Caddy 到 app 的连接
来自 compose 内网，所以限流器**一定会去读 XFF**。

于是两条都致命的错法：

1. **覆写整串** → 链路信息丢失，多级代理下取到倒数第二跳
2. **原样透传** → 攻击者每次请求换一个伪造头，限流键每次都不同，限流形同虚设

Caddy 的 `reverse_proxy` 默认行为**恰好就是 append**，所以正确做法是什么都不写：

```caddyfile
reverse_proxy {$APP_UPSTREAM} {
    header_up X-Real-Ip {remote_host}    # 覆写：剥离客户端伪造值
    # ⛔ 故意不设置 X-Forwarded-For —— 保持默认 append 语义
}
```

一旦写了 `header_up X-Forwarded-For ...` 就变成覆写，直接踩坑 1。

### LiveKit 的媒体流不经 Caddy

`Caddyfile.d/20-livekit.conf` 只反代 7880（L7 信令）。RTC 媒体（7881/TCP +
50000-50100/UDP 的 RTP）**必须**保留宿主机端口映射——Caddy 是 L7 HTTP 代理，
转发不了 UDP。

误判提示：只配 Caddy 不开媒体端口时，浏览器能连上信令、能"加入房间成功"，
但**对方看不到画面**。看起来配置成功，实际通话不可用。排查通话问题先查这两个
端口与安全组，再查 Caddyfile。

### 不要在反代层加 CSP

应用用 per-request nonce（`web/lib/csp.ts`）。反代层加固定 CSP 会覆盖 nonce，
导致页面脚本全部被浏览器拦截。加之前先确认 `csp.ts` 的 nonce 传递链。

---

## 10. 排障

| 症状 | 先查 |
|---|---|
| 应用起不来，日志无有用信息 | `docker logs corps-app --tail 50`。多半是 `prisma migrate deploy` 失败（属主连接 `DATABASE_OWNER_URL` 权限不足） |
| 容器反复重启 | `docker inspect --format '{{.RestartCount}}' corps-app`。≥3 次查内存：`docker stats --no-stream corps-app` |
| DB 探测失败（503） | 进容器 `psql` 确认连接串；`CORPS_APP_PASSWORD` 与 `rls-activate.sql` 传入值必须一致 |
| 证书签不出来 | Let's Encrypt 有速率限制（同域每周 5 次）。先确认 `ACME_EMAIL` 有效、DNS 已指向本机 |
| 登录后立刻掉 | `NEXT_PUBLIC_APP_URL` 与 `CORPS_SITE_ADDRESS` 域名不一致（preflight 会拦，但改过之后要重跑） |
| 视频通话只有信令无画面 | 7881/TCP + 50000-50100/UDP 没放通。见 §9 |
| 限流不生效 | 反代是否覆写了 `X-Forwarded-For`。见 §9 |
| 磁盘写满 | 旧容器日志。overlay 已配 `max-size=50m`，但**首次部署前**的容器不受约束，用 `docker system df` 清理 |

---

## 11. 目录结构

```
deploy/
├── Caddyfile                    # 全局块 + import
├── Caddyfile.d/
│   ├── 00-global.env            # 公共 snippet：响应头、proxy_to_app
│   ├── 10-app.conf              # 主应用站点
│   └── 20-livekit.conf          # LiveKit 信令站点
├── docker-compose.prod.yml      # 生产 overlay（叠加在根 compose 上，不复制）
├── .env.prod.example            # 生产变量模板（无真值密钥）
├── VERSION                      # 当前已部署版本（deploy.sh 自动写）
├── VERSION.previous             # 上一个版本（deploy.sh 自动写，rollback.sh 消费）
└── scripts/
    ├── lib/common.sh            # 公共库：严格模式、路径、compose 封装、健康轮询
    ├── preflight.sh             # 部署前置校验（12 组断言）
    ├── deploy.sh                # 一键升级（失败自动回滚）
    ├── rollback.sh              # 一键回滚到上一个已验证 tag
    ├── restore.sh               # 数据库恢复（默认只恢复临时库）
    └── healthcheck.sh           # 深度健康检查（轮询，不 sleep）
```

**为什么用 overlay 而不是复制一份生产 compose**：根 `docker-compose.yml` 是开发/
自部署的单一事实源。复制一份会立刻产生双份漂移——改一处忘另一处，现场表现是
"开发好好的，生产起不来"。overlay 只声明**生产差异**，其余自动继承。

---

## 12. Staging：sidecar 同栈与备份恢复

Staging 复用根 compose + `deploy/docker-compose.staging.yml`，不改生产 overlay。
`COMPOSE_PROJECT_NAME` 在模板中固定为 `corps-staging`，`NEXUSLOOM_DATA_DIR` 与
`BACKUP_DIR` 必须是**显式绝对路径**：三者都不能随 worktree/`--project-directory`
改变而另建一套容器或换账。既有环境改名前应沿用原项目名，禁止直接重复 `up`。
密钥只放 `deploy/.env.staging`（已被忽略），模板为 `deploy/.env.staging.example`。

```bash
cp deploy/.env.staging.example deploy/.env.staging
$EDITOR deploy/.env.staging
bash deploy/scripts/staging-up.sh             # 默认构建并启动
bash deploy/scripts/staging-up.sh --no-build  # 已有同版本镜像时复用
bash deploy/scripts/staging-smoke.sh          # app DB + sidecar + outbox cron 三检
```

LiveKit 默认不启动；只有音视频验收才显式加 `--profile livekit` 并配置独立密钥与端口。
若验收 app 内的 AI 助理等生成功能，除 sidecar 的 `DEEPSEEK_API_URL` 外，还要配置
`DEEPSEEK_BASE_URL` 与 `DEEPSEEK_API_KEY`；app 和 Python sidecar 的 URL 变量名不同。
cron 仅以 root 加载按用户名区分的 spool，实际 HTTP 任务以 `nextjs` 执行；crontab
保留 `${CRON_SECRET}` 变量名，密钥在执行时从环境展开，不写明文到 spool 或日志。

sidecar 的任务/审批/成本 SQLite 库（含 WAL）、交付文件、checkpoint、日志、版本与备份
统一落在 `${NEXUSLOOM_DATA_DIR}` 下，不能只备 `data/` 里的输入文件。启动脚本会通过
一次性 root 容器建立目录并交还给镜像的 `app` 用户（uid=1001），随后恢复正常非 root 运行。

```bash
bash deploy/scripts/staging-backup.sh
bash deploy/scripts/staging-restore.sh <备份.dump>          # 默认只恢复临时库验证
printf 'RESTORE\n' | bash deploy/scripts/staging-restore.sh <备份.dump> --force
```

sidecar 由 Admin API 与独立 `--worker` 两个容器组成：API 接任务与审批，worker 消费
普通队列及批准后的 `resume=1` 续跑队列，两者共用上述持久目录，不能只启动 API。

备份会短暂停止 app/cron，并用 `pause`（不是 `stop`）同时冻结 API 与 worker，避免 WAL
半状态，也避免等待审批的任务被取消；结束后自动恢复写入方并做健康检查。每次备份生成同名
`corps-staging-<时间戳>.dump` 与 `corps-staging-<时间戳>-sidecar.tgz`，恢复严格按
文件名配对，不能使用“目录里最新的 tar”代替。

`--force` 会覆盖目标数据库与 sidecar 数据目录，因此强制要求输入 `RESTORE`，并在
覆盖前自动再做一份安全备份。RLS 策略在恢复后幂等重放。恢复完成会同时检查应用、
sidecar 与 outbox cron；业务验收还应继续核对原任务可读、待审任务可续跑、交付文件
可下载，以及恢复后能创建并完成新任务。

---

## 13. 本包未覆盖的

诚实列出，避免误以为覆盖了：

- **无监控告警接入**。`/api/metrics` 已从公网关闭（403），Prometheus 抓取需从
  服务器本机配。错误率/延迟告警未接 Sentry 或 webhook（`.env.prod` 里有位，
  但需自行接）。
- **无 WAF / DDoS 防护**。Cloudflare 免费版或云厂商高防包不在本包范围。
- **无日志集中采集**。日志走 `docker logs` + json-file 轮转（50m × 3），
  未接 ELK/Loki。
- **无异地备份**。备份在**同一台机器的同一个磁盘**上——机器坏或磁盘坏，两者
  一起没。异地备份（同城可用同厂商对象存储）需要另配。
- **无 WAL 归档**，RPO ≈ 24h（见 §7）。
- **多实例水平扩容**未覆盖。`REDIS_URL` 已共享计数，compose 也支持多副本，
  但 Caddy 的 upstream 需从服务名改为负载均衡，未验证。
- **本机未验证的部分**见提交说明与 ADR-012 的"未验证项"一节——
  本包在开发机上做过语法与逻辑自检，但 TLS 签发、真实 GHCR 拉取、
  RTC 媒体连通性均未在真实 VPS 上跑过。
