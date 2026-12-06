# 私有化交付：配置与密钥注入模板

> 状态：W2 文档，只记录口径，不改 `.env.prod.example`、不改业务代码、不碰生产、不撞 90 天冻结。
> 证据基线：`origin/main = 2edf025`。本文所有值均为占位符；真实密钥不得写进文档、仓库、工单正文或 PR 描述。

## 1. 红线

1. 真实密钥只出现在客户侧 `deploy/.env.prod` 或客户指定的密钥管理工具中；该文件已被 `.gitignore` 覆盖（`deploy/.env.prod.example:8-10`），仍须在每次提交前 `git status` 确认未入库。
2. 不复用文档、历史提交或示例中的任何字符串；preflight 会拒绝已知坏值片段（`deploy/scripts/preflight.sh:246-273`），但长度通过不等于密钥可信。
3. 每个环境独立生成；不跨客户、不跨环境复用（`deploy/README.md:89-98`）。
4. 留证只记录“已设置 / 长度达标 / preflight 通过”与时间戳，不记录值本身。
5. 本文示例一律用 `<...>` 占位符，禁止替换为真实值后回写文档。

## 2. 七项必填密钥

模板实际必填项来自 `deploy/.env.prod.example:21-73,126-139,162-163`，preflight 断言来自 `deploy/scripts/preflight.sh:216-273`。下表“轮换周期”是交付建议，仓库没有自动轮换机制。

| 密钥 | 用途与证据 | 生成命令或获取方式 | 谁保管 | 建议轮换周期 | 注入后如何留证 |
|---|---|---|---|---|---|
| `POSTGRES_PASSWORD` | PostgreSQL 属主密码，`db` / `backup` 的 owner 连接依赖它；`deploy/.env.prod.example:43-44` | `openssl rand -hex 16` | 客户侧保管；我侧仅在受控现场会话中代生成并注入，交接后不留存 | 首次交付必轮换；之后建议 90 天或人员变动时 | 保存 preflight 中 `[ ok ] POSTGRES_PASSWORD 已设置（长度 16 ≥ 16）` 与汇总 `preflight 通过`，不含值 |
| `CORPS_APP_PASSWORD` | RLS 运行时最小权限角色 `corps_app` 的密码，须与激活脚本一致；`deploy/.env.prod.example:45-50` | `openssl rand -hex 16` | 客户侧保管；我侧现场代生成并注入 | 建议 90 天；轮换需同步 `db/rls-set-app-password.sql` 并重设应用连接 | 保存 `[ ok ] CORPS_APP_PASSWORD 已设置（长度 32 ≥ 16）`；另留 RLS 激活/验证输出，不含值 |
| `BETTER_AUTH_SECRET` | 认证签名，`web/lib/env.ts` 要求至少 32 字符；`deploy/.env.prod.example:55-61` | `openssl rand -hex 32` | 客户侧保管；我侧不留存 | 建议 180 天；轮换会使现有会话失效，需窗口 | 保存 `[ ok ] BETTER_AUTH_SECRET 已设置（长度 64 ≥ 32）` |
| `JWT_ACCESS_SECRET` | access token 签名；`deploy/.env.prod.example:55-59` | `openssl rand -hex 32` | 客户侧保管；我侧不留存 | 建议 180 天；轮换会使 access token 失效 | 保存 `[ ok ] JWT_ACCESS_SECRET 已设置（长度 64 ≥ 32）` |
| `JWT_REFRESH_SECRET` | refresh token 签名；`deploy/.env.prod.example:55-60` | `openssl rand -hex 32` | 客户侧保管；我侧不留存 | 建议 180 天；轮换会使所有登录态失效，需窗口 | 保存 `[ ok ] JWT_REFRESH_SECRET 已设置（长度 64 ≥ 32）` |
| `CRON_SECRET` | cron 容器调用 `/api/cron/*` 的 Bearer 凭据；`deploy/.env.prod.example:74-76` | `openssl rand -hex 32` | 客户侧保管；我侧现场代生成并注入 | 建议 90 天；轮换后需重启 app 与 cron | 保存 `[ ok ] CRON_SECRET 已设置（长度 64 ≥ 32）` 与一次 cron 调用成功状态，不含值 |
| `CALENDAR_CRYPTO_KEY` | 日历 OAuth token 的 AES-256-GCM 主密钥；即使暂不启用日历，模板仍要求填写以通过 preflight；`deploy/.env.prod.example:162-163` | `openssl rand -hex 32` | 客户侧保管；我侧不留存 | 建议 180 天；轮换对已存 token 解密连续性的影响需另行验证，本 PR 不承诺 | 保存 `[ ok ] CALENDAR_CRYPTO_KEY 已设置（长度 64 ≥ 32）` |

补充：`CORPS_APP_PASSWORD` 与 `POSTGRES_PASSWORD` 建议用 `openssl rand -hex 16` 生成 32 字符值；其余五项用 `openssl rand -hex 32` 生成 64 字符值。preflight 的长度下限分别是 16 与 32（`deploy/scripts/preflight.sh:223-244`），生成命令给出的字符数高于下限。

