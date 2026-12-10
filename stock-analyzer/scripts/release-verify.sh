#!/usr/bin/env bash
# 빌드 → 백업 → 배포 → 사이트 검증까지 한 번에. 실거래 스위치·PM2·DB는 건드리지 않는다.
set -uo pipefail
REPO=/root/seungjae20260713/stock-analyzer
LIVE=/opt/stock-app/stock-analyzer/dist/public
SITE=${SITE:-https://lsj119.com/}
TS=$(date +%Y%m%dT%H%M%S)
fail=0

echo "[1/5] 빌드"
( cd "$REPO" && npm run build >/tmp/release-build.log 2>&1 ) || { echo "FAIL 빌드"; tail -20 /tmp/release-build.log; exit 1; }

echo "[2/5] 백업"
cp -a "$LIVE" "/opt/stock-app/stock-analyzer/public.bak.deploy-$TS" || exit 1
echo "backup=public.bak.deploy-$TS"

echo "[3/5] 배포"
rsync -a --delete "$REPO/dist/public/" "$LIVE"/ || exit 1

echo "[4/5] 서빙 확인"
code=$(curl -s -o /dev/null -w '%{http_code}' "$SITE")
[ "$code" = "200" ] || { echo "FAIL http=$code"; fail=1; }
h1=$(md5sum "$REPO/dist/public/index.html" | cut -d' ' -f1)
h2=$(md5sum "$LIVE/index.html" | cut -d' ' -f1)
[ "$h1" = "$h2" ] && echo "index md5 일치" || { echo "FAIL index md5 불일치"; fail=1; }

echo "[5/5] 브라우저 확인"
( cd "$REPO" && node probe-check.mjs "$SITE" 2>&1 | grep -E '설정버튼|모달|ERRORS' ) || fail=1

[ "$fail" = "0" ] && echo "RESULT=PASS" || echo "RESULT=FAIL"
exit "$fail"
