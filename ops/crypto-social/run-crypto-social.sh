#!/usr/bin/env bash
# 코인 소셜·뉴스 스냅샷 수집(시간별) — 조회·기록만 한다. 주문·실거래 플래그 없음.
set -uo pipefail
ROOT=/root/seungjae20260713
LOGDIR="$ROOT/ops/crypto-social/logs"
mkdir -p "$LOGDIR" /opt/stock-app/data/ml/social
cd "$ROOT/api-server" || exit 1
START=$(date +%s)
timeout 180 node scripts/crypto-social-collect.mjs --out-dir /opt/stock-app/data/ml/social > "$LOGDIR/last-run.json" 2>&1
CODE=$?
ELAPSED=$(( $(date +%s) - START ))
printf '{"at":"%s","exit":%d,"elapsedMs":%d,"result":%s}\n' \
  "$(date -Iseconds)" "$CODE" "$((ELAPSED * 1000))" "$(tr -d '\n' < "$LOGDIR/last-run.json" | head -c 500)" >> "$LOGDIR/runs.jsonl"
if [ -f "$LOGDIR/runs.jsonl" ]; then
  tail -n 2000 "$LOGDIR/runs.jsonl" > "$LOGDIR/runs.jsonl.tmp" && mv "$LOGDIR/runs.jsonl.tmp" "$LOGDIR/runs.jsonl"
fi
exit "$CODE"
