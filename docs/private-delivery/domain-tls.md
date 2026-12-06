# 私有化交付：域名与 TLS 方案（三选一）

> 状态：W2 文档，只登记方案与验收口径，不改运行时配置、不碰生产、不撞 90 天冻结（不新增表 / route 域 / AI 能力）。
> 证据基线：`origin/main = 2edf025`。本文所有域名、IP、邮箱、证书路径均为占位符，由客户提供；不得写真实值入库。

## 1. 现有实现边界

- 生产 overlay 的 Caddy 持有 80/443/443 UDP，站点地址、ACME 邮箱与上游均由 `deploy/.env.prod` 注入：`deploy/docker-compose.prod.yml:118-145`。
- `CORPS_SITE_ADDRESS` 带显式 `http://` 前缀时，Caddy 不申请证书；裸域名走自动 HTTPS：`deploy/Caddyfile.d/10-app.conf:4-9`，`deploy/README.md:138-159`。
- 反代层对公网屏蔽 `/api/health` 与 `/api/metrics`：`deploy/Caddyfile.d/10-app.conf:23-38`；本地健康检查必须走 `deploy/scripts/healthcheck.sh:27-49`。
- preflight 只校验 `CORPS_SITE_ADDRESS` 与 `NEXT_PUBLIC_APP_URL` 主机名一致及 `ACME_EMAIL` 非空：`deploy/scripts/preflight.sh:311-341`；它不校验 DNS 是否解析、证书是否签发。
- 实现注意（文本口径冲突 2 处，均属文档需订正、非安全缺陷；本 PR 不改运行时文件，验收以 `curl -sI` 等实测为准）：① **HSTS**：`deploy/Caddyfile.d/00-global.env:34` 的 `global_headers` 静态注入 `Strict-Transport-Security`，与 `deploy/README.md:159` 声称的“无 HSTS”矛盾；但浏览器对经明文 HTTP 收到的 HSTS 头按 RFC 6797 忽略，实测头存在、**实际行为无影响**，属文本口径需订正。② **secure cookie**：同一句 `deploy/README.md:159` 写“无 secure cookie”，而 `web/lib/auth.ts:77` 是 `useSecureCookies: NODE_ENV === "production"` ⇒ 生产必然下发 Secure cookie；本文方案 ③ 恰以 Secure cookie 立论（纯 IP 登录后会掉线），口径应以代码为准。

## 2. 三选一决策表

| 方案 | 前置条件与提供方 | Caddy / compose 怎么配 | 验收命令 | 适用 | 不适用或风险 |
|---|---|---|---|---|---|
| ① 公网域名 + Caddy ACME | 客户提供 `<CUSTOMER_PUBLIC_DOMAIN>`、DNS A/AAAA 解析、`<CUSTOMER_MAILBOX>`；客户网络放通 80/443/443 UDP 与 ACME 出站；客户 IT 确认 ICP 口径 | `CORPS_SITE_ADDRESS=<CUSTOMER_PUBLIC_DOMAIN>`（不带 scheme）；`NEXT_PUBLIC_APP_URL=https://<CUSTOMER_PUBLIC_DOMAIN>`；`ACME_EMAIL=<CUSTOMER_MAILBOX>`；保持 `deploy/Caddyfile.d/10-app.conf` 的自动 HTTPS 路径与 `caddy_data` 卷持久化 | `bash deploy/scripts/preflight.sh`；`docker compose -f docker-compose.yml -f deploy/docker-compose.prod.yml --env-file deploy/.env.prod exec caddy caddy validate --config /etc/caddy/Caddyfile`；`curl -sI https://<CUSTOMER_PUBLIC_DOMAIN>/`；`echo | openssl s_client -servername <CUSTOMER_PUBLIC_DOMAIN> -connect <CUSTOMER_PUBLIC_DOMAIN>:443 2>/dev/null | openssl x509 -noout -issuer -dates`；`bash deploy/scripts/healthcheck.sh http://127.0.0.1/api/health` | 客户接受公网域名、可完成备案与 DNS、允许 ACME 出站 | 未完成 ICP 的境内公网服务不合法；私有 DNS 域名无法由公网 CA 签发；ACME 出站被阻断时证书链起不来 |
| ② 内网域名 + 内部 CA 证书导入 | 客户提供 `<CUSTOMER_PRIVATE_DOMAIN>`、内部 DNS、`<CUSTOMER_CA_CERT_PATH>`、`<CUSTOMER_SERVER_CERT_PATH>`、`<CUSTOMER_SERVER_KEY_PATH>`；客户安全团队签发服务器证书并让终端信任 CA | 当前 Caddyfile 无 `tls` 指令，裸域名会触发 ACME；必须在站点块显式指定证书/私钥或改用客户认可的内部 CA 方案，并把证书安全挂入 caddy 容器。该运行时改动不在本 PR 内，需单独授权实施；`NEXT_PUBLIC_APP_URL=https://<CUSTOMER_PRIVATE_DOMAIN>`，`CORPS_SITE_ADDRESS=<CUSTOMER_PRIVATE_DOMAIN>` | `bash deploy/scripts/preflight.sh`；改配置后跑 `caddy validate`；`curl -sI --cacert <CUSTOMER_CA_CERT_PATH> https://<CUSTOMER_PRIVATE_DOMAIN>/`；`curl -sS --cacert <CUSTOMER_CA_CERT_PATH> https://<CUSTOMER_PRIVATE_DOMAIN>/api/health`（按设计预期 403，不能当健康判据）；`bash deploy/scripts/healthcheck.sh http://127.0.0.1/api/health` | 数据不出域、无公网域名、客户已有 PKI/内部 CA | 客户无 CA 运营能力时不可选；`tls internal` 只产生 Caddy 自签证书，不等于客户 CA，须客户明确接受；证书轮换与吊销由客户负责 |
| ③ 纯 IP 访问（仅临时或隔离演示） | 客户提供 `<CUSTOMER_SERVER_IP>`；客户书面接受无 TLS 风险 | `CORPS_SITE_ADDRESS=http://<CUSTOMER_SERVER_IP>`；`NEXT_PUBLIC_APP_URL=http://<CUSTOMER_SERVER_IP>`；两者主机名必须一致；显式 `http://` 关闭 ACME | `bash deploy/scripts/preflight.sh`；`curl -sI http://<CUSTOMER_SERVER_IP>/`；`bash deploy/scripts/healthcheck.sh http://127.0.0.1/api/health`；`curl -sS http://127.0.0.1/api/metrics` 应被 Caddy 403 | 隔离内网短时演示、排障、证书尚未就绪的过渡窗口 | 登录态不可靠：会话 cookie 带 `Secure`，浏览器只在 HTTPS 下发送，用户登录后跳转即掉线（`docs/runbook-deploy.md:584-590`）；无传输加密，分享链接、回调与邀请路径均可能指向错误地址；不得作为正式验收口径 |