## 3. 模型与可选运行时的密钥口径

这些不是上文七项必填密钥；是否在交付范围由客户确认。preflight 不校验它们的正确性，必须另做功能冒烟。

| 变量 | 用途 | 获取方式 | 谁保管 | 证据与注意 |
|---|---|---|---|---|
| `DEEPSEEK_API_KEY` | 应用侧首选模型 provider 的 API key | 客户提供，或客户已有 MaaS 平台生成 | 客户侧 | `web/lib/ai/deepseek.ts:23-27,60-63`；未配置时应用侧不认为 AI 可用 |
| `DEEPSEEK_BASE_URL` | 应用侧 OpenAI 兼容网关地址，不是密钥 | 客户提供 `<CUSTOMER_MODEL_BASE_URL>` | 客户侧 | `web/lib/ai/deepseek.ts:23-27`；默认值是 `https://api.deepseek.com/v1`，私有化需显式覆盖 |
| `OPENAI_API_KEY` / `OPENAI_BASE_URL` | 应用侧 fallback provider | 客户决定是否允许 | 客户侧 | `web/lib/ai/deepseek.ts:29-33,65-68`；`deploy/.env.prod.example:93-98` 未列这两项，若启用需另开 PR 补模板，本 PR 不改 |
| `DEEPSEEK_API_URL` | Python sidecar 的 DeepSeek 网关地址，不是密钥 | 客户提供 `<CUSTOMER_MODEL_BASE_URL>` | 客户侧 | `deploy/docker-compose.staging.yml:44-51`；与应用侧变量名不同 |
| `DEEPSEEK_MODEL` / `LLM_MODEL` | sidecar 模型名 | 客户提供模型标识 | 客户侧 | `deploy/docker-compose.staging.yml:46-51`；模型名影响能力映射，本 PR 不承诺国产模型兼容 |
| `LLM_API_URL` / `LLM_API_KEY` | sidecar 通用 LLM 通道 | 客户提供 | 客户侧 | `deploy/docker-compose.staging.yml:49-51`；与 `DEEPSEEK_*` 不可混填 |
| `NEXUSLOOM_API_KEY` | AI 交付 sidecar Admin API key | `openssl rand -hex 32` | 客户侧 | `deploy/.env.prod.example:80-85`；为空时 sidecar 启动失败 |

### 既有变量名不一致的坑

`deploy/README.md:423-424` 明确指出：应用侧使用 `DEEPSEEK_BASE_URL`，Python sidecar 使用 `DEEPSEEK_API_URL`，两者变量名不同；AI 生成功能要同时配置 `DEEPSEEK_API_KEY`。

统一口径建议（不改代码）：

1. 客户只提供一个 `<CUSTOMER_MODEL_BASE_URL>`；交付表记录“同一端点分别填入 `DEEPSEEK_BASE_URL` 与 `DEEPSEEK_API_URL`”，不把它当成两个独立决策。
2. 若客户模型不是 DeepSeek 协议实现，先按 OpenAI 兼容契约做连通性与响应格式冒烟；未验证前不写“已兼容”。
3. 所有模型 key 只由客户注入与保管；我侧不代存、不写入文档。
4. 未来若要统一为单一变量（例如 `MODEL_BASE_URL` / `MODEL_API_KEY`），放到冻结解除后的独立 PR，不在 W2 实施。

## 4. 现场注入流程与留证

1. 在客户控制的环境生成七项密钥；生成过程不经过聊天窗口、工单正文或共享文档。
2. `cp deploy/.env.prod.example deploy/.env.prod`，只在该文件填真实值；文件权限交给客户管理员控制。
3. 运行 `bash deploy/scripts/preflight.sh`，确认 12 组断言通过；保存全量输出作为工单附件，输出中只含“已设置 / 长度达标 / 通过”口径。
4. 部署后运行 `bash deploy/scripts/healthcheck.sh http://127.0.0.1/api/health`，保存 `status:"ok"` 与 `db:"up"` 的读数。
5. 密钥轮换时先在客户侧生成新值，更新 `deploy/.env.prod`，重启相关容器，再重跑 preflight 与健康检查；本 PR 未验证任何密钥的热生效行为，默认按“重启后生效”处理。
6. 交接后我侧删除本机临时环境文件；客户将密钥正本放入指定密钥管理工具或离线密封介质。

## 5. 待用户确认项

- 七项密钥的最终保管人、密封副本的接收人、轮换周期是否接受本文建议。
- 客户是否要求 KMS、Vault 或本地密钥托管；当前模板只支持 `.env.prod` 注入，不支持外部密钥服务。
- 客户模型端点、协议、模型名、是否启用 fallback provider，以及 `DEEPSEEK_BASE_URL` / `DEEPSEEK_API_URL` 的同一端点映射是否确认。
- 是否启用 AI 交付 sidecar 与日历集成；未启用时仍须为七项必填密钥生成独立随机值以通过 preflight。
- 是否允许在工单中保存 preflight 输出作为验收证据；若不允许，改为只记录断言名称与通过时间。
