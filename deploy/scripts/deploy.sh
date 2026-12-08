#!/usr/bin/env bash
# =============================================================================
# deploy/scripts/deploy.sh — 一键升级（失败自动回滚）
# =============================================================================
# 固定序列（每步失败即中止；**只有第 5 步起**失败才自动调 rollback.sh）：
#   1. 跑 preflight.sh（不通过就不许动生产）
#   2. 记录当前 tag 到 deploy/VERSION.previous（回滚依据）
#   3. 触发一次备份（上线前留还原点；首装无 schema 可备，跳过）
#   4. 按 IMAGE_SOURCE 拉取 GHCR 或校验本地已加载镜像
#   5. docker compose up -d --no-deps app（首装：完整 up -d 拉起全栈）
#   6. 轮询健康检查，上限 120s
#   7a. 通过 → 写 VERSION，退出 0
#   7b. 失败 → 自动 rollback.sh，退出 1
#
# 为什么第 1–4 步失败**不**回滚：这四步都不改动运行中的生产——preflight 只读、
# VERSION.previous 是本地文件、备份只往备份目录写 .dump、pull 只动本地镜像缓存。
# 那些时刻线上还是好的，而 rollback.sh 的动作是镜像准备 + up -d --no-deps app，
# 只会把一个健康的 app 重启一遍，再打一行"已回滚，线上恢复到部署前状态"的误导日志。
# 因此自动回滚的装备点放在第 5 步（第一次真正改动运行态的命令）之前。
#
# 关于 --no-deps：只重建 app 容器，不动 db/redis/livekit。
# 误用（不带 --no-deps）会在 app 有新迁移时连带重建 db 容器——db 容器重建
# 本身不丢数据（数据在卷里），但会中断现有连接并触发不必要的重启窗口。
#
# ⛔ 本脚本**不回滚数据库**。prisma migrate deploy 只前滚不回退，
#    回退镜像 tag 不会还原 DB schema。详见 README §4「回滚盲点」。
#
# 用法：
#   bash deploy/scripts/deploy.sh                       # 用 .env.prod 的 CORPS_IMAGE_TAG
#   CORPS_IMAGE_TAG=0.2.1 bash deploy/scripts/deploy.sh # 临时指定 tag 部署
#   bash deploy/scripts/deploy.sh --skip-preflight      # 紧急场景（需在工单记录原因）
# =============================================================================

# shellcheck source=lib/common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

SKIP_PREFLIGHT=0
for arg in "$@"; do
  case "${arg}" in
    --skip-preflight) SKIP_PREFLIGHT=1 ;;
    -h|--help)
      # 打到第二个 `# ====` 分隔行为止，不写死行号——头部注释一改行号就漂
      sed -n '2,/^# ====/p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
      exit 0 ;;
    *) die 2 "未知参数：${arg}（用 --help 查看用法）" ;;
  esac
done

# 加载 deploy/.env.prod：CORPS_IMAGE_TAG / BACKUP_DIR 等都由这里来。
# ⛔ 历史上本脚本**从来没有**加载过 .env.prod（`git log -S load_prod_env --
#    deploy/scripts/deploy.sh` 为空）：preflight.sh 在它自己的进程里加载了，
#    deploy.sh 没有。于是按 README §0 的流程（preflight → deploy.sh）跑下来，
#    deploy.sh 第 2 步就因 CORPS_IMAGE_TAG 为空而 die；就算命令行补上 tag，
#    第 3 步又会因 BACKUP_DIR 为空而死。CI 也从不执行 deploy.sh，
#    这个缺口因此一直没被发现——部署链是"PR 全绿、合并后才炸"的典型。
# 放在参数解析之后：--help 不该要求 .env.prod 存在。
load_prod_env
validate_image_source