## 3. 配置填写口径

| 变量 | 方案 ① | 方案 ② | 方案 ③ | 来源 |
|---|---|---|---|---|
| `CORPS_SITE_ADDRESS` | `<CUSTOMER_PUBLIC_DOMAIN>` | `<CUSTOMER_PRIVATE_DOMAIN>` 或经内部 CA 方案确认后的站点地址 | `http://<CUSTOMER_SERVER_IP>` | 客户域名/网络管理员 |
| `NEXT_PUBLIC_APP_URL` | `https://<CUSTOMER_PUBLIC_DOMAIN>` | `https://<CUSTOMER_PRIVATE_DOMAIN>` | `http://<CUSTOMER_SERVER_IP>` | 与上一行同主机名，客户确认 |
| `ACME_EMAIL` | `<CUSTOMER_MAILBOX>` | 可填客户通知邮箱，但不应声称已签发 | 可填客户通知邮箱，但不会用于 ACME | 客户运维 |
| 证书与私钥 | Caddy 自动管理，`caddy_data` 卷持久化 | `<CUSTOMER_SERVER_CERT_PATH>` / `<CUSTOMER_SERVER_KEY_PATH>`，由客户 PKI 签发 | 不适用 | 客户安全团队 |
| 根 CA | 公共 CA | `<CUSTOMER_CA_CERT_PATH>`，客户端需信任 | 不适用 | 客户安全团队 |

禁止把占位符替换后写回本文件、`.env.prod.example` 或任何入库文件；真实值只在客户侧 `deploy/.env.prod` 与受控证书目录内存在。

## 4. 验收留档要求

每次现场验收至少保存以下输出，且输出中不得出现密钥或证书私钥内容：

1. `preflight.sh` 全量输出（证明域名同源、ACME_EMAIL 非空、镜像 tag 非 latest、备份目录存在）。
2. `caddy validate` 输出。
3. `curl -sI` 的响应头，记录是否出现 `Strict-Transport-Security`、证书 issuer 与有效期。
4. `healthcheck.sh` 本地输出（HTTP 200 且 `status:"ok"`、`db:"up"`）。
5. 方案 ② 或 ③ 的客户风险确认人、确认时间与可接受的例外范围。

## 5. 登记的待办与待用户确认项

- 3A 主体落地后，`docs/ROADMAP-2026Q4.md:64-70` 的“个人 ICP 备案（不需要公司）”前提需要订正为客户主体/客户备案责任口径；**本 PR 不改 ROADMAP**，只登记待办。
- 待用户确认：三选一方案、实际域名/IP、DNS 解析责任人、ACME 邮箱、内部 CA 与证书签发人、是否允许公网 ACME 出站、是否接受方案 ③ 风险例外、是否授权后续单独修改 Caddyfile 以导入内部 CA 证书。
- 待后续单独处理：`deploy/README.md:159` 同一句表述对应两处冲突，均已在 §1 登记 ——（1）`deploy/Caddyfile.d/00-global.env:34` 静态注入 HSTS 与“无 HSTS”矛盾，但明文 HTTP 下浏览器按 RFC 6797 忽略该头，**实际行为无影响**，属文本口径订正；（2）`web/lib/auth.ts:77` 生产必然发 Secure cookie，与“无 secure cookie”矛盾，须以代码为准订正 README。本 PR 不改运行时文件，也不改 `deploy/README.md`。
