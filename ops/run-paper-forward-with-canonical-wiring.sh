#!/usr/bin/env bash
# Paper Forward natural-candidate schedule runner with the canonical api-server
# scanner evidence wiring injected.
#
# Why this exists: the pinned schedule wrapper runs with sourceWiring = {}, so
# the natural funnel never receives a ScannerResponse and handoff entries stay
# at 0 forever. The api-server already owns the canonical wiring factory
# (authoritative-paper-evidence-sources.service.ts); this launcher runs the same
# pinned release CLI with that wiring and with candidate observation enabled
# while settlement credit stays OFF (PAPER_FORWARD_OBSERVATION_ONLY=1).
#
# Safety: executionAuthority stays NONE, financial adapters stay hard-disabled,
# no private API, no order submission.
set -Eeuo pipefail
umask 077

STATE_ROOT='/opt/stock-app-data/paper-forward-v1'
SHA_FILE='/opt/stock-app/.deploy/current-sha'
TOOL='/opt/stock-app/api-server/dist/tools/paper-forward-canonical-wiring-run.mjs'
BINDING="$STATE_ROOT/publisher-binding.json"
SNAPSHOT="$STATE_ROOT/publisher/paper-state-v2.json"
POLICY_RECORD="$STATE_ROOT/policy/risk-policy-record.json"
LOCK="$STATE_ROOT/cron.lock"
LOG_DIR="$STATE_ROOT/logs"
PUBLISHER_SHA256="${PAPER_FORWARD_PAPER_STATE_PUBLISHER_ACCOUNT_ID_SHA256:-4b8f43b245e6f935a026e5f9272acb1869e2743151ac1df3f85ac8af1bd32ded}"

[[ ! -e "$STATE_ROOT/DISABLED" ]] || exit 0
[[ ! -e "$STATE_ROOT/runtime-state/DISABLED" ]] || exit 0
mkdir -p "$LOG_DIR"
LOG_FILE="$LOG_DIR/cron.log"
if [[ -f "$LOG_FILE" ]] && [[ "$(wc -c < "$LOG_FILE")" -gt 5242880 ]]; then
  mv -f "$LOG_FILE" "$LOG_DIR/cron.previous.log"
fi

# 사전 점검 실패도 cron.log 에 남긴다. 예전에는 stderr 로만 나가서
# (cron 은 stderr 를 버린다) 스케줄이 조용히 멈춘 것처럼 보였다(실측 12/12~13).
preflight_fail() {
  local code="$1"; local message="$2"
  printf '[paper-forward-wiring] %s sha=%s\n' "$message" "${SHA:-unknown}" >>"$LOG_FILE" 2>&1
  printf '[paper-forward-wiring] %s\n' "$message" >&2
  exit "$code"
}

SHA="$(tr -d '[:space:]' < "$SHA_FILE")"
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || preflight_fail 66 'deploy sha invalid'
REL="$STATE_ROOT/releases/$SHA/market-prediction-lab"
ENTRY="$REL/scripts/run-paper-forward-schedule.js"
[[ -r "$ENTRY" ]] || preflight_fail 66 'pinned runtime missing (run ops/finalize-paper-forward-post-deploy.sh)'
[[ -r "$TOOL" ]] || preflight_fail 66 'wiring tool missing'

exec >>"$LOG_FILE" 2>&1
printf '[paper-forward-wiring] invoked_at=%s sha=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$SHA"

# Materialize the runtime risk policy record (30s freshness contract) first.
if [[ -r "$REL/scripts/materialize-paper-risk-policy-record.mjs" && -r "$POLICY_RECORD" || -d "$(dirname "$POLICY_RECORD")" ]]; then
  /usr/bin/node "$REL/scripts/materialize-paper-risk-policy-record.mjs" \
    --decision "$REL/config/paper-risk-policy/natural-paper-usdt-futures-v5.json" \
    --research-sha "$SHA" \
    --output "$POLICY_RECORD" >/dev/null
fi

