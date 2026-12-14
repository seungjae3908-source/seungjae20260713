#!/usr/bin/env bash
# 공시 이벤트 수집·금액 추출 — 하루 1회.
#
# 왜 매일인가:
#  - 회피 규칙은 '최근 공시'가 핵심이다. 한 번 모으고 끝내면 시간이 지날수록 낡는다.
#  - 금액(규모)은 원문에서만 얻을 수 있어 별도 추출 단계가 필요하다.
#
# 원칙:
#  - 주문 없음. 조회·저장만 한다.
#  - 실패해도 기존 파일을 지우지 않는다(수집 실패가 데이터 삭제로 이어지면 안 된다).
#  - 키는 /etc/stock-app.env 에서만 읽는다.
set -uo pipefail
umask 077

ROOT=/root/seungjae20260713
APP=/opt/stock-app/data/events
LOGDIR="$ROOT/ops/events/logs"
mkdir -p "$LOGDIR" "$APP"

if [ -f /etc/stock-app.env ]; then
  set -a
  # shellcheck disable=SC1091
  . /etc/stock-app.env
  set +a
fi

cd "$ROOT" || exit 1

KR_TICKERS="005930,000660,035420,005380,051910,207940,005490,012330,006400,068270,035720,105560,000270,012450,034020,373220,015760,055550,086790,017670,030200,003550,011200,010130,009150,011070,003670,096770,000100,259960,003490,011170,000810,032640,018880,241560,000120,004020,001040,028260,010140,042660,064350,047050,271560,090430,161390,079550,047810,103140,009830,001570,000080,004990,069960,139480,023530,282330,007070,097950"
US_TICKERS="AAPL,MSFT,NVDA,TSLA,META,GOOGL,AMZN,NFLX,AVGO,INTC,QCOM,MU,ORCL,CRM,ADBE,PYPL,SHOP,UBER,PLTR,COIN,JPM,BAC,XOM,CVX,WMT,COST,DIS,NKE,BA,AMD,ABBV,ABT,ACN,AMAT,CAT,CVS,DE,DHR,EBAY,F,FDX,GE,GILD,GM,GS,HD,IBM,KO,LLY,LOW,MA,MCD,MRK,NEE,PEP,PFE,PG,T,TGT,UNH"
START=$(date +%s)

DART_ENRICH_TYPES=CAPITAL_RAISE,BUYBACK DART_EVENT_TICKERS="$KR_TICKERS" \
  timeout 1500 node ops/events/collect-dart-events.mjs > "$LOGDIR/collect-dart.json" 2>&1
DART_CODE=$?

SEC_EVENT_TICKERS="$US_TICKERS" \
  timeout 1200 node ops/events/collect-sec-events.mjs > "$LOGDIR/collect-sec.json" 2>&1
SEC_CODE=$?

DART_ENRICH_TYPES=CAPITAL_RAISE,BUYBACK \
  timeout 1500 node ops/events/enrich-dart-amounts.mjs "$KR_TICKERS" > "$LOGDIR/enrich-dart-amounts.json" 2>&1
AMOUNT_CODE=$?

ELAPSED=$(( $(date +%s) - START ))
SUMMARY=$(node -e '
  const fs = require("node:fs");
  function count(dir, prefix) {
    try {
      return fs.readdirSync(dir).filter((name) => name.startsWith(prefix) && name.endsWith(".jsonl")).length;
    } catch { return 0; }
  }
  function amounts(dir) {
    try {
      let rows = 0; let withAmount = 0;
      for (const name of fs.readdirSync(dir)) {
        if (!name.startsWith("dart-amounts-") || !name.endsWith(".jsonl")) continue;
        for (const line of fs.readFileSync(`${dir}/${name}`, "utf8").split("\n")) {
          if (!line.trim()) continue;
          rows += 1;
          try { if (JSON.parse(line).amountKrw != null) withAmount += 1; } catch {}
        }
      }
      return { rows, withAmount };
    } catch { return { rows: 0, withAmount: 0 }; }
  }
  process.stdout.write(JSON.stringify({
    dartFiles: count("/opt/stock-app/data/events", "dart-"),
    secFiles: count("/opt/stock-app/data/events", "sec-"),
    amounts: amounts("/opt/stock-app/data/events"),
  }));
' 2>/dev/null)

printf '{"at":"%s","dartExit":%d,"secExit":%d,"amountExit":%d,"elapsedMs":%d,"summary":%s}\n' \
  "$(date -Iseconds)" "$DART_CODE" "$SEC_CODE" "$AMOUNT_CODE" "$((ELAPSED * 1000))" "${SUMMARY:-{\}}" >> "$LOGDIR/events.jsonl"

if [ -f "$LOGDIR/events.jsonl" ]; then
  tail -n 400 "$LOGDIR/events.jsonl" > "$LOGDIR/events.jsonl.tmp" && mv "$LOGDIR/events.jsonl.tmp" "$LOGDIR/events.jsonl"
fi

# 수집 실패는 치명적이지 않다(기존 파일 유지). 다만 종료코드로 알린다.
exit $(( DART_CODE != 0 ? DART_CODE : SEC_CODE ))
