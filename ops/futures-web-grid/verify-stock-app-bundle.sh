#!/usr/bin/env bash
# /opt/stock-app 배포 번들 검증 가드
# 목적: origin/main 기반 번들로 덮어쓸 때 로컬 운영 전용 워커(futures-web-grid)가
#       누락되어 watchdog TICK_STALE/PIPELINE_STALE 재시작 루프가 재발하는 것을 방지.
# 사용: verify-stock-app-bundle.sh [index.mjs 경로]
set -euo pipefail
TARGET="${1:-/opt/stock-app/api-server/dist/index.mjs}"
FAIL=0
require() {
  local marker="$1" label="$2"
  if grep -a -q "$marker" "$TARGET"; then
    echo "OK   $label"
  else
    echo "FAIL $label (marker missing: $marker)"
    FAIL=1
  fi
}
require 'futures-web-grid] worker started' 'futures-web-grid worker (거미줄 자동매매)'
require 'member-auto-trading-background' 'member auto-trading background worker'
require 'startCryptoLiveArmRenewer' 'crypto live arm renewer'
echo "--- runtime check ---"
if [ -f /opt/stock-app/data/futures-web-grid/live_positions.json ]; then
  AGE=$(( $(date +%s) - $(stat -c %Y /opt/stock-app/data/futures-web-grid/live_positions.json) ))
  echo "live_positions.json age = ${AGE}s"
  if [ "$AGE" -gt 300 ]; then echo "WARN tick stale >300s (워커 미기동 의심)"; FAIL=1; fi
fi
exit "$FAIL"
