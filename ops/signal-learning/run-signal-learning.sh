#!/usr/bin/env bash
# 신호 그림자 학습 틱 — 후보 결산(15분) + 메타 필터 재학습(1일 1회, --train 인자).
#
# 원칙:
#  - 주문 없음. 봉 조회 + 파일 기록만 한다.
#  - 실거래 플래그를 바꾸지 않는다(학습 필터는 관찰 후보를 거절 방향으로만 낮춘다).
#  - 로그인 정보는 /etc/ml-retrain.env (root 600) 만 쓴다.
#  - 실패는 그대로 로그에 남긴다.
set -uo pipefail

ROOT=/root/seungjae20260713
DATA=/opt/stock-app/data/ml/signal-shadow
LOGDIR="$ROOT/ops/signal-learning/logs"
mkdir -p "$LOGDIR" "$DATA"

if [ -f /etc/ml-retrain.env ]; then
  set -a
  # shellcheck disable=SC1091
  . /etc/ml-retrain.env
  set +a
fi

MODE="${1:-resolve}"
cd "$ROOT/api-server" || exit 1
START=$(date +%s)
timeout 420 node scripts/signal-shadow-tick.mjs \
  --action "$MODE" \
  --data-dir "$DATA" \
  --api-base http://127.0.0.1:8080 \
  --login-id "${ML_LOGIN_ID:-}" \
  --login-pw "${ML_LOGIN_PW:-}" > "$LOGDIR/last-$MODE.json" 2>&1
CODE=$?
ELAPSED=$(( $(date +%s) - START ))

SUMMARY=$(node -e '
  const fs = require("node:fs");
  try {
    const body = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    if (body.resolve) process.stdout.write(JSON.stringify({ resolved: body.resolve.resolvedNow, pending: body.resolve.pending, records: body.resolve.records }));
    else if (body.train) {
      const lanes = body.train.lanes || {};
      const verdicts = {};
      for (const [k, v] of Object.entries(lanes)) verdicts[k] = { verdict: v.verdict, labels: v.labels, active: v.active };
      process.stdout.write(JSON.stringify({ verdicts }));
    } else if (body.collect) {
      const lanes = body.collect.lanes || {};
      const summary = {};
      for (const [k, v] of Object.entries(lanes)) summary[k] = { ok: v.ok, cards: v.cards, alerts: v.alerts, error: v.error };
      process.stdout.write(JSON.stringify({ collect: summary }));
    } else process.stdout.write(JSON.stringify(body).slice(0, 400));
  } catch {
    process.stdout.write(JSON.stringify({ parse: "FAILED" }));
  }
' "$LOGDIR/last-$MODE.json" 2>/dev/null)

printf '{"at":"%s","mode":"%s","exit":%d,"elapsedMs":%d,"summary":%s}\n' \
  "$(date -Iseconds)" "$MODE" "$CODE" "$((ELAPSED * 1000))" "${SUMMARY:-{\}}" >> "$LOGDIR/tick.jsonl"

if [ -f "$LOGDIR/tick.jsonl" ]; then
  tail -n 5000 "$LOGDIR/tick.jsonl" > "$LOGDIR/tick.jsonl.tmp" && mv "$LOGDIR/tick.jsonl.tmp" "$LOGDIR/tick.jsonl"
fi
exit $CODE
