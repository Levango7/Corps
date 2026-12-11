#!/usr/bin/env bash
# Export one pinned Corps image tar for offline delivery.
# app and cron share the same image; only one tar is produced.
set -euo pipefail

usage() {
  cat >&2 <<'EOF'
Usage:
  export-offline-image.sh <VERSION> <IMAGE_REPO> <OUT_DIR> [DIGEST]
  export-offline-image.sh <VERSION> <DIGEST> <OUT_DIR>   # IMAGE_REPO uses default/env

Defaults:
  IMAGE_REPO=ghcr.io/levango7/corps
EOF
}

die() {
  echo "[export-offline-image] ERROR: $*" >&2
  exit 1
}

log() {
  echo "[export-offline-image] $*"
}

[[ $# -ge 3 && $# -le 4 ]] || { usage; exit 1; }

VERSION="$1"
DIGEST=""

# Accept "VERSION sha256:... OUT_DIR" as well as the explicit
# "VERSION IMAGE_REPO OUT_DIR [DIGEST]" order.
if [[ "${2:-}" == sha256:* ]]; then
  [[ $# -eq 3 ]] || { usage; exit 1; }
  DIGEST="$2"
  IMAGE_REPO="${IMAGE_REPO:-ghcr.io/levango7/corps}"
  OUT_DIR="$3"
else
  IMAGE_REPO="${2:-${IMAGE_REPO:-ghcr.io/levango7/corps}}"
  OUT_DIR="$3"
  DIGEST="${4:-}"
fi

[[ -n "${VERSION}" ]] || die "VERSION must not be empty"
[[ "${VERSION}" != "latest" ]] || die "VERSION must not be latest"
# 版本号不带 v 前缀：docker-publish 的 semver pattern 会剥 v，registry 上只有
# 0.10.0（v0.10.0 是 404）。这里重打的 RepoTags 必须与 registry tag 逐字一致，
# 否则 IMAGE_SOURCE=ghcr 的部署会 pull 一个不存在的引用。
[[ "${VERSION}" =~ ^([0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?|sha-[0-9a-f]{7,64})$ ]] ||
  die "VERSION must be semver without a v prefix, or sha-<hash>: ${VERSION}"
[[ -n "${IMAGE_REPO}" ]] || die "IMAGE_REPO must not be empty"
[[ -n "${OUT_DIR}" ]] || die "OUT_DIR must not be empty"

if [[ -n "${DIGEST}" ]]; then
  [[ "${DIGEST}" =~ ^sha256:[0-9a-f]{64}$ ]] ||
    die "DIGEST must match ^sha256:[0-9a-f]{64}$: ${DIGEST}"
fi

mkdir -p "${OUT_DIR}/images"
TAR_PATH="${OUT_DIR}/images/corps-app-cron-${VERSION}.tar"

if [[ -n "${DIGEST}" ]]; then
  # Pin the source by manifest digest, then give the local daemon the
  # controlled tag that docker save will carry into the tar.
  log "pulling pinned image ${IMAGE_REPO}@${DIGEST}"
  docker pull "${IMAGE_REPO}@${DIGEST}"
  log "tagging ${IMAGE_REPO}@${DIGEST} as ${IMAGE_REPO}:${VERSION}"
  docker tag "${IMAGE_REPO}@${DIGEST}" "${IMAGE_REPO}:${VERSION}"

  # Optional stronger source pinning (NOT implemented here: skopeo is not a
  # declared dependency). If owner chooses scheme B, replace the pull/tag/save
  # block above with:
  #   skopeo copy \
  #     "docker://${IMAGE_REPO}@${DIGEST}" \
  #     "docker-archive:${TAR_PATH}:${IMAGE_REPO}:${VERSION}"
else
  log "pulling ${IMAGE_REPO}:${VERSION}"
  docker pull "${IMAGE_REPO}:${VERSION}"
fi

log "saving ${IMAGE_REPO}:${VERSION} to ${TAR_PATH}"
docker save -o "${TAR_PATH}" "${IMAGE_REPO}:${VERSION}"
log "offline image tar ready: ${TAR_PATH}"
