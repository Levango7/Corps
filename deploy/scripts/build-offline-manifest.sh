#!/usr/bin/env bash
# Build the offline delivery metadata in the fixed order required by SOP §4.4:
# VERSION -> IMAGE-DIGESTS.txt -> manifest.json -> LOAD.md -> SHA256SUMS
set -euo pipefail

usage() {
  cat >&2 <<'EOF'
Usage: build-offline-manifest.sh <VERSION> <REF> <COMMIT_SHA> <DIGEST> <OUT_DIR>
EOF
}

die() {
  echo "[build-offline-manifest] ERROR: $*" >&2
  exit 1
}

log() {
  echo "[build-offline-manifest] $*"
}

[[ $# -eq 5 ]] || { usage; exit 1; }

VERSION="$1"
REF="$2"
COMMIT_SHA="$3"
DIGEST="$4"
OUT_DIR="$5"

[[ -n "${VERSION}" ]] || die "VERSION must not be empty"
[[ "${VERSION}" != "latest" ]] || die "VERSION must not be latest"
[[ "${VERSION}" =~ ^(v[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?|sha-[0-9a-f]{7,64})$ ]] ||
  die "VERSION must be v* semver or sha-<hash>: ${VERSION}"

# Keep interpolated values safe inside the JSON heredoc.
[[ "${REF}" =~ ^[A-Za-z0-9._/@+-]+$ ]] || die "REF has unsupported characters: ${REF}"
[[ "${COMMIT_SHA}" =~ ^[0-9a-f]{7,40}$ ]] || die "COMMIT_SHA must be a hex sha: ${COMMIT_SHA}"
[[ "${DIGEST}" =~ ^sha256:[0-9a-f]{64}$ ]] ||
  die "DIGEST must match ^sha256:[0-9a-f]{64}$: ${DIGEST}"
[[ -n "${OUT_DIR}" ]] || die "OUT_DIR must not be empty"

mkdir -p "${OUT_DIR}/images"
BUILT_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

log "writing VERSION"
printf '%s\n' "${VERSION}" > "${OUT_DIR}/VERSION"

log "writing IMAGE-DIGESTS.txt"
cat > "${OUT_DIR}/IMAGE-DIGESTS.txt" <<EOF
# repo tag digest source
ghcr.io/levango7/corps ${VERSION} ${DIGEST} build-push-action.outputs.digest
ghcr.io/levango7/corps ${VERSION} ${DIGEST} app-and-cron-same-image
EOF

log "writing manifest.json"
cat > "${OUT_DIR}/manifest.json" <<EOF
{
  "schema": "corps.offline.manifest.v1",
  "version": "${VERSION}",
  "ref": "${REF}",
  "commit_sha": "${COMMIT_SHA}",
  "built_at": "${BUILT_AT}",
  "image_source": "ghcr",
  "app": {
    "repo": "ghcr.io/levango7/corps",
    "tag": "${VERSION}",
    "digest": "${DIGEST}",
    "tar": "images/corps-app-cron-${VERSION}.tar"
  },
  "cron": {
    "same_image_as": "app"
  },
  "sidecar": {
    "in_scope": false,
    "reason": "not included in W2 delivery scope",
    "tar": null,
    "digest": null
  },
  "delivery": {
    "sha256_file": "SHA256SUMS",
    "digest_file": "IMAGE-DIGESTS.txt",
    "load_instructions": "LOAD.md"
  }
}
EOF

log "writing LOAD.md"
cat > "${OUT_DIR}/LOAD.md" <<'EOF'
# 离线镜像包加载说明

1. 断网后确认无 GHCR 访问。
2. 执行 `sha256sum -c SHA256SUMS` 校验全部文件。
3. 核对 `IMAGE-DIGESTS.txt` 与 `manifest.json` 的 `app.digest` 一致。
4. 执行 `docker load -i images/corps-app-cron-<version>.tar`。
5. 按 `deploy.sh IMAGE_SOURCE=local` 流程部署，镜像 tag 取自 `VERSION`，禁止 `latest`。
6. 回滚时只使用本包或已保留版本包，不重新 `docker pull`。
7. 本离线包不提供 sidecar，部署时不得自动启用未交付镜像。
EOF

log "writing SHA256SUMS (excluding itself)"
(
  cd "${OUT_DIR}"
  find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS
)

log "offline metadata ready in ${OUT_DIR}"
