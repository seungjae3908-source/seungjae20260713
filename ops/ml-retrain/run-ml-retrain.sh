#!/usr/bin/env bash
# ML 24시간 순환 재학습 — 워크포워드 + 비용 백테스트를 계속 돌려 레지스트리를 갱신한다.
#
# 원칙:
#  - 이 스크립트는 주문을 내지 않는다(조회 API만 호출). 실주문 경로와 무관하다.
#  - 로그인 정보는 /etc/ml-retrain.env (root 600) 에만 둔다. 실패는 그대로 로그에 남긴다.
#  - 레지스트리는 append-only. 20MB 를 넘으면 월 단위 파일로 옮겨 보관한다(삭제하지 않는다).
set -uo pipefail

ROOT=/root/seungjae20260713
APP=/opt/stock-app/data/ml
OUT="$APP/ml-models.jsonl"
LOGDIR="$ROOT/ops/ml-retrain/logs"
mkdir -p "$LOGDIR" "$APP"

if [ -f /etc/ml-retrain.env ]; then
  set -a
  # shellcheck disable=SC1091
  . /etc/ml-retrain.env
  set +a
fi

# 레지스트리 회전 — 크기만 보고 월 파일로 옮긴다.
if [ -f "$OUT" ]; then
  SIZE=$(stat -c %s "$OUT" 2>/dev/null || echo 0)
  if [ "$SIZE" -gt 20000000 ]; then
    mv "$OUT" "$OUT.$(date +%Y%m%d%H%M).jsonl"
  fi
fi

# 4시장 유니버스 — 30분마다 2개씩, 12슬롯(6시간)이면 전 종목 한 바퀴.
UNIVERSE=(
  "KR:005930:1D" "KR:000660:1D" "KR:035420:1D" "KR:005380:1D"
  "KR:051910:1D" "KR:207940:1D" "US:NVDA:1D" "US:AAPL:1D"
  "US:MSFT:1D" "US:AMD:1D" "US:TSLA:1D" "US:META:1D"
  "US:AMZN:1D" "US:GOOGL:1D" "UPBIT:KRW-BTC:4H" "UPBIT:KRW-ETH:4H"
  "UPBIT:KRW-SOL:4H" "UPBIT:KRW-XRP:4H" "BITGET:BTCUSDT:1H" "BITGET:ETHUSDT:1H"
  "BITGET:SOLUSDT:1H" "BITGET:XRPUSDT:1H"
)

SLOT=$(( ($(date +%s) / 1800) % 12 ))
COUNT=${#UNIVERSE[@]}

cd "$ROOT/api-server" || exit 1

for offset in 0 1; do
  IDX=$(( (SLOT * 2 + offset) % COUNT ))
  ITEM=${UNIVERSE[$IDX]}
  MARKET=${ITEM%%:*}
  REST=${ITEM#*:}
  SYMBOL=${REST%%:*}
  TF=${REST##*:}
  START=$(date +%s)
  # 코인은 백필 캐시를 우선 쓰고(거래소 1회 200봉 제한 회피), 롱·숏을 모두 학습한다.
  case "$MARKET" in
    BITGET) DIRECTIONS="long,short" ;;
    UPBIT) DIRECTIONS="long" ;;
    *) DIRECTIONS="long" ;;
  esac
  timeout 420 node scripts/ml-train.mjs \
    --symbols "${MARKET}:${SYMBOL}" \
    --timeframes "$TF" \
    --login-id "${ML_LOGIN_ID:-}" \
    --login-pw "${ML_LOGIN_PW:-}" \
    --candles-dir data/ml/candles \
    --directions "$DIRECTIONS" \
    --backtest \
    --models-dir data/ml/models \
    --out "$OUT" > "$LOGDIR/last-$MARKET-$SYMBOL.json" 2>&1
  CODE=$?
  ELAPSED=$(( $(date +%s) - START ))
  RESULT=$(node -e '
    const fs = require("node:fs");
    try {
      const body = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const row = (body.summary || [])[0] || {};
      const bt = row.backtest && row.backtest.chosen ? row.backtest.chosen : null;
      process.stdout.write(JSON.stringify({
        ok: row.ok ?? false,
        reason: row.reason ?? null,
        verdict: row.verdict ?? null,
        auc: row.pooledAuc ?? null,
        calibration: row.calibration ?? null,
        backtest: bt ? { trades: bt.trades, expectancyPct: bt.expectancyPct, verdict: bt.verdict } : null,
      }));
    } catch {
      process.stdout.write(JSON.stringify({ ok: false, reason: "PARSE_FAILED" }));
    }
  ' "$LOGDIR/last-$MARKET-$SYMBOL.json" 2>/dev/null)
  printf '{"at":"%s","label":"%s:%s:%s","exit":%d,"elapsedMs":%d,"result":%s}\n' \
    "$(date -Iseconds)" "$MARKET" "$SYMBOL" "$TF" "$CODE" "$((ELAPSED * 1000))" "${RESULT:-{\}}" >> "$LOGDIR/retrain.jsonl"
done

# 학습 직후 '오늘의 관측 후보'를 다시 계산한다(주문 아님).
for LANE in US KR SPOT FUTURES; do
  timeout 180 node scripts/ml-score.mjs --lane "$LANE" --models-dir data/ml/models --out-dir /opt/stock-app/data/ml \
    --candles-dir data/ml/candles \
    --login-id "${ML_LOGIN_ID:-}" --login-pw "${ML_LOGIN_PW:-}" > "$LOGDIR/score-$LANE.json" 2>&1
  SIZE=$(stat -c %s "$LOGDIR/score-$LANE.json" 2>/dev/null || echo 0)
  printf '{"at":"%s","lane":"%s","scoreBytes":%d}\n' "$(date -Iseconds)" "$LANE" "$SIZE" >> "$LOGDIR/score.jsonl"
done

# 로그 회전(최근 5000줄만 남긴다).
if [ -f "$LOGDIR/retrain.jsonl" ]; then
  tail -n 5000 "$LOGDIR/retrain.jsonl" > "$LOGDIR/retrain.jsonl.tmp" && mv "$LOGDIR/retrain.jsonl.tmp" "$LOGDIR/retrain.jsonl"
fi
