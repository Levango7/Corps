#!/usr/bin/env bash
# #399 一条命令的 Corps ↔ Nexusloom 全链路集成测试。
#
# 用法（仓库根）：
#   bash scripts/deliverable-integration.sh
# 或（web 包内）：
#   pnpm test:integration:deliverable
#
# 启动：临时 PostgreSQL + Corps（next dev）+ Nexusloom Admin API + Nexusloom worker
#      + 本地确定性 mock LLM；跑 tests/integration/deliverable-fullchain.test.ts；
#      成功或失败都自动清理。失败时打印经脱敏的 Corps/Nexusloom 日志。
#
# 不依赖外网：不拉取模型、不调用真实搜索/下载；使用本地 postgres:18-alpine
# 与本地 nexusloom:staging 镜像，搜索引擎固定为内置 mock。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WEB_DIR="$ROOT/web"
TAG="corps-it-$(date +%s)-$$-${RANDOM}"
NET="${TAG}-net"
PG="${TAG}-pg"
LOOM_ADMIN="${TAG}-loom-admin"
LOOM_WORKER="${TAG}-loom-worker"
LOOM_IMAGE="${NEXUSLOOM_IMAGE:-nexusloom:staging}"

if ! docker info >/dev/null 2>&1; then
  echo "[deliverable-it] Docker 引擎未就绪" >&2
  exit 1
fi
for image in postgres:18-alpine "${LOOM_IMAGE}"; do
  if ! docker image inspect "${image}" >/dev/null 2>&1; then
    echo "[deliverable-it] 缺少本地镜像 ${image}；本脚本不会自动拉取镜像" >&2
    exit 1
  fi
done

free_port() {
  python -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'
}

PG_PORT="${PG_PORT:-$(free_port)}"
APP_PORT="${APP_PORT:-$(free_port)}"
LOOM_PORT="${LOOM_PORT:-$(free_port)}"
MOCK_PORT="${MOCK_PORT:-$(free_port)}"

PG_PASSWORD="it-pg-password"
LOOM_KEY="it-loom-admin-key"
MOCK_KEY="it-mock-llm-key"
WEBHOOK_KEY="it-deliverable-webhook-key"
JWT_SECRET="it-jwt-access-secret-32chars"
JWT_REFRESH_SECRET="it-jwt-refresh-secret-32chars"
BETTER_AUTH_SECRET="it-better-auth-secret-32chars"
TEST_PASSWORD="Test123456!"

TMP="$(mktemp -d "${TMPDIR:-/tmp}/corps-deliverable-it.XXXXXX")"
for dir in state versions output logs checkpoints data; do
  mkdir -p "${TMP}/${dir}"
done

# CI 失败取证：脱敏日志固定落在这里，由 workflow 上传为 artifact。
ARTIFACT_DIR="$ROOT/.deliverable-it-logs"
rm -rf "${ARTIFACT_DIR}"
mkdir -p "${ARTIFACT_DIR}"

MSYS_NO_PATHCONV=1 docker run --rm --pull=never --entrypoint cat \
  "${LOOM_IMAGE}" packs/docgen/pipelines/docgen.yaml >"${TMP}/docgen.yaml"
python - "${TMP}/docgen.yaml" <<'PY'
import re
import sys

path = sys.argv[1]
text = open(path, encoding="utf-8").read()
text, engines = re.subn(
    r"(?m)^      search_engines:\n(?:        - [^\n]*\n)+",
    "      search_engines:\n        - mock\n",
    text,
)
text, downloads = re.subn(
    r"(?m)^      max_downloads: \d+$",
    "      max_downloads: 0",
    text,
)
if engines != 1 or downloads != 1:
    raise SystemExit(
        f"无法生成离线 docgen 流水线：search_engines={engines}, max_downloads={downloads}"
    )
open(path, "w", encoding="utf-8", newline="\n").write(text)
PY

MSYS_NO_PATHCONV=1 docker run --rm --pull=never --entrypoint cat \
  "${LOOM_IMAGE}" config.production.json >"${TMP}/config.production.json"
python - "${TMP}/config.production.json" <<'PY'
import json
import sys

