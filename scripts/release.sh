#!/usr/bin/env bash
# 호출한 위치와 관계없이 버전 준비·커밋·태그·검사·패키징을 순서대로 실행합니다.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
if [[ "${1:-}" == "--help" || "${1:-}" == "-h" ]]; then
  echo '사용법: ./scripts/release.sh [X.Y.Z] [--dry-run] [--keep-artifacts]'
  echo '새 버전: pnpm release 0.1.0'
  echo '현재 버전으로 패키징 또는 실패한 빌드 재시도: pnpm release'
  echo '깨끗한 작업 트리에서 시작하며 버전 변경만 자동 커밋합니다. 원격 push는 하지 않습니다.'
  echo '성공하면 target/ 의 빌드 산출물을 정리합니다. 남기려면 --keep-artifacts 를 붙입니다.'
  exit 0
fi
exec node scripts/release.mjs all "$@"
