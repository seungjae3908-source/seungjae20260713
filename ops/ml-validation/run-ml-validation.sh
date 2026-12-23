#!/usr/bin/env bash
# 횡단면·메타 검증 — 6시간마다 미국 1D 유니버스로 "상위 K 담기"와 "메타 필터"를 다시 측정한다.
#
# 원칙:
#  - 주문 없음. 조회·학습·기록만 한다.
#  - 로그인 정보는 /etc/ml-retrain.env (root 600) 만 쓴다.
#  - 결과 파일은 /opt/stock-app/data/ml 에 남겨 API·화면이 읽는다.
set -uo pipefail

ROOT=/root/seungjae20260713
APP=/opt/stock-app/data/ml
LOGDIR="$ROOT/ops/ml-validation/logs"
mkdir -p "$LOGDIR" "$APP"

if [ -f /etc/ml-retrain.env ]; then
  set -a
  # shellcheck disable=SC1091
  . /etc/ml-retrain.env
  set +a
fi

cd "$ROOT/api-server" || exit 1

# 유니버스는 학습 유니버스와 동일한 30종목을 쓴다.
#  6종목 표본에서 나온 알파(+0.240%)는 30종목에서 사라졌다(소표본 착시).
#  검증은 항상 넓은 유니버스로 해야 한다.
US_UNIVERSE="US:AAPL,US:MSFT,US:NVDA,US:TSLA,US:META,US:GOOGL,US:AMZN,US:NFLX,US:AVGO,US:INTC,US:QCOM,US:MU,US:ORCL,US:CRM,US:ADBE,US:PYPL,US:SHOP,US:UBER,US:PLTR,US:COIN,US:JPM,US:BAC,US:XOM,US:CVX,US:WMT,US:COST,US:DIS,US:NKE,US:BA,US:AMD"
# 미국 이벤트 유니버스도 60종목(수집 유니버스와 동일).
#  60종목 h1: OWNERSHIP -0.072%(t=-2.81) · OTHER -0.079%(t=-2.50) · MATERIAL -0.122%(t=-2.69)
#              · EARNINGS -0.177%(t=-2.31) · CAPITAL_RAISE -0.196%(t=-3.16) — 전 유형 음(-).
US_EVENT_SYMBOLS="AAPL,MSFT,NVDA,TSLA,META,GOOGL,AMZN,NFLX,AVGO,INTC,QCOM,MU,ORCL,CRM,ADBE,PYPL,SHOP,UBER,PLTR,COIN,JPM,BAC,XOM,CVX,WMT,COST,DIS,NKE,BA,AMD,ABBV,ABT,ACN,AMAT,CAT,CVS,DE,DHR,EBAY,F,FDX,GE,GILD,GM,GS,HD,IBM,KO,LLY,LOW,MA,MCD,MRK,NEE,PEP,PFE,PG,T,TGT,UNH"
# 국내 이벤트 유니버스 60종목 — 30종목에서 나온 '소형 유상증자가 더 나쁘다'를
# 표본을 두 배로 늘려 재확인했다(2026-12-14: 소형 h1 -0.73% t=-2.43 / 대형 +0.05% t=0.19).
KR_EVENT_SYMBOLS="005930,000660,035420,005380,051910,207940,005490,012330,006400,068270,035720,105560,000270,012450,034020,373220,015760,055550,086790,017670,030200,003550,011200,010130,009150,011070,003670,096770,000100,259960,003490,011170,000810,032640,018880,241560,000120,004020,001040,028260,010140,042660,064350,047050,271560,090430,161390,079550,047810,103140,009830,001570,000080,004990,069960,139480,023530,282330,007070,097950"
START=$(date +%s)

timeout 900 node scripts/cross-section.mjs \
  --symbols "$US_UNIVERSE" --timeframe 1D --top 1 --horizon 5 --min-universe 5 \
  --weighting volTarget --sweep 1 \
  --target-vol 12 --dd-start 10 --dd-min-scale 0.3 --cost-key us-stock-1d \
  --login-id "${ML_LOGIN_ID:-}" --login-pw "${ML_LOGIN_PW:-}" \
  --out "$APP/cross-section-US-1D-sweep.json" > "$LOGDIR/cross-section.json" 2>&1
CS_CODE=$?
# 화면이 읽는 기본 파일(top1·사이징 없음)도 같은 실행에서 남긴다.
node -e '
  const fs = require("node:fs");
  try {
    const src = "/opt/stock-app/data/ml/cross-section-US-1D-sweep.json";
    const body = JSON.parse(fs.readFileSync(src, "utf8"));
    delete body.pbo;
    fs.writeFileSync("/opt/stock-app/data/ml/cross-section-US-1D-top1.json", JSON.stringify(body, null, 2));
  } catch {}
'

timeout 900 node scripts/meta-filter.mjs \
  --symbols "$US_UNIVERSE" --timeframe 1D --horizon 5 --threshold-quantile 0.9 \
  --cost-key us-stock-1d --events-dir /opt/stock-app/data/events \
  --login-id "${ML_LOGIN_ID:-}" --login-pw "${ML_LOGIN_PW:-}" \
  --out "$APP/meta-filter-US-1D.json" > "$LOGDIR/meta-filter.json" 2>&1
