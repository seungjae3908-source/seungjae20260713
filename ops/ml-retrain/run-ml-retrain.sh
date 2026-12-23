#!/usr/bin/env bash
# ML 24시간 순환 재학습 — 워크포워드 + 비용 백테스트를 계속 돌려 레지스트리를 갱신한다.
#
# 원칙:
#  - 이 스크립트는 주문을 내지 않는다(조회 API만 호출). 실주문 경로와 무관하다.
#  - 로그인 정보는 /etc/ml-retrain.env (root 600) 에만 둔다. 실패는 그대로 로그에 남긴다.
#  - 레지스트리는 append-only. 20MB 를 넘으면 월 단위 파일로 옮겨 보관한다(삭제하지 않는다).
set -uo pipefail

# 중복 실행 방지 + 우선순위 낮춤(스캔·웹 응답에 부하를 넘기지 않는다).
LOCK_FILE=/tmp/ml-retrain.lock
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "이전 재학습이 아직 진행 중 — 이번 슬롯은 건너뜁니다."
  exit 0
fi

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

# 4시장 유니버스 — 30분마다 3개씩 21슬롯 순환.
UNIVERSE=(
  # 해외주식 1D (30)
  "US:NVDA:1D" "US:AAPL:1D" "US:MSFT:1D" "US:AMD:1D" "US:TSLA:1D"
  "US:META:1D" "US:AMZN:1D" "US:GOOGL:1D" "US:NFLX:1D" "US:AVGO:1D"
  "US:INTC:1D" "US:QCOM:1D" "US:MU:1D" "US:ORCL:1D" "US:CRM:1D"
  "US:ADBE:1D" "US:PYPL:1D" "US:SHOP:1D" "US:UBER:1D" "US:PLTR:1D"
  "US:COIN:1D" "US:JPM:1D" "US:BAC:1D" "US:XOM:1D" "US:CVX:1D"
  "US:WMT:1D" "US:COST:1D" "US:DIS:1D" "US:NKE:1D" "US:BA:1D"
  # 국내주식 1D (12)
  "KR:005930:1D" "KR:000660:1D" "KR:035420:1D" "KR:005380:1D"
  "KR:051910:1D" "KR:207940:1D" "KR:005490:1D" "KR:012330:1D"
  "KR:006400:1D" "KR:068270:1D" "KR:035720:1D" "KR:105560:1D"
  # 국내주식 1H — 왕복 33bps 돌파 실험(1D 에서는 비용에 막혔다)
  "KR:005930:1H" "KR:035420:1H" "KR:000660:1H"
  "KR:005380:1H" "KR:051910:1H" "KR:068270:1H"
  # 해외주식 1H — 1D 는 12봉(≈2.5주) 지평이라 결산이 느리다. 1H 는 하루 안에 결산된다.
  "US:AAPL:1H" "US:NVDA:1H" "US:TSLA:1H" "US:MSFT:1H"
  # 코인현물 4H (8) — 1D 는 2026-12-14 실측에서 비용 차감 후 순기대 음수로 종결
  "UPBIT:KRW-BTC:4H" "UPBIT:KRW-ETH:4H" "UPBIT:KRW-SOL:4H" "UPBIT:KRW-XRP:4H"
  "UPBIT:KRW-DOGE:4H" "UPBIT:KRW-ADA:4H" "UPBIT:KRW-AVAX:4H" "UPBIT:KRW-LINK:4H"
  # 코인선물 1H (8) — 롱·숏 동시 학습
  "BITGET:BTCUSDT:1H" "BITGET:ETHUSDT:1H" "BITGET:SOLUSDT:1H" "BITGET:XRPUSDT:1H"
  "BITGET:DOGEUSDT:1H" "BITGET:ADAUSDT:1H" "BITGET:AVAXUSDT:1H" "BITGET:LINKUSDT:1H"
)

# 30분 슬롯마다 3종목 → 61종목이면 약 10.5시간에 한 바퀴(24시간 내내 순환).
SLOTS=21
SLOT=$(( ($(date +%s) / 1800) % SLOTS ))
COUNT=${#UNIVERSE[@]}
PER_SLOT=3

cd "$ROOT/api-server" || exit 1

for offset in $(seq 0 $((PER_SLOT - 1))); do
  IDX=$(( (SLOT * PER_SLOT + offset) % COUNT ))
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
  timeout 420 nice -n 10 node scripts/ml-train.mjs \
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
  # 채점 시간: 27종목 콜드 상태 실측 149초(피처 캐시 적용 후). 여유를 두고 300초.
  timeout 900 nice -n 10 node scripts/ml-score.mjs --lane "$LANE" --models-dir data/ml/models --out-dir /opt/stock-app/data/ml \
    --candles-dir data/ml/candles --events-dir /opt/stock-app/data/events \
    --login-id "${ML_LOGIN_ID:-}" --login-pw "${ML_LOGIN_PW:-}" > "$LOGDIR/score-$LANE.json" 2>&1
  SIZE=$(stat -c %s "$LOGDIR/score-$LANE.json" 2>/dev/null || echo 0)
  printf '{"at":"%s","lane":"%s","scoreBytes":%d}\n' "$(date -Iseconds)" "$LANE" "$SIZE" >> "$LOGDIR/score.jsonl"
done

# 로그 회전(최근 5000줄만 남긴다).
if [ -f "$LOGDIR/retrain.jsonl" ]; then
  tail -n 5000 "$LOGDIR/retrain.jsonl" > "$LOGDIR/retrain.jsonl.tmp" && mv "$LOGDIR/retrain.jsonl.tmp" "$LOGDIR/retrain.jsonl"
fi
