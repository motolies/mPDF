#!/usr/bin/env bash
# 사전 빌드된 PDFium 바이너리를 src-tauri/libs/ 아래로 내려받습니다.
# 버전은 pdfium-render 의 `pdfium_8179` feature 와 맞춰 고정합니다.
# 사용법: scripts/fetch-pdfium.sh [mac-arm64|win-x64 ...]  (인자가 없으면 둘 다 받습니다)
set -euo pipefail

PDFIUM_VERSION="8179"
BASE_URL="https://github.com/bblanchon/pdfium-binaries/releases/download/chromium/${PDFIUM_VERSION}"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LIBS_DIR="${ROOT_DIR}/src-tauri/libs"

# 플랫폼 하나의 압축 파일을 내려받아 libs/<플랫폼>/ 에 풉니다.
# 이미 같은 버전이 풀려 있으면 건너뜁니다.
fetch_platform() {
  local platform="$1"
  local dest="${LIBS_DIR}/${platform}"
  local stamp="${dest}/.pdfium-version"

  if [[ -f "${stamp}" && "$(cat "${stamp}")" == "${PDFIUM_VERSION}" ]]; then
    echo "[fetch-pdfium] ${platform}: 이미 ${PDFIUM_VERSION} 버전입니다."
    return
  fi

  local tmp
  tmp="$(mktemp -d)"
  echo "[fetch-pdfium] ${platform}: 내려받는 중 (chromium/${PDFIUM_VERSION})"
  curl -fsSL "${BASE_URL}/pdfium-${platform}.tgz" -o "${tmp}/pdfium.tgz"

  rm -rf "${dest}"
  mkdir -p "${dest}"
  tar -xzf "${tmp}/pdfium.tgz" -C "${dest}"
  rm -rf "${tmp}"
  echo "${PDFIUM_VERSION}" > "${stamp}"
  echo "[fetch-pdfium] ${platform}: ${dest} 에 풀었습니다."
}

# 인자로 받은 플랫폼(없으면 기본 두 개)을 차례로 내려받습니다.
main() {
  local platforms=("$@")
  if [[ ${#platforms[@]} -eq 0 ]]; then
    platforms=("mac-arm64" "win-x64")
  fi
  for platform in "${platforms[@]}"; do
    fetch_platform "${platform}"
  done
}

main "$@"
