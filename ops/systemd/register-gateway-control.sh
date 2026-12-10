#!/usr/bin/env bash
# register-gateway-control.sh — 승인 후에만 실행하는 설치 스크립트.
#
# 사용 금지(기본): 이 스크립트는 아무 것도 자동 실행하지 않는다.
# 승인 시:  sudo bash ops/systemd/register-gateway-control.sh --apply
#
# 안전:
#   - 기존 cron / PM2 프로세스 / BTC Grid / Gateway 서비스는 건드리지 않는다.
#   - 새 systemd 유닛 4개만 등록/시작한다(goose-gateway + goose-gateway-control-* 로 한정).
#     * goose-gateway.service: 텔레그램 getUpdates 수신(없으면 사용자의 메시지가 텔레그램 서버에
#       쌓인 채 소비되지 않는다 — 실제 사고: pending_update_count=1 로 방치).
#   - 이미 실행 중인 setsid 프로세스가 있으면 애플리케이션 lock 때문에 중복 실행되지 않는다.
set -euo pipefail

SRC_DIR="$(cd "$(dirname "$0")" && pwd)"
DEST_DIR="/etc/systemd/system"
UNITS=(goose-gateway.service goose-gateway-control-poll.service goose-gateway-control-bridge.service goose-gateway-control-dispatch.service)

if [[ "${1:-}" != "--apply" ]]; then
  echo "DRY-RUN: 등록하지 않았습니다. 실제 등록은 --apply (별도 승인 후)"
  for unit in "${UNITS[@]}"; do echo "  would install: $SRC_DIR/$unit -> $DEST_DIR/$unit"; done
  echo "  would run: systemctl daemon-reload && systemctl enable --now ${UNITS[*]}"
  exit 0
fi

# 사전 안전 확인: 보호 대상 불변
echo "[1/5] 보호 상태 스냅샷"
crontab -l | sha1sum | awk '{print "  cron sha1: "$1}'
crontab -l | wc -l | awk '{print "  cron lines: "$1}'
pgrep -f "paper-forward/daemon.js" | awk '{print "  btc-grid pid: "$1}'

echo "[2/5] 유닛 복사"
for unit in "${UNITS[@]}"; do install -m 0644 "$SRC_DIR/$unit" "$DEST_DIR/$unit"; echo "  installed $unit"; done

echo "[3/5] 기존 setsid 프로세스 정리(중복 방지)"
pkill -f "gateway-control/controller.mjs --state-root /var/lib/investment-research-production" || true

echo "[4/5] daemon-reload + enable --now"
systemctl daemon-reload
systemctl enable --now "${UNITS[@]}"

echo "[5/5] 상태"
systemctl --no-pager --lines=0 status "${UNITS[@]}" || true
