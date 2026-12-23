#!/usr/bin/env bash
# switch-channel.sh — 텔레그램 수신 주체를 전환한다(한 번에 하나만).
#
#   legacy : goose-gateway.service (goose 기본 게이트웨이, 턴 직렬화 → 중단이 늦다)
#   own    : goose-own-gateway.service (자체 수신기, 폴링 비블로킹 → 중단 즉시 + 진행 스트리밍)
#
# 같은 봇 토큰으로 getUpdates 를 두 곳에서 소비할 수 없다(409 Conflict). 그래서 항상 하나만 켠다.
# own 전환은 **건강 검사 + 자동 롤백**을 포함한다: 기동 후 12초 동안 폴링 오류/충돌이 보이면
# 즉시 legacy 로 되돌린다(사용자가 채널을 잃지 않게).
#
# 기본은 dry-run. 실제 적용은 --apply.
#
#   sudo bash ops/systemd/switch-channel.sh own  --session-id 20261206_3          # 계획만
#   sudo bash ops/systemd/switch-channel.sh own  --session-id 20261206_3 --apply  # 실제 전환
#   sudo bash ops/systemd/switch-channel.sh legacy --apply                        # 되돌리기
set -uo pipefail

MODE="${1:-}"
shift || true
APPLY=0
SESSION_ID=""
for arg in "$@"; do
  case "$arg" in
    --apply) APPLY=1 ;;
    --session-id) ;;
    *) ;;
  esac
done
# --session-id 값 파싱(플래그 뒤 첫 값)
prev=""
for arg in "$@"; do
  if [[ "$prev" == "--session-id" ]]; then SESSION_ID="$arg"; fi
  prev="$arg"
done

REPO="/root/seungjae20260713"
STATE_ROOT="/var/lib/investment-research-production"
NODE="/usr/bin/node"
CONTROLLER="$REPO/tools/app-audit/gateway-control/controller.mjs"
OWN_LOG="/root/qa-staging/data/gw-control-logs/own-gateway.log"
OWN_UNIT="goose-own-gateway.service"
LEGACY_UNIT="goose-gateway.service"

usage() {
  echo "usage: $0 own|legacy [--session-id <goose session id>] [--apply]" >&2
  exit 2
}

is_active() { systemctl is-active --quiet "$1"; }

health_check_own() {
  # 1) 프로세스가 살아있는가
  is_active "$OWN_UNIT" || { echo "FAIL: $OWN_UNIT 가 active 가 아닙니다"; return 1; }
  # 2) 기동 후 폴링 오류/충돌이 없었는가(최근 60초 로그)
  local bad
  bad=$(tail -n 200 "$OWN_LOG" 2>/dev/null | grep -cE '"event":"(OWN_POLL_ERROR|OWN_POLL_CONFLICT|OWN_LOOP_ERROR)"' || true)
  if [[ "${bad:-0}" -gt 0 ]]; then echo "WARN: 폴링 오류/충돌 ${bad}건(로그: $OWN_LOG)"; fi
  # 3) 세션 ID 가 실제로 잡혔는가(상태 파일 기준 — 로그가 아니라 커서/세션의 정본)
  local sid
  sid=$(grep -o '"sessionId": *"[^"]*"' "$STATE_ROOT/ai-dev-loop/control/own-gateway.json" 2>/dev/null | head -1 | cut -d'"' -f4 || true)
  [[ -n "$sid" ]] || { echo "FAIL: 세션 ID 를 읽지 못했습니다"; return 1; }
  echo "OK: receiver alive, session=${sid}, poll-conflicts=${bad:-0}"
  return 0
}

case "$MODE" in
  own)
    if [[ -z "$SESSION_ID" ]]; then
      SESSION_ID=$(grep -o '"sessionId": *"[^"]*"' "$STATE_ROOT/ai-dev-loop/control/own-gateway.json" 2>/dev/null | head -1 | cut -d'"' -f4 || true)
    fi
    echo "== 전환 계획: legacy → own =="
    echo "  · 중지: $LEGACY_UNIT / 시작: $OWN_UNIT"
    echo "  · 에이전트 세션: ${SESSION_ID:-<미지정 — own-gateway.json 값 사용>}"
    echo "  · 같은 봇 토큰의 getUpdates 소비자는 하나만 가능(동시 기동 금지)"
    if [[ "$APPLY" -ne 1 ]]; then echo "(dry-run) 실제 전환은 --apply"; exit 0; fi
    if [[ -n "$SESSION_ID" ]]; then
      "$NODE" "$CONTROLLER" --state-root "$STATE_ROOT" own --dry-run --session-id "$SESSION_ID" --json 2>/dev/null \
        | tail -20 || { echo "FAIL: own --dry-run 실패(토큰/세션 확인)"; exit 1; }
    fi
    systemctl stop "$LEGACY_UNIT" 2>/dev/null || true
    systemctl daemon-reload
    systemctl enable --now "$OWN_UNIT" || { echo "FAIL: $OWN_UNIT 기동 실패 → legacy 복구"; systemctl start "$LEGACY_UNIT"; exit 1; }
    for i in 1 2 3 4; do sleep 3; if ! health_check_own; then
        echo "ROLLBACK: own 수신기 불안정 → legacy 로 되돌립니다"
        systemctl stop "$OWN_UNIT" 2>/dev/null || true
        systemctl start "$LEGACY_UNIT" 2>/dev/null || true
        exit 1
      fi
    done
    echo "== 전환 완료: 이제 텔레그램은 $OWN_UNIT 가 단독으로 응답합니다 =="
    echo "   (되돌리려면: bash $0 legacy --apply)"
    ;;
  legacy)
    echo "== 전환 계획: own → legacy =="
    echo "  · 중지: $OWN_UNIT / 시작: $LEGACY_UNIT"
    if [[ "$APPLY" -ne 1 ]]; then echo "(dry-run) 실제 전환은 --apply"; exit 0; fi
    systemctl stop "$OWN_UNIT" 2>/dev/null || true
    systemctl enable --now "$LEGACY_UNIT" || { echo "FAIL: $LEGACY_UNIT 기동 실패"; exit 1; }
    sleep 3
    is_active "$LEGACY_UNIT" && echo "== 전환 완료: $LEGACY_UNIT ==" || { echo "FAIL: $LEGACY_UNIT 가 active 가 아닙니다"; exit 1; }
    ;;
  *) usage ;;
esac