# 记录本次部署的起始 tag，供自动回滚使用
# 在任何可能失败的步骤之前赋值——若在赋值前就崩，自动回滚无据可依
DEPLOY_FROM_TAG=""
AUTO_ROLLBACK_ARMED=0
# 第 3 步备份成功后记下本次上线前快照的实际路径。
# 迁移失败时的恢复依据（见 trigger_rollback）：没有它，恢复输出只能指向
# "第 3 步的备份"，人在事故现场还得去备份目录里猜是哪一份。
PREDEPLOY_BACKUP=""

# 任何失败都触发回滚的 trap。
# 为什么用 trap 而不是逐步 if：部署中途的失败点不止"健康检查"一处
# （pull 失败、up 失败、VERSION 写入失败……），逐个包 if 迟早漏一个。
# 漏掉的那个就是"部署到一半失败且没人回滚"的事故。
on_error() {
  local exit_code=$?
  local line_no="$1"
  trap - ERR
  log_error "部署在第 ${line_no} 行失败（退出码 ${exit_code}）"
  if (( AUTO_ROLLBACK_ARMED == 1 )); then
    trigger_rollback "部署中断（第 ${line_no} 行，退出码 ${exit_code}）"
  else
    log_warn "未装备自动回滚（失败发生在任何生产变更之前，线上未被改动）"
  fi
  exit "${exit_code}"
}
trap 'on_error $LINENO' ERR

trigger_rollback() {
  local reason="$1"
  log_step "触发自动回滚：${reason}"
  local rb="${CORPS_SCRIPTS_DIR}/rollback.sh"
  if [[ -x "${rb}" || -f "${rb}" ]]; then
    if CORPS_IMAGE_TAG="${DEPLOY_FROM_TAG}" bash "${rb}"; then
      log_error "已回滚到 ${DEPLOY_FROM_TAG}，线上恢复到部署前状态"
      log_error "⛔ 数据库未回滚。prisma migrate deploy 在容器启动时执行（web/docker/entrypoint.sh），"
      log_error "   迁移失败或部分成功都会让 schema 与旧代码不匹配。恢复路径（两步）："
      log_error "   1) 回退镜像：CORPS_IMAGE_TAG=${DEPLOY_FROM_TAG} bash deploy/scripts/rollback.sh（本次已自动执行）"
      log_error "   2) 恢复数据库：先 bash deploy/scripts/restore.sh --dry-run ${PREDEPLOY_BACKUP:-<备份目录下最新的 corps_predeploy_*.dump>} 验证，"
      log_error "      再 bash deploy/scripts/restore.sh --force <同一文件>。完整 SOP：docs/runbook-migration-rollback.md"
    else
      log_error "⛔ 自动回滚失败。线上状态未知，需立即人工介入："
      log_error "   1. docker compose ps / docker logs corps-app --tail 50"
      log_error "   2. 手动执行：CORPS_IMAGE_TAG=${DEPLOY_FROM_TAG} bash deploy/scripts/rollback.sh"
      log_error "   3. 恢复数据库：bash deploy/scripts/restore.sh --dry-run ${PREDEPLOY_BACKUP:-${BACKUP_DIR:-/opt/corps/backups} 下最新 corps_predeploy_*.dump}"
      log_error "   4. 完整 SOP：docs/runbook-migration-rollback.md"
    fi
  else
    log_error "找不到回滚脚本 ${rb}"
  fi
}