path = sys.argv[1]
with open(path, encoding="utf-8") as f:
    config = json.load(f)
config.setdefault("researcher", {})["search_engines"] = ["mock"]
config.setdefault("fetcher", {})["max_downloads"] = 0
with open(path, "w", encoding="utf-8", newline="\n") as f:
    json.dump(config, f, ensure_ascii=False, indent=2)
    f.write("\n")
PY

MOCK_PID=""
CORPS_PID=""

if command -v cygpath >/dev/null 2>&1; then
  winpath() { cygpath -w "$1"; }
else
  winpath() { printf '%s' "$1"; }
fi

save_logs() {
  [ -d "${TMP}" ] || return 0
  mkdir -p "${ARTIFACT_DIR}"
  if [ -f "${TMP}/corps.log" ]; then
    sanitize <"${TMP}/corps.log" >"${ARTIFACT_DIR}/corps.log" || true
  fi
  if [ -f "${TMP}/mock-llm.log" ]; then
    sanitize <"${TMP}/mock-llm.log" >"${ARTIFACT_DIR}/mock-llm.log" || true
  fi
  docker logs "${PG}" 2>&1 | sanitize >"${ARTIFACT_DIR}/postgres.log" || true
  docker logs "${LOOM_ADMIN}" 2>&1 | sanitize >"${ARTIFACT_DIR}/nexusloom-admin.log" || true
  docker logs "${LOOM_WORKER}" 2>&1 | sanitize >"${ARTIFACT_DIR}/nexusloom-worker.log" || true
}