MF_CODE=$?

# 공시 이벤트 검증 — 유형별 초과수익(대조군 대비, 중첩 제거).
#  여기서 나오는 음의 초과수익은 '회피'(신규 매수 금지) 근거이며 매수 신호가 아니다.
timeout 900 node scripts/event-study.mjs \
  --market KR --symbols "$KR_EVENT_SYMBOLS" --timeframe 1D \
  --events-dir /opt/stock-app/data/events --horizons 1,5,20 --dedupe 1 \
  --cost-key kr-stock-1d \
  --login-id "${ML_LOGIN_ID:-}" --login-pw "${ML_LOGIN_PW:-}" \
  --out "$APP/event-study-KR-dedup.json" > "$LOGDIR/event-study-kr.json" 2>&1
EV_KR_CODE=$?

# 규모 분할(금액 있는 공시만) — '큰 유상증자가 더 나쁘다'는 가설을 직접 측정한다.
#  실측 2026-12-14: 오히려 소형이 나빴다(소형 h1 -1.43% vs 대형 -0.04%). 가설은 반증됐고,
#  회피 규칙은 규모로 좁히지 않는다(현행 유지). 측정만 계속한다.
timeout 900 node scripts/event-study.mjs \
  --market KR --symbols "$KR_EVENT_SYMBOLS" --timeframe 1D \
  --events-dir /opt/stock-app/data/events --horizons 1,5,20 --dedupe 1 --magnitude 1 \
  --cost-key kr-stock-1d \
  --login-id "${ML_LOGIN_ID:-}" --login-pw "${ML_LOGIN_PW:-}" \
  --out "$APP/event-study-KR-magnitude.json" > "$LOGDIR/event-study-kr-magnitude.json" 2>&1
EV_MAG_CODE=$?

timeout 900 node scripts/event-study.mjs \
  --market US --symbols "$US_EVENT_SYMBOLS" --timeframe 1D \
  --events-dir /opt/stock-app/data/events --horizons 1,5,20 --dedupe 1 \
  --cost-key us-stock-1d \
  --login-id "${ML_LOGIN_ID:-}" --login-pw "${ML_LOGIN_PW:-}" \
  --out "$APP/event-study-US.json" > "$LOGDIR/event-study-us.json" 2>&1
EV_US_CODE=$?

ELAPSED=$(( $(date +%s) - START ))
SUMMARY=$(node -e '
  const fs = require("node:fs");
  function pick(path, keys) {
    try {
      const body = JSON.parse(fs.readFileSync(path, "utf8"));
      const out = {};
      for (const key of keys) out[key] = body[key] ?? null;
      return out;
    } catch { return { parse: "FAILED" }; }
  }
  process.stdout.write(JSON.stringify({
    crossSection: pick("/opt/stock-app/data/ml/cross-section-US-1D-top1.json", ["days", "avgNetPct", "benchmarkAvgPct", "alphaPct", "sharpe", "maxDrawdownPct", "verdict"]),
    metaFilter: pick("/opt/stock-app/data/ml/meta-filter-US-1D.json", ["signals", "basePrecision", "metaPrecision", "metaTrades", "verdict"]),
    eventStudyKR: pick("/opt/stock-app/data/ml/event-study-KR-dedup.json", ["symbolsIncluded", "events", "matched", "dedupe"]),
    eventStudyUS: pick("/opt/stock-app/data/ml/event-study-US.json", ["symbolsIncluded", "events", "matched", "dedupe"]),
    eventMagnitude: pick("/opt/stock-app/data/ml/event-study-KR-magnitude.json", ["symbolsIncluded", "matched"]),
  }));
' 2>/dev/null)

# 수급 피처 A/B — 표본이 늘 때마다 다시 판정한다(주문 없음, 학습/검증만).
FLOW_EXIT=0
timeout 600 node scripts/flow-ab.mjs --login-id "${ML_LOGIN_ID:-}" --login-pw "${ML_LOGIN_PW:-}" \
  --out "$APP/flow-ab.json" >> "$LOGDIR/flow-ab.log" 2>&1 || FLOW_EXIT=$?

printf '{"at":"%s","crossExit":%d,"metaExit":%d,"eventKrExit":%d,"eventMagExit":%d,"eventUsExit":%d,"flowAbExit":%d,"elapsedMs":%d,"summary":%s}\n' \
  "$(date -Iseconds)" "$CS_CODE" "$MF_CODE" "$EV_KR_CODE" "$EV_MAG_CODE" "$EV_US_CODE" "$FLOW_EXIT" "$((ELAPSED * 1000))" "${SUMMARY:-{\}}" >> "$LOGDIR/validation.jsonl"

if [ -f "$LOGDIR/validation.jsonl" ]; then
  tail -n 2000 "$LOGDIR/validation.jsonl" > "$LOGDIR/validation.jsonl.tmp" && mv "$LOGDIR/validation.jsonl.tmp" "$LOGDIR/validation.jsonl"
fi

# 이벤트 검증 실패는 검증 전체 실패가 아니다(파일이 남아 있으면 화면은 이전 값을 읽는다).
WORST=$CS_CODE
[ "$MF_CODE" -ne 0 ] && WORST=$MF_CODE
exit $WORST