# local 模式离线包校验：完整性 → 版本一致 → 清单/digest 一致。
# 只校验、不 docker load：装载是可逆性敏感动作，必须由操作者显式执行。
verify_offline_bundle() {
  local tag="$1"
  local bundle="${OFFLINE_BUNDLE_DIR:-}"
  local bundle_version manifest_check

  [[ -n "${bundle}" && -d "${bundle}" ]] || die 2 "IMAGE_SOURCE=local 要求 OFFLINE_BUNDLE_DIR 非空且目录存在（当前：${bundle:-<空>}）"

  [[ -f "${bundle}/SHA256SUMS" ]] || die 2 "离线包缺少 SHA256SUMS：${bundle}"
  if ! (cd "${bundle}" && sha256sum -c SHA256SUMS); then
    die 1 "离线包 SHA256SUMS 校验失败（未动生产，不回滚）"
  fi

  [[ -f "${bundle}/VERSION" ]] || die 2 "离线包缺少 VERSION：${bundle}"
  bundle_version="$(tr -d '\r\n' < "${bundle}/VERSION")"
  [[ "${bundle_version}" == "${tag}" ]] || die 2 "离线包 VERSION=${bundle_version:-<空>} 与 CORPS_IMAGE_TAG=${tag} 不一致"

  [[ -f "${bundle}/manifest.json" ]] || die 2 "离线包缺少 manifest.json：${bundle}"
  [[ -f "${bundle}/IMAGE-DIGESTS.txt" ]] || die 2 "离线包缺少 IMAGE-DIGESTS.txt：${bundle}"

  manifest_check="$(python3 -c '
import json, os, re, sys

bundle, tag, repo = sys.argv[1], sys.argv[2], sys.argv[3]
try:
    with open(os.path.join(bundle, "manifest.json"), encoding="utf-8") as fh:
        manifest = json.load(fh)
except Exception as exc:
    sys.stderr.write("manifest.json 解析失败: %s\n" % exc)
    sys.exit(1)

app = manifest.get("app") or {}
m_repo, m_tag, m_digest = app.get("repo"), app.get("tag"), app.get("digest")
if not all(isinstance(v, str) and v for v in (m_repo, m_tag, m_digest)):
    sys.stderr.write("manifest.json.app 缺少 repo/tag/digest\n")
    sys.exit(1)
if m_repo != repo:
    sys.stderr.write("manifest.app.repo 与 CORPS_IMAGE_REPO 不一致: %s vs %s\n" % (m_repo, repo))
    sys.exit(1)
if m_tag != tag:
    sys.stderr.write("manifest.app.tag 与 CORPS_IMAGE_TAG 不一致: %s vs %s\n" % (m_tag, tag))
    sys.exit(1)
if not re.fullmatch(r"sha256:[0-9a-f]{64}", m_digest):
    sys.stderr.write("manifest.app.digest 格式非法: %s\n" % m_digest)
    sys.exit(1)

matched = 0
try:
    with open(os.path.join(bundle, "IMAGE-DIGESTS.txt"), encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            parts = line.split()
            if len(parts) < 3:
                continue
            if parts[0] != m_repo or parts[1] != m_tag:
                continue
            matched += 1
            if parts[2] != m_digest:
                sys.stderr.write("IMAGE-DIGESTS.txt digest 与 manifest 不一致: %s\n" % parts[2])
                sys.exit(1)
except Exception as exc:
    sys.stderr.write("IMAGE-DIGESTS.txt 读取失败: %s\n" % exc)
    sys.exit(1)

if matched == 0:
    sys.stderr.write("IMAGE-DIGESTS.txt 未找到 app repo/tag 对应行\n")
    sys.exit(1)
print("manifest/IMAGE-DIGESTS 校验通过")
' "${bundle}" "${tag}" "${CORPS_IMAGE_REPO}")" || die 1 "离线包清单校验失败（未动生产，不回滚）"
  log_ok "${manifest_check}"
}

# ── 1. preflight ─────────────────────────────────────────────────────────────
if (( SKIP_PREFLIGHT == 0 )); then
  log_step "1/7 部署前置校验"
  if ! bash "${CORPS_SCRIPTS_DIR}/preflight.sh"; then
    die 1 "preflight 未通过，拒绝部署（--skip-preflight 可强制跳过，但需在工单记录原因）"
  fi
else
  log_warn "1/7 已跳过 preflight（--skip-preflight）——请确认这是有意为之并已记录原因"
fi

# ── 2. 记录当前版本 ──────────────────────────────────────────────────────────
# 必须放在"动生产"之前。这是回滚的唯一依据，写晚了就永远不知道该退回哪。
log_step "2/7 记录当前版本"
DEPLOY_FROM_TAG="$(read_current_version)"
if [[ -z "${DEPLOY_FROM_TAG}" || "${DEPLOY_FROM_TAG}" == "none" ]]; then
  # 首次部署：VERSION 为空，尝试从运行中的容器反查实际镜像 tag
  _running="$(docker inspect --format '{{.Config.Image}}' corps-app 2>/dev/null || true)"
  if [[ -n "${_running}" ]]; then
    DEPLOY_FROM_TAG="${_running##*:}"
    log_warn "deploy/VERSION 为空，从运行中容器反查到当前 tag：${DEPLOY_FROM_TAG}"
  else
    log_warn "deploy/VERSION 为空且无运行中的 corps-app 容器——按首次部署处理，本次失败无镜像可回滚"
  fi
fi
printf '%s\n' "${DEPLOY_FROM_TAG}" > "${CORPS_VERSION_FILE}.previous"
log_ok "当前版本：${DEPLOY_FROM_TAG}（已写入 deploy/VERSION.previous）"

TARGET_TAG="${CORPS_IMAGE_TAG:-}"
if [[ -z "${TARGET_TAG}" ]]; then
  die 2 "CORPS_IMAGE_TAG 未设置，无法确定部署目标"
fi
if [[ "${TARGET_TAG}" == "${DEPLOY_FROM_TAG}" ]]; then
  log_warn "目标 tag 与当前版本相同（${TARGET_TAG}）——通常意味着 VERSION 未更新或是空转部署"
fi
log_ok "目标版本：${TARGET_TAG}"

# ── 3. 上线前备份 ────────────────────────────────────────────────────────────
# 为什么不直接部署：镜像 tag 回退只回退代码。schema 变了就是不可逆的，
# 那一刻唯一的还原点就是这次部署前的备份。
# 顺序在镜像准备之前：备份要早于任何状态变更，否则"备份"里可能已含新 schema。
#
# ⛔ 本步骤失败**不回滚**：此刻还没碰过生产（镜像准备 / up 都在后面），
#    而 rollback.sh 的动作是镜像准备 + up -d --no-deps app —— 那只会把一个
#    健康活着的 app 重启一遍，再打一行"已回滚，线上恢复到部署前状态"的误导日志。
#    备份失败时线上本来就是好的，回滚是纯破坏。直接退出即可。
log_step "3/7 上线前备份"
_bdir="${BACKUP_DIR:-}"
if [[ -z "${_bdir}" || ! -d "${_bdir}" ]]; then
  die 1 "备份目录不可用：${_bdir:-<未设置>}（未动生产，直接退出，不回滚）"
fi

# db 是否在跑。判据用容器名 corps-db（根 compose 的 container_name，overlay 不改名）。
_db_up=0
if docker ps --format '{{.Names}}' 2>/dev/null | grep -qx 'corps-db'; then
  _db_up=1
fi

# 首装判定：**VERSION 为空且 db 没在跑**，两个条件都要满足。
#   VERSION 空但 db 在跑 → 版本文件被误删，按升级流程走（不重启一个活着的库）
#   VERSION 有值但 db 没跑 → 库挂了，紧接着拦下（没有 schema 可备，不许上线）
_first_install=0
if [[ -z "${DEPLOY_FROM_TAG}" || "${DEPLOY_FROM_TAG}" == "none" ]]; then
  if (( _db_up == 1 )); then
    log_warn "deploy/VERSION 为空但 corps-db 在运行——版本记录可能被误删，按升级流程处理"
  else
    _first_install=1
  fi
fi

if (( _first_install == 1 )); then
  # 首装没有 schema 可备。历史上这里无条件 exec pg_dump，而 exec 要求 db 在跑，
  # 于是干净机器上的首次部署 100% 死在这一步（README §0 的流程在 deploy.sh
  # 之前没有任何 up）——表现成"备份失败 + 回滚"，把首装变成事故。
  log_warn "首次部署（VERSION 为空且 corps-db 未运行）：跳过上线前备份——首装没有 schema 可备"
  log_warn "  第 5 步将完整拉起全部服务（含 db）；首装失败没有旧版本可回滚，需人工介入"
elif (( _db_up == 0 )); then
  die 1 "corps-db 未运行，而 deploy/VERSION=${DEPLOY_FROM_TAG} 表明这不是首次部署——
       库不在就没法备 schema，此时上线等于放弃唯一的 schema 还原点。
       先查库：docker compose ... ps db && docker logs corps-db --tail 30"
else
  # 先捕获实际文件名再写：清理时必须删掉「真正写出的那个文件」。
  # 旧写法写入 *.sql.gz 却 rm *.sql.gz.tmp，通配符不匹配，清理从未生效。
  # 2026-10-13 恢复演练重构：改用 pg_dump --format=custom（与每日备份同格式）。
  # 原 pg_dumpall | gzip 有两个致命问题（演练实测）：① restore.sh 的灌库命令
  # `psql --force` 是非法选项——这条恢复链从未工作过，只是失败得足够响亮
  # （一个核心表都灌不进 → 判据红）；② pg_dumpall 产物含 `\connect <生产库>`,
  # 一旦灌库参数修好，--dry-run 会切到生产库写数据，与"生产库零接触"承诺相悖。
  # custom 格式单库 dump：恢复走 pg_restore、无 \connect 隐患、可选择性恢复，
  # 且与 backup 容器的每日产物按同一套 restore 路径验证过（演练 dry-run 通过）。
  _bak="${_bdir}/corps_predeploy_$(date +%Y%m%d_%H%M%S).dump"
  # stderr 落到临时文件而不是 /dev/null：备份失败时"pg_dump 失败"这句话
  # 本身不提供任何可行动信息（是权限？连接？卷满？），排查得手工重跑一遍。
  _err_log="$(mktemp 2>/dev/null || echo "${_bak}.err")"
  if ! corpse_compose exec -T db sh -c \
       'pg_dump --format=custom --no-owner -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-corps}"' \
       > "${_bak}" 2>"${_err_log}"; then
    # pg_dump 失败时清掉半截文件：留下一个 0 字节或截断的 .dump，
    # 将来 restore.sh 拿它恢复会得到一个"看起来有文件、实则残缺"的假安全感
    rm -f "${_bak}" 2>/dev/null || true
    log_error "pg_dump 失败，stderr 末尾 5 行："
    tail -n 5 "${_err_log}" 2>/dev/null | while IFS= read -r _l; do log_error "  ${_l}"; done
    rm -f "${_err_log}" 2>/dev/null || true
    die 1 "上线前备份失败——未动生产，直接退出，不回滚"
  fi
  rm -f "${_err_log}" 2>/dev/null || true
  _bf="$(ls -t "${_bdir}"/corps_predeploy_*.dump 2>/dev/null | head -1)"
  _bf_size="$(du -h "${_bf}" 2>/dev/null | cut -f1 || echo '?')"
  PREDEPLOY_BACKUP="${_bf}"
  log_ok "备份完成：${_bf}（${_bf_size}）"
fi

# ── 4. 准备镜像 ──────────────────────────────────────────────────────────────
if [[ "${IMAGE_SOURCE}" == "local" ]]; then
  verify_offline_bundle "${TARGET_TAG}"
  log_step "4/7 校验本地镜像 ghcr.io/levango7/corps:${TARGET_TAG}（IMAGE_SOURCE=local，不访问 GHCR）"
else
  log_step "4/7 拉取镜像 ghcr.io/levango7/corps:${TARGET_TAG}"
  log_warn "GHCR 在国内访问不稳定；若此处超时，先配置镜像加速再重试（README §3）"
fi
# 镜像准备只动本地镜像缓存，没碰运行中的容器——不需要回滚
if ! pull_or_load_app "${TARGET_TAG}"; then
  die 1 "镜像准备失败（未动生产，不回滚）"
fi
log_ok "镜像就绪"

# ── 5. 起 app 容器 ───────────────────────────────────────────────────────────
# 自动回滚的装备点：必须卡在"第一次真正改动运行态的命令"之前。
# 放在更早（如备份之前）是错的：那些时刻线上还是好的，回滚只会重启一个
# 健康的 app（见第 3 步与文件头的说明）。
AUTO_ROLLBACK_ARMED=1
if (( _first_install == 1 )); then
  # 首装：栈里什么都没有，--no-deps 没有任何保护对象；且 db 不起来 app 连不上库，
  # 健康检查必红。完整拉起全部服务（db/redis/livekit/caddy/app/cron/backup）。
  # 镜像已在第 4 步就绪（app 与 cron 同镜像），这里不会现场 build。
  log_step "5/7 首次部署：完整拉起全部服务"
  if ! corpse_compose up -d; then
    die 1 "首次部署起栈失败（没有旧版本可回滚）——查：docker compose ... ps && docker logs <起不来的服务> --tail 50"
  fi
  log_ok "全部服务已拉起"
else
  log_step "5/7 重建 app 容器（--no-deps，不动 db/redis）"
  # 不加 --no-deps 会连带重建 db 容器：数据在卷里不会丢，但会中断所有连接
  # 并拉长重启窗口。app 有新迁移时 db 也不需要重建。
  if ! corpse_compose up -d --no-deps app; then
    die 1 "app 容器启动失败"
  fi
  log_ok "app 容器已重建"
fi

# ── 6. 健康检查轮询 ──────────────────────────────────────────────────────────
log_step "6/7 健康检查（上限 ${CORPS_HEALTH_TIMEOUT}s）"
_probe_url="${HEALTHCHECK_URL:-http://127.0.0.1/api/health}"
if ! health_poll "${_probe_url}" "${CORPS_HEALTH_TIMEOUT}"; then
  log_error "新版本健康检查未通过"
  trigger_rollback "新版本 ${TARGET_TAG} 健康检查未通过"
  exit 1
fi

# ── 7. 收尾 ──────────────────────────────────────────────────────────────────
log_step "7/7 更新版本记录"
write_current_version "${TARGET_TAG}"
log_ok "deploy/VERSION 已更新为 ${TARGET_TAG}"

# 备份链路自检（2026-10-13 恢复演练教训）：此前"每天有没有备份在跑"
# 没有任何一步在查——备份容器在开发机上被 SIGKILL 后无人拉起、每日备份
# 静默停摆了一整段。deploy/README 的"§7 确认定时备份已落地"是人工项，
# 这里把它变成部署输出里的机器判据（容器在跑 + 备份目录可读）。
# 注：backup.sh 是"先备后睡"（while true: dump; sleep 86400），所以
# 部署后一分钟内应出现首份 .dump；首次部署当场没有属正常，以容器状态为准。
log_step "7/7·附 备份链路自检"
if docker ps --format '{{.Names}}' 2>/dev/null | grep -q '^corps-backup$'; then
  log_ok "备份容器在跑（corps-backup）"
  _n="$(find "${BACKUP_DIR:-/opt/corps/backups}" -maxdepth 1 -name 'corps-*.dump' 2>/dev/null | wc -l | tr -d ' ')"
  log_info "每日备份（corps-*.dump）现有 ${_n} 份；备份目录：${BACKUP_DIR:-/opt/corps/backups}"
  log_info "建议 24h 内复核一次：bash deploy/scripts/restore.sh --list"
else
  log_warn "⛔ 备份容器未运行——每日备份不会发生。排查：docker logs corps-backup --tail 20"
  log_warn "   恢复：docker compose --env-file deploy/.env.prod up -d backup"
fi

trap - ERR

printf '\n%s  部署成功：%s → %s%s\n' "${_C_BLD}${_C_GRN}" "${DEPLOY_FROM_TAG}" "${TARGET_TAG}" "${_C_RST}" >&2
printf '\n' >&2
printf '  ⚠ 回滚提醒：镜像已回退，但 prisma migrate deploy 只前滚不回退。\n' >&2
printf '    若本次上线含数据库迁移，请确认其可逆性（README §4）。\n' >&2
printf '    如需回滚：bash deploy/scripts/rollback.sh\n\n' >&2
exit 0