cleanup() {
  if [ -n "${CORPS_PID}" ]; then
    kill "${CORPS_PID}" 2>/dev/null || true
    wait "${CORPS_PID}" 2>/dev/null || true
  fi
  if [ -n "${MOCK_PID}" ]; then
    kill "${MOCK_PID}" 2>/dev/null || true
    wait "${MOCK_PID}" 2>/dev/null || true
  fi
  save_logs
  docker rm -f "${LOOM_WORKER}" "${LOOM_ADMIN}" "${PG}" >/dev/null 2>&1 || true
  docker network rm "${NET}" >/dev/null 2>&1 || true
  rm -rf "${TMP}"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

sanitize() {
  sed -E \
    -e 's#(://)[^:@/]+:[^:@/]+@#\1<redacted>@#g' \
    -e 's/(Authorization: Bearer )[^[:space:]]+/\1<redacted>/g' \
    -e 's/(API_KEY=)[^[:space:]]+/\1<redacted>/g' \
    -e "s/${LOOM_KEY}/<redacted>/g" \
    -e "s/${MOCK_KEY}/<redacted>/g" \
    -e "s/${WEBHOOK_KEY}/<redacted>/g" \
    -e "s/${PG_PASSWORD}/<redacted>/g" \
    -e "s/${JWT_SECRET}/<redacted>/g" \
    -e "s/${JWT_REFRESH_SECRET}/<redacted>/g" \
    -e "s/${BETTER_AUTH_SECRET}/<redacted>/g" \
    -e "s/${TEST_PASSWORD}/<redacted>/g"
}

wait_for() {
  local label="$1"
  local url="$2"
  local attempts="${3:-90}"
  for _ in $(seq 1 "${attempts}"); do
    if curl -sf "${url}" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  echo "[deliverable-it] ${label} 就绪超时" >&2
  return 1
}

echo "[deliverable-it] 临时目录: ${TMP}"
echo "[deliverable-it] 启动临时 PostgreSQL（端口 ${PG_PORT}）"
docker network create "${NET}" >/dev/null
MSYS_NO_PATHCONV=1 docker run -d --pull=never --name "${PG}" --network "${NET}" \
  -e POSTGRES_PASSWORD="${PG_PASSWORD}" \
  -e POSTGRES_DB=corps_it \
  -p "127.0.0.1:${PG_PORT}:5432" \
  postgres:18-alpine >/dev/null
pg_ready=""
for _ in $(seq 1 60); do
  if docker exec "${PG}" pg_isready -U postgres -d corps_it >/dev/null 2>&1; then
    pg_ready=1
    break
  fi
  # 容器若已退出（启动即崩），立即取证失败，不要空等 60 秒
  if [ "$(docker inspect -f '{{.State.Running}}' "${PG}" 2>/dev/null || true)" != "true" ]; then
    echo "[deliverable-it] PostgreSQL 容器未在运行，最近日志：" >&2
    docker logs "${PG}" 2>&1 | tail -50 >&2 || true
    exit 1
  fi
  sleep 1
done
if [ -z "${pg_ready}" ]; then
  echo "[deliverable-it] PostgreSQL 60 秒内未就绪，最近日志：" >&2
  docker logs "${PG}" 2>&1 | tail -50 >&2 || true
  exit 1
fi

echo "[deliverable-it] 启动本地确定性 mock LLM（端口 ${MOCK_PORT}）"
PYTHON_BIN="${PYTHON_BIN:-python}"
if ! command -v "${PYTHON_BIN}" >/dev/null 2>&1; then
  PYTHON_BIN=python3
fi
MOCK_LLM_HOST="${MOCK_LLM_HOST:-0.0.0.0}" \
MOCK_LLM_PORT="${MOCK_PORT}" \
"${PYTHON_BIN}" "${ROOT}/scripts/deliverable-mock-llm.py" \
  >"${TMP}/mock-llm.log" 2>&1 &
MOCK_PID=$!
wait_for "mock LLM" "http://127.0.0.1:${MOCK_PORT}/" 30 || {
  echo "[deliverable-it] mock LLM 启动日志：" >&2
  sanitize <"${TMP}/mock-llm.log" >&2 || true
  exit 1
}

echo "[deliverable-it] 启动 Nexusloom Admin API 与 worker（端口 ${LOOM_PORT}）"
STATE_WIN="$(winpath "${TMP}/state")"
VERSIONS_WIN="$(winpath "${TMP}/versions")"
OUTPUT_WIN="$(winpath "${TMP}/output")"
LOGS_WIN="$(winpath "${TMP}/logs")"
CHECKPOINTS_WIN="$(winpath "${TMP}/checkpoints")"
DATA_WIN="$(winpath "${TMP}/data")"
PIPELINE_WIN="$(winpath "${TMP}/docgen.yaml")"
CONFIG_WIN="$(winpath "${TMP}/config.production.json")"

MSYS_NO_PATHCONV=1 docker run -d --pull=never --name "${LOOM_ADMIN}" --network "${NET}" \
  --add-host host.docker.internal:host-gateway \
  -p "127.0.0.1:${LOOM_PORT}:8910" \
  -e ADMIN_API_KEY="${LOOM_KEY}" \
  -e ADMIN_API_PORT=8910 \
  -e LLM_API_URL="http://host.docker.internal:${MOCK_PORT}/v1/chat/completions" \
  -e LLM_MODEL=mock-local \
  -e LLM_API_KEY="${MOCK_KEY}" \
  -e LOOM_STATE_DIR=/app/bus_data \
  -e LOOM_VERSIONS_DIR=/app/versions \
  -v "${STATE_WIN}:/app/bus_data" \
  -v "${VERSIONS_WIN}:/app/versions" \
  -v "${OUTPUT_WIN}:/app/output" \
  -v "${LOGS_WIN}:/app/logs" \
  -v "${CHECKPOINTS_WIN}:/app/checkpoints" \
  -v "${DATA_WIN}:/app/data" \
  -v "${PIPELINE_WIN}:/app/packs/docgen/pipelines/docgen.yaml:ro" \
  -v "${CONFIG_WIN}:/app/config.production.json:ro" \
  "${LOOM_IMAGE}" -c config.production.json --admin --daemon >/dev/null

MSYS_NO_PATHCONV=1 docker run -d --pull=never --name "${LOOM_WORKER}" --network "${NET}" \
  --add-host host.docker.internal:host-gateway \
  -e ADMIN_API_KEY="${LOOM_KEY}" \
  -e LLM_API_URL="http://host.docker.internal:${MOCK_PORT}/v1/chat/completions" \
  -e LLM_MODEL=mock-local \
  -e LLM_API_KEY="${MOCK_KEY}" \
  -e LOOM_STATE_DIR=/app/bus_data \
  -e LOOM_VERSIONS_DIR=/app/versions \
  -v "${STATE_WIN}:/app/bus_data" \
  -v "${VERSIONS_WIN}:/app/versions" \
  -v "${OUTPUT_WIN}:/app/output" \
  -v "${LOGS_WIN}:/app/logs" \
  -v "${CHECKPOINTS_WIN}:/app/checkpoints" \
  -v "${DATA_WIN}:/app/data" \
  -v "${PIPELINE_WIN}:/app/packs/docgen/pipelines/docgen.yaml:ro" \
  -v "${CONFIG_WIN}:/app/config.production.json:ro" \
  "${LOOM_IMAGE}" -c config.production.json --worker --worker-id=corps-it-worker >/dev/null

wait_for "Nexusloom Admin API" "http://127.0.0.1:${LOOM_PORT}/health" 90

echo "[deliverable-it] 迁移并启动 Corps（端口 ${APP_PORT}）"
(
  cd "${WEB_DIR}"
  DATABASE_URL="postgresql://postgres:${PG_PASSWORD}@127.0.0.1:${PG_PORT}/corps_it" \
    npx prisma migrate deploy
)

(
  cd "${WEB_DIR}"
  export DATABASE_URL="postgresql://postgres:${PG_PASSWORD}@127.0.0.1:${PG_PORT}/corps_it"
  export NEXUSLOOM_URL="http://127.0.0.1:${LOOM_PORT}"
  export NEXUSLOOM_API_KEY="${LOOM_KEY}"
  export DELIVERABLE_WEBHOOK_SECRET="${WEBHOOK_KEY}"
  export DELIVERABLE_RECONCILE_STALE_MS=60000
  export JWT_ACCESS_SECRET="${JWT_SECRET}"
  export JWT_REFRESH_SECRET="${JWT_REFRESH_SECRET}"
  export BETTER_AUTH_SECRET="${BETTER_AUTH_SECRET}"
  export NEXT_PUBLIC_APP_URL="http://127.0.0.1:${APP_PORT}"
  export RATE_LIMIT_DISABLED=1
  exec node node_modules/next/dist/bin/next dev -p "${APP_PORT}"
) >"${TMP}/corps.log" 2>&1 &
CORPS_PID=$!
wait_for "Corps" "http://127.0.0.1:${APP_PORT}/api/health" 120 || {
  echo "[deliverable-it] Corps 启动日志：" >&2
  sanitize <"${TMP}/corps.log" >&2 || true
  exit 1
}

echo "[deliverable-it] 运行全链路集成测试"
set +e
(
  cd "${WEB_DIR}"
  TEST_BASE_URL="http://127.0.0.1:${APP_PORT}/api/v1" \
  DELIVERABLE_INTEGRATION=1 \
  NEXUSLOOM_URL="http://127.0.0.1:${LOOM_PORT}" \
  NEXUSLOOM_API_KEY="${LOOM_KEY}" \
  NEXUSLOOM_OUTPUT_DIR="${TMP}/output" \
  RATE_LIMIT_DISABLED=1 \
  npx vitest run tests/integration/deliverable-fullchain.test.ts
)
TEST_RC=$?
set -e

if [ "${TEST_RC}" -ne 0 ]; then
  echo "[deliverable-it] 测试失败，输出两个服务的相关日志（已脱敏）："
  echo "===== Corps 日志 ====="
  sanitize <"${TMP}/corps.log" || true
  echo "===== Nexusloom Admin 日志 ====="
  docker logs "${LOOM_ADMIN}" 2>&1 | sanitize || true
  echo "===== Nexusloom Worker 日志 ====="
  docker logs "${LOOM_WORKER}" 2>&1 | sanitize || true
  echo "===== mock LLM 日志 ====="
  sanitize <"${TMP}/mock-llm.log" || true
  exit "${TEST_RC}"
fi

echo "[deliverable-it] 全链路集成测试通过"
