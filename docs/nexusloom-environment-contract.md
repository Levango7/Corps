# Nexusloom 环境变量、网络拓扑与分级启用契约

- 范围：`NEXUSLOOM_URL`、`NEXUSLOOM_API_KEY`、`DELIVERABLE_WEBHOOK_SECRET`、`LOOM_RUNTIME_URL`、`LOOM_RUNTIME_API_KEY`
- 适用：Corps ↔ Nexusloom sidecar 的交付域（Admin API 拉取/提交）与日报 sidecar（模型执行段）
- 生产切换保持独立授权；本文档不自动执行任何生产变更。

## 1. 部署形态矩阵

| 形态    | 典型场景                                       | `NEXUSLOOM_URL`                         | `NEXUSLOOM_DEPLOYMENT_MODE` | `NEXUSLOOM_API_KEY` | `DELIVERABLE_WEBHOOK_SECRET` | 日报 sidecar                                                  |
| ------- | ---------------------------------------------- | --------------------------------------- | --------------------------- | ------------------- | ---------------------------- | ------------------------------------------------------------- |
| local   | 本机开发、`scripts/deliverable-integration.sh` | `http://127.0.0.1:8910`                 | `local`                     | 必填                | 建议填（否则只能轮询）       | 关闭                                                          |
| private | 自部署 Docker Compose（`ai-delivery` profile） | `http://nexusloom-admin:8910` 或私网 IP | `private`                   | 必填                | 建议填                       | 关闭（`LOOM_RUNTIME_URL` 拒绝私网）                           |
| public  | Vercel / 公网 Serverless 调用独立 sidecar      | `https://sidecar.example.com:8910`      | `public`                    | 必填                | 必填                         | 可选：`LOOM_RUNTIME_URL=https://...` + `LOOM_RUNTIME_API_KEY` |

规则：

- `NEXUSLOOM_URL` 只接受 `http(s)://host[:port]`，不允许内嵌用户名/密码。
- local/private 形态只接受回环、私网 IP 或 compose 服务名 `nexusloom-admin`。
- public 形态**必须**显式设置 `NEXUSLOOM_DEPLOYMENT_MODE=public`，且 URL 必须为公网 `https`。未显式声明时，公网 URL 一律 fail-closed 回退到回环端点。
- `LOOM_RUNTIME_URL` 与交付域不同：它只接受公网地址，明确拒绝回环/私网/保留地址。
- 交付域默认关闭：`NEXUSLOOM_URL` 为空时不启用；日报 sidecar 默认关闭：`LOOM_RUNTIME_URL` 为空时走内置模型。

## 2. 密钥生成与轮换

每个通道独立生成，禁止复用：

```bash
openssl rand -hex 32   # NEXUSLOOM_API_KEY / DELIVERABLE_WEBHOOK_SECRET / LOOM_RUNTIME_API_KEY
```

轮换步骤：

1. 生成新值，先更新 sidecar 侧（`ADMIN_API_KEY` 或 Webhook 密钥环境变量）。
2. 同步更新 Corps 侧（`NEXUSLOOM_API_KEY` 或 `DELIVERABLE_WEBHOOK_SECRET`），随后重启对应服务。
3. 重新注册 Webhook（见 §4）。
4. 确认旧密钥不再被接受后再销毁旧值。

示例值不得是可用的弱默认值；自检会拒绝 `example`/`changeme`/`test` 等占位符和长度不足 32 的密钥。

## 3. 配置自检

```bash
cd web
pnpm check:nexusloom-config --mode private
pnpm check:nexusloom-config --mode public --probe --json
```

自检覆盖：

- 变量缺失（如 public 形态缺 `NEXUSLOOM_API_KEY` / `DELIVERABLE_WEBHOOK_SECRET` / `NEXT_PUBLIC_APP_URL`）。
- URL 不合法或与声明形态不匹配。
- 同一 sidecar 的 `NEXUSLOOM_API_KEY` 与 `LOOM_RUNTIME_API_KEY` 不一致。
- 不同通道复用同一密钥。
- 生产环境误开 `DELIVERABLE_WEBHOOK_ALLOW_INSECURE_DEV`。
- 弱默认值/示例值/长度不足。

`--probe` 会只读调用 `/health` 与 `/tasks`：`/health` 失败 = URL/网络不可达；`/tasks` 返回 401 = 两侧密钥不一致。

## 4. Webhook 回调注册

Corps 接收端点：

```
POST {NEXT_PUBLIC_APP_URL}/api/v1/ai/deliverables/webhook?wid={WORKSPACE_UUID}
Header: X-Deliverable-Secret: {DELIVERABLE_WEBHOOK_SECRET}
```

在 sidecar 上注册（每个工作区一条）：

```bash
curl -X POST "${NEXUSLOOM_URL}/api/events/hooks" \
  -H "Authorization: Bearer ${NEXUSLOOM_API_KEY}" \
  -H "Content-Type: application/json" \
  -d '{
    "event": "task.*",
    "url": "https://corps.example.com/api/v1/ai/deliverables/webhook?wid=00000000-0000-0000-0000-000000000000",
    "headers": { "X-Deliverable-Secret": "'"${DELIVERABLE_WEBHOOK_SECRET}"'" }
  }'
```

- sidecar 的 SSRF 防护会拒绝私有/保留地址，因此 public 形态的回调 URL 必须是公网可达 HTTPS。
- 注销：`DELETE ${NEXUSLOOM_URL}/api/events/hooks/<hook_id>`。
- 查看：`GET ${NEXUSLOOM_URL}/api/events/hooks`。

## 5. 连通性验证记录（本地私网）

- 日期：2026-12-01
- 形态：`private`（`NEXUSLOOM_URL=http://nexusloom-admin:8910`）
- 方式：独立 Compose 项目 `corps-p0-400-smoke`，`ai-delivery` profile，仅启动 `nexusloom-admin` / `nexusloom-worker`。
- 结果：
  - `nexusloom-admin` 与 `nexusloom-worker` 均 `healthy`。
  - 从 sidecar 网络访问 `http://nexusloom-admin:8910/health` 返回 `200`，`status=ok`。
  - 携带 `Authorization: Bearer` 访问 `http://nexusloom-admin:8910/tasks` 返回 `200`，密钥两侧一致。
  - 测试结束后容器、专用网络与 6 个命名卷已全部清理。
- 未写生产。

## 6. 生产切换

生产形态切换、`NEXUSLOOM_API_KEY` 轮换、Webhook 重新注册与 sidecar 启停均为独立授权事项，不在本文档或 issue #401 中自动执行。
