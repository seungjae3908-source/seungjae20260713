#!/usr/bin/env bash
# 배포(SHA 변경) 직후 paper-forward 스케줄을 정합 상태로 되돌린다.
#
# 왜 필요한가: paper-forward 는 배포 마커(.deploy/current-sha)에 고정된 릴리스와
# loop identity(researchCodeSha)로 동작한다. 그래서 새 SHA 를 배포하면
#   (a) releases/<sha> 가 없어 'pinned runtime missing' (exit 66, 로그 없음),
#   (b) loop state identity 불일치로 PAPER_LOOP_PREDECESSOR_IDENTITY_MISMATCH,
#   (c) publisher-binding 의 paperRuntimeSourceSha 불일치로 BINDING_TARGET_SHA_MISMATCH
# 가 연쇄로 발생해 스케줄이 조용히 멈춘다(실측 12/12~13). 이 스크립트는 그 4단계를
# 멱등하게 수행한다.
#
# 안전: 실주문/실거래/개인 API 를 쓰지 않는다. 상태는 predecessor 보존 + 새 identity
# 로 0 에서 시작하며(clean cutover), 실패 시 아무 것도 지우지 않고 멈춘다.
set -Eeuo pipefail
umask 077

LIVE_DIR="${LIVE_DIR:-/opt/stock-app}"
STATE_ROOT="${PAPER_FORWARD_STATE_ROOT:-/opt/stock-app-data/paper-forward-v1}"
SHA_FILE="$LIVE_DIR/.deploy/current-sha"
RELEASE_ROOT="$STATE_ROOT/releases"
PUBLISHER_ACCOUNT_ID_SHA256="${PAPER_FORWARD_PAPER_STATE_PUBLISHER_ACCOUNT_ID_SHA256:-4b8f43b245e6f935a026e5f9272acb1869e2743151ac1df3f85ac8af1bd32ded}"
LOOP_STATE="$STATE_ROOT/runtime-state/state/recurring-paper-loop.json"
BINDING="$STATE_ROOT/publisher-binding.json"
SNAPSHOT="$STATE_ROOT/publisher/paper-state-v2.json"
REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
WRAPPER="${WRAPPER:-$LIVE_DIR/ops/run-paper-forward-with-canonical-wiring.sh}"
RUN_CYCLE="${RUN_CYCLE:-1}"

log() { printf '[paper-forward-finalize] %s\n' "$*"; }
fail() { printf '[paper-forward-finalize] FAILED: %s\n' "$*" >&2; exit 1; }

if [[ -e "$STATE_ROOT/DISABLED" ]] || [[ -e "$STATE_ROOT/runtime-state/DISABLED" ]]; then
  log 'schedule disabled by marker; nothing to do'
  exit 0
fi

SHA="$(tr -d '[:space:]' < "$SHA_FILE" 2>/dev/null || true)"
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || fail "deploy sha invalid: $SHA_FILE"
log "target sha=$SHA"

# 1) 고정 릴리스 물질화 (install 스크립트와 동일한 rsync 규칙)
PINNED_RELEASE="$RELEASE_ROOT/$SHA"
if [[ ! -r "$PINNED_RELEASE/market-prediction-lab/scripts/run-paper-forward-schedule.js" ]]; then
  log "materializing pinned release $SHA"
  TEMP_RELEASE="$RELEASE_ROOT/.tmp-$SHA-$$"
  rm -rf -- "$TEMP_RELEASE"
  mkdir -p \
    "$TEMP_RELEASE/market-prediction-lab" \
    "$TEMP_RELEASE/packages/strategy-hypothesis" \
    "$TEMP_RELEASE/packages/external-research"
  for pair in \
    "$LIVE_DIR/market-prediction-lab:$TEMP_RELEASE/market-prediction-lab" \
    "$LIVE_DIR/packages/strategy-hypothesis:$TEMP_RELEASE/packages/strategy-hypothesis" \
    "$LIVE_DIR/packages/external-research:$TEMP_RELEASE/packages/external-research"; do
    src="${pair%%:*}"; dst="${pair##*:}"
    [[ -d "$src" ]] || fail "release source missing: $src"
    rsync -a --delete --exclude='node_modules/' --exclude='*/node_modules/' "$src/" "$dst/"
  done
  find "$TEMP_RELEASE" -type f -exec chmod go-rwx {} +
  find "$TEMP_RELEASE" -type d -exec chmod 700 {} +
  mv "$TEMP_RELEASE" "$PINNED_RELEASE"
else
  log "pinned release already present"
fi

# 2) loop identity cutover — 이전 identity 성과를 섞지 않도록 상태를 아카이브하고 0 에서 시작
if [[ -f "$LOOP_STATE" ]]; then
  PERSISTED_SHA="$(/usr/bin/node -e '
