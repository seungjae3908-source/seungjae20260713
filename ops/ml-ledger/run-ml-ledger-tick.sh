#!/usr/bin/env bash
# 관측 원장 10분 틱 — 4시장 후보를 원장에 기록하고, 결산하고, 필요하면 텔레그램으로 보고한다.
#
# 원칙:
#  - 주문 없음. 후보 파일 읽기 + 봉 조회 + 기록 + 알림만 한다.
#  - 로그인 정보는 /etc/ml-retrain.env (root 600) 만 쓴다.
#  - 실패는 그대로 로그에 남기고 종료코드로 알린다(조용히 삼키지 않는다).
set -uo pipefail

ROOT=/root/seungjae20260713
LOGDIR="$ROOT/ops/ml-ledger/logs"
mkdir -p "$LOGDIR" /opt/stock-app/data/ml

if [ -f /etc/ml-retrain.env ]; then
  set -a
  # shellcheck disable=SC1091
  . /etc/ml-retrain.env
  set +a
fi

MODE="${1:-none}"

cd "$ROOT/api-server" || exit 1
START=$(date +%s)
timeout 420 node scripts/ml-ledger-tick.mjs \
  --lanes KR,US,SPOT,FUTURES \
  --notify "$MODE" \
  --data-dir /opt/stock-app/data/ml \
  --candles-dir data/ml/candles \
  --login-id "${ML_LOGIN_ID:-}" \
  --login-pw "${ML_LOGIN_PW:-}" > "$LOGDIR/last-$MODE.json" 2>&1
CODE=$?
ELAPSED=$(( $(date +%s) - START ))

SUMMARY=$(node -e '
  const fs = require("node:fs");
  try {
    const body = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    process.stdout.write(JSON.stringify({
      newEntries: body.newEntries,
      notify: body.notify,
      totals: body.totals ? {
        entries: body.totals.entries, open: body.totals.open, closed: body.totals.closed,
      } : null,
    }));
  } catch {
    process.stdout.write(JSON.stringify({ parse: "FAILED" }));
  }
' "$LOGDIR/last-$MODE.json" 2>/dev/null)

printf '{"at":"%s","mode":"%s","exit":%d,"elapsedMs":%d,"summary":%s}\n' \
  "$(date -Iseconds)" "$MODE" "$CODE" "$((ELAPSED * 1000))" "${SUMMARY:-{\}}" >> "$LOGDIR/tick.jsonl"

# 로그 회전(최근 5000줄 유지).
if [ -f "$LOGDIR/tick.jsonl" ]; then
  tail -n 5000 "$LOGDIR/tick.jsonl" > "$LOGDIR/tick.jsonl.tmp" && mv "$LOGDIR/tick.jsonl.tmp" "$LOGDIR/tick.jsonl"
fi

# 승격 준비도 보고서 갱신 — 원장·모의 기록이 갱신될 때마다 체크리스트도 최신으로 둔다(주문 없음).
# 주의: 이 블록은 반드시 exit 앞에 있어야 한다(뒤에 두면 한 번도 실행되지 않는다).
timeout 60 node "$ROOT/ops/ml/promotion-report.mjs" --data-dir /opt/stock-app/data/ml >> "$LOGDIR/promotion.log" 2>&1
if [ -f "$LOGDIR/promotion.log" ]; then
  tail -n 2000 "$LOGDIR/promotion.log" > "$LOGDIR/promotion.log.tmp" && mv "$LOGDIR/promotion.log.tmp" "$LOGDIR/promotion.log"
fi

exit "$CODE"
