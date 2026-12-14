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

US_UNIVERSE="US:AAPL,US:MSFT,US:NVDA,US:TSLA,US:META,US:GOOGL"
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
  }));
' 2>/dev/null)

printf '{"at":"%s","crossExit":%d,"metaExit":%d,"elapsedMs":%d,"summary":%s}\n' \
  "$(date -Iseconds)" "$CS_CODE" "$MF_CODE" "$((ELAPSED * 1000))" "${SUMMARY:-{\}}" >> "$LOGDIR/validation.jsonl"

if [ -f "$LOGDIR/validation.jsonl" ]; then
  tail -n 2000 "$LOGDIR/validation.jsonl" > "$LOGDIR/validation.jsonl.tmp" && mv "$LOGDIR/validation.jsonl.tmp" "$LOGDIR/validation.jsonl"
fi

exit $(( CS_CODE != 0 ? CS_CODE : MF_CODE ))