const fs=require("node:fs");
try{const s=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
process.stdout.write(String(s?.identity?.researchCodeSha??"").trim().toLowerCase());}catch{}
' "$LOOP_STATE" || true)"
  if [[ -n "$PERSISTED_SHA" && "$PERSISTED_SHA" != "$SHA" ]]; then
    STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
    ARCHIVE_PATH="$STATE_ROOT/identity-archives/${PERSISTED_SHA}-to-${SHA}-$STAMP"
    [[ ! -e "$ARCHIVE_PATH" ]] || fail "identity archive path already exists: $ARCHIVE_PATH"
    log "identity cutover $PERSISTED_SHA -> $SHA (archive=$ARCHIVE_PATH)"
    mv "$STATE_ROOT/runtime-state" "$ARCHIVE_PATH"
    mkdir -p "$STATE_ROOT/runtime-state"
    chmod 700 "$STATE_ROOT/runtime-state"
    mkdir -p "$STATE_ROOT/identity-cutovers"
    /usr/bin/node - "$STATE_ROOT/identity-cutovers/$SHA.json" "$PERSISTED_SHA" "$SHA" "$ARCHIVE_PATH" <<'NODE'
const fs = require('node:fs');
const [path, archivedResearchSha, targetResearchSha, archivePath] = process.argv.slice(2);
const value = {
  schemaVersion: 'paper-forward-identity-clean-cutover-v1',
  archivedResearchSha,
  targetResearchSha,
  archivePath,
  predecessorStatePreserved: true,
  predecessorPerformanceMixed: false,
  newIdentityStartsFromZero: true,
  privateRequestCount: 0,
  financialMutationCount: 0,
  liveTrading: false,
};
fs.writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
NODE
  else
    log "loop identity already matches target"
  fi
else
  log "no persisted loop state yet (first run creates it)"
fi

# 3) publisher binding 재바인딩 (immutable 파일이므로 SHA 가 다를 때만 새로 준비)
BOUND_SHA="$(/usr/bin/node -e '
const fs=require("node:fs");
try{const b=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
process.stdout.write(String(b?.paperRuntimeSourceSha??"").trim().toLowerCase());}catch{}
' "$BINDING" 2>/dev/null || true)"
if [[ "$BOUND_SHA" != "$SHA" ]]; then
  [[ -r "$REPO_DIR/ops/prepare-paper-forward-publisher-binding.sh" ]] || fail 'prepare-paper-forward-publisher-binding.sh missing'
  log "rebinding publisher binding ${BOUND_SHA:-<none>} -> $SHA"
  TARGET_SHA="$SHA" PAPER_FORWARD_PAPER_STATE_PUBLISHER_ACCOUNT_ID_SHA256="$PUBLISHER_ACCOUNT_ID_SHA256" \
    bash "$REPO_DIR/ops/prepare-paper-forward-publisher-binding.sh" >/dev/null || fail 'publisher binding preparation failed'
else
  log "publisher binding already targets $SHA"
fi

# 4) paper state 스냅샷 재발행 (sourceSha 가 대상 SHA 와 다르거나 오래됐을 때)
SNAPSHOT_OK="$(/usr/bin/node -e '
const fs=require("node:fs");
const [path, sha] = process.argv.slice(1);
try{const s=JSON.parse(fs.readFileSync(path,"utf8"));
const age=Date.now()-Number(s?.observedAtMs||0);
const same=String(s?.sourceSha??"").toLowerCase()===sha;
process.stdout.write(same && Number.isFinite(age) && age>=0 && age < 3300000 ? "1" : "0");}catch{process.stdout.write("0");}
' "$SNAPSHOT" "$SHA" 2>/dev/null || echo 0)"
if [[ "$SNAPSHOT_OK" != "1" ]]; then
  [[ -r "$LIVE_DIR/ops/run-paper-forward-flat-snapshot-republish.mjs" ]] || fail 'flat snapshot republish tool missing'
  log "republishing paper state snapshot for $SHA"
  QA_ENV_FILE="${PAPER_FORWARD_QA_ENV_FILE:-$LIVE_DIR/.deploy/paper-forward-qa.env}"
  if [[ -r "$QA_ENV_FILE" ]]; then
    set -a
    . "$QA_ENV_FILE"
    set +a
  else
    fail "QA credentials file missing: $QA_ENV_FILE"
  fi
  PAPER_FLAT_REPUBLISH_EXECUTE=1 \
    TARGET_SHA="$SHA" \
    PUBLISHER_ACCOUNT_ID_SHA256="$PUBLISHER_ACCOUNT_ID_SHA256" \
    PAPER_FORWARD_STATE_ROOT="$STATE_ROOT" \
    LIVE_DIR="$LIVE_DIR" \
    LIVE_PORT="${LIVE_PORT:-8080}" \
    /usr/bin/node "$LIVE_DIR/ops/run-paper-forward-flat-snapshot-republish.mjs" >/dev/null || fail 'snapshot republish failed'
else
  log "paper state snapshot already fresh for $SHA"
fi

# 5) 스케줄 1회 실행으로 handoff/status 를 새 identity 로 재생성
if [[ "$RUN_CYCLE" == "1" ]]; then
  [[ -x "$WRAPPER" ]] || fail "schedule wrapper not executable: $WRAPPER"
  log 'running one schedule cycle'
  "$WRAPPER" || fail 'schedule cycle failed'
  log 'schedule cycle completed'
fi

log "done sha=$SHA"
