#!/bin/sh
# 容器入口脚本：
#   1) 以 DATABASE_OWNER_URL 执行 Prisma migrate deploy（DDL 需要属主权限）
#   2) RLS_ACTIVATE=true 时，执行 db/rls-activate.sql（创建 corps_app 角色 + FORCE RLS）
#   3) 应用以 DATABASE_URL（corps_app 最小权限角色）运行
# prisma CLI 已在 Dockerfile 中全局安装（npm install -g prisma@7.10.0）
set -e

echo "----------------------------------------------------------"
echo " [entrypoint] Corps Web 容器启动"
echo " NODE_ENV=${NODE_ENV}"
echo " NEXT_PUBLIC_APP_URL=${NEXT_PUBLIC_APP_URL}"
echo " RLS_ACTIVATE=${RLS_ACTIVATE:-false}"
echo "----------------------------------------------------------"

if [ -n "${DATABASE_OWNER_URL}" ]; then
  echo "[entrypoint] 以 owner 连接执行 Prisma migrate deploy..."
  # prisma 7 的 datasource url 统一由 /app/prisma.config.ts 从 env("DATABASE_URL")
  # 读取（与 v6 的 schema env() 同一语义）；临时覆盖 DATABASE_URL 让 migrate
  # deploy 走属主连接。
  DATABASE_URL="${DATABASE_OWNER_URL}" \
    prisma migrate deploy --schema=/app/prisma/schema.prisma
  echo "[entrypoint] Prisma migrate deploy 完成"
else
  echo "[entrypoint] 警告：DATABASE_OWNER_URL 未设置，跳过数据库迁移"
fi

if [ "${RLS_ACTIVATE}" = "true" ]; then
  if [ -n "${DATABASE_OWNER_URL}" ] && [ -n "${CORPS_APP_PASSWORD}" ]; then
    if command -v psql >/dev/null 2>&1; then
      echo "[entrypoint] 激活 RLS 加固（corps_app 角色 + FORCE ROW LEVEL SECURITY）..."
      # psql 不接受 Prisma 风格连接串尾部的 `?schema=public`（报
      # invalid URI query parameter: "schema"），而 DATABASE_OWNER_URL 按 Prisma 约定
      # 必须带它。这里先剥掉查询串再交给 psql——DDL 默认打到目标库，无需 schema 参数。
      # 剥串前不改动 DATABASE_OWNER_URL 本身：prisma migrate deploy 仍需要原值。
      OWNER_PSQL_URL="${DATABASE_OWNER_URL%%\?*}"
      # 2026-12-02：拆成两步。db/rls-activate.sql 已纯 SQL 化（不含 psql 元命令/
      # 变量），因此它在 serverless 环境也能用 `prisma db execute` 执行——这正是
      # "生产 RLS 未激活"的根因（Vercel 无 entrypoint）。口令是凭据，单独一步。
      psql "${OWNER_PSQL_URL}" -v ON_ERROR_STOP=1 \
        -f /app/db/rls-activate.sql >/dev/null
      psql "${OWNER_PSQL_URL}" -v ON_ERROR_STOP=1 \
        -v app_password="${CORPS_APP_PASSWORD}" \
        -f /app/db/rls-set-app-password.sql >/dev/null
      echo "[entrypoint] RLS 激活完成"
    else
      # v0.2.0 镜像未装 postgresql-client（Dockerfile 阶段可加；本地/挂载式环境
      # 通常已在 db 容器手动跑过 rls-activate.sql）；若未做会启动失败但不会阻断
      echo "[entrypoint] 警告：镜像内无 psql，跳过 rls-activate.sql（请在 db 容器手动执行" >&2
      echo "           psql -U postgres -d corps -f db/rls-activate.sql \\" >&2
      echo "           psql -U postgres -d corps -v app_password=\$CORPS_APP_PASSWORD \\" >&2
      echo "               -f db/rls-set-app-password.sql  # 需 FORCE RLS 提前激活）" >&2
    fi
  else
    echo "[entrypoint] 错误：RLS_ACTIVATE=true 需要 DATABASE_OWNER_URL 与 CORPS_APP_PASSWORD" >&2
    exit 1
  fi
else
  echo "[entrypoint] 提示：RLS_ACTIVATE 未开启，引擎层租户隔离未激活（见 runbook-deploy 加固章节）"
fi

# 上传目录可写性前置检查：IM 附件走本地 uploads/ 回退，写不进去时每个上传请求
# 都会 500（而健康检查仍是 healthy、其它功能正常 ⇒ 症状会被当成"上传偶发失败"）。
# 这里在启动时把它说清楚；不 exit：附件只是一条功能面，不值得让整个应用崩溃循环。
if ! (touch /app/uploads/.write-probe >/dev/null 2>&1); then
  echo "[entrypoint] 错误：/app/uploads 对当前用户（uid $(id -u)）不可写 ⇒ IM 附件上传会全部 500。" >&2
  echo "           若这是挂载了旧命名卷的存量部署，一次性修复（之后重启即恢复）：" >&2
  echo "             docker run --rm -v <uploads 卷名>:/v alpine chown -R 1001:1001 /v" >&2
  echo "           全新部署无需处理：镜像内已 mkdir + chown（见 Dockerfile）。" >&2
else
  rm -f /app/uploads/.write-probe
  echo "[entrypoint] /app/uploads 可写（IM 附件本地回退可用）"
fi

echo "[entrypoint] 启动 Next.js standalone server..."
exec node server.js