# Refresh the canonical Paper state snapshot only when it is close to its
# 65-minute freshness limit. The publisher snapshot carries its own
# maximumAgeMs; a stale snapshot makes every card fail closed as
# P0_C9_AUTHORITATIVE_EVIDENCE_SOURCE_FAILED:paperState.
SNAPSHOT_AGE_MS="$(/usr/bin/node -e '
const fs=require("node:fs");
try{const s=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
const age=Date.now()-Number(s.observedAtMs||0);
process.stdout.write(String(Number.isFinite(age)&&age>0?Math.round(age):0));}catch{process.stdout.write("0");}
' "$SNAPSHOT" 2>/dev/null || echo 0)"
if [[ "${SNAPSHOT_AGE_MS:-0}" -gt 3300000 ]]; then
  echo "[paper-forward-wiring] refreshing stale paper state snapshot (age_ms=$SNAPSHOT_AGE_MS)"
  # 재발행용 QA 계정은 root 전용 env 파일에서 읽는다(스크립트에 평문을 두지 않는다).
  QA_ENV_FILE="${PAPER_FORWARD_QA_ENV_FILE:-/opt/stock-app/.deploy/paper-forward-qa.env}"
  if [[ -r "$QA_ENV_FILE" ]]; then
    set -a
    . "$QA_ENV_FILE"
    set +a
  fi
  PAPER_FLAT_REPUBLISH_EXECUTE=1 \
  TARGET_SHA="$SHA" \
  PUBLISHER_ACCOUNT_ID_SHA256="$PUBLISHER_SHA256" \
  PRODUCTION_QA_LOGIN="${PRODUCTION_QA_LOGIN:-}" \
  PRODUCTION_QA_PASSWORD="${PRODUCTION_QA_PASSWORD:-}" \
  PAPER_FORWARD_STATE_ROOT="$STATE_ROOT" \
  LIVE_DIR="/opt/stock-app" \
  LIVE_PORT="8080" \
  /usr/bin/node /opt/stock-app/ops/run-paper-forward-flat-snapshot-republish.mjs >/dev/null 2>&1 || echo "[paper-forward-wiring] snapshot refresh skipped/failed"
fi

ACTIVATION_AT_MS="$(date +%s%3N)"
exec /usr/bin/flock -n "$LOCK" /usr/bin/env -i \
  HOME="${HOME:-/tmp}" \
  PATH='/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' \
  NODE_ENV='production' \
  PAPER_FORWARD_CANONICAL_WIRING_EXECUTE='1' \
  PAPER_FORWARD_RUNTIME_ENTRY="$ENTRY" \
  PAPER_FORWARD_RESEARCH_SHA="$SHA" \
  PAPER_FORWARD_ROOT="$STATE_ROOT/runtime-state" \
  PAPER_FORWARD_TRIGGER_SOURCE='cron' \
  PAPER_FORWARD_ACTIVATION_AT_MS="$ACTIVATION_AT_MS" \
  PAPER_FORWARD_OUTCOME_ACCUMULATION_ENABLED='false' \
  PAPER_FORWARD_OBSERVATION_ONLY='1' \
  PAPER_FORWARD_SCHEDULE_ACTIVE='true' \
  RESEARCH_PRODUCTION='false' \
  AUTO_LIVE_PUBLIC_SIGNAL_REFRESH_ENABLED='true' \
  PAPER_FORWARD_PUBLISHER_BINDING_PATH="$BINDING" \
  PAPER_FORWARD_PAPER_STATE_SNAPSHOT_PATH="$SNAPSHOT" \
  PAPER_FORWARD_PAPER_STATE_PUBLISHER_ACCOUNT_ID_SHA256="$PUBLISHER_SHA256" \
  PAPER_FORWARD_RISK_POLICY_RECORD_PATH="$POLICY_RECORD" \
  LIVE_TRADING='false' \
  LIVE_TRADING_ENABLED='false' \
  REAL_ORDER_ENABLED='false' \
  PRIVATE_API_ENABLED='false' \
  PRIVATE_ACCOUNT_ACCESS='false' \
  PRIVATE_TRADING_API_ALLOWED='false' \
  /usr/bin/node "$TOOL"
