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
# 版本号不带 v 前缀（同 export-offline-image.sh：registry tag 就是 0.10.0）。
[[ "${VERSION}" =~ ^([0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?|sha-[0-9a-f]{7,64})$ ]] ||
  die "VERSION must be semver without a v prefix, or sha-<hash>: ${VERSION}"

# 制品版本与 tag 只有一种对应关系：0.10.0 <-> v0.10.0。
# 手工调用本脚本时若传了不一致的组合，包内 manifest.version 与 manifest.ref
# 会互相矛盾——验收时 sha256 全对，但它对不上任何真实 tag。
if [[ "${REF}" == refs/tags/* ]]; then
  [[ "${REF}" == "refs/tags/v${VERSION}" ]] ||
    die "REF must be refs/tags/v${VERSION} when REF is a tag (got ${REF})"
fi

# Keep interpolated values safe inside the JSON heredoc.
# REF 可能是带 tag 的完整引用（如 ghcr.io/levango7/corps:v0.9.1），冒号须放行；
# 这里只做 JSON heredoc 的字符串插值，不含 shell 元字符即可（冒号置于字符类末尾）。
[[ "${REF}" =~ ^[A-Za-z0-9._/@+:-]+$ ]] || die "REF has unsupported characters: ${REF}"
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
  : > SHA256SUMS
  # Git Bash 大 env 下 xargs -0 会报 "environment is too large for exec"；
  # NUL 分隔 + while 循环逐个算，避开 argv/env 大小限制，输出格式不变。
  while IFS= read -r -d '' f; do
    sha256sum "$f" >> SHA256SUMS
  done < <(find . -type f ! -name SHA256SUMS -print0 | sort -z)
)

log "offline metadata ready in ${OUT_DIR}"
