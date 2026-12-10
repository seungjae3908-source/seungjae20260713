#!/usr/bin/env bash
# 실거래(업비트 현물 · 비트겟 선물) 서버 게이트를 켠다.
#
# - 보호 파일(/opt/stock-app/api-server/.env, chattr +i)은 건드리지 않고
#   pm2 프로세스 환경변수로만 주입한다. 그래서 `disable-live-trading.sh` 또는
#   env 없이 재시작하면 즉시 원래(닫힘) 상태로 돌아간다.
# - 레버리지 상한은 3배, 격리마진(isolated) 고정. 시장은 CRYPTO_FUTURES/CRYPTO_SPOT 만.
set -euo pipefail

APP_NAME="${APP_NAME:-stock-app}"
GROQ_KEY="$(sed -n 's/^GROQ_API_KEY=//p' /root/seungjae20260713/api-server/.env 2>/dev/null | head -1 | tr -d '\r')"
[ -n "$GROQ_KEY" ] || GROQ_KEY="$(sed -n 's/^GROQ_API_KEY=//p' /opt/stock-app/.env 2>/dev/null | head -1 | tr -d '\r')"

LIVE=(
  LIVE_TRADING=true
  ORDER_EXECUTION_ENABLED=true
  LIVE_TRADING_ACTIVATION_APPROVED=true
  REAL_ORDER_ENABLED=true
  PRIVATE_TRADING_API_ALLOWED=true
  # 업비트 현물
  executionAuthority=SPOT_LIVE_LIMITED
  SPOT_LIVE_LIMITED_ACTIVATION_APPROVED=true
  UPBIT_LIVE_ORDER_ENABLED=true
  SPOT_LIVE_CAPABILITY_ALLOWLIST=BALANCE_READ,POSITION_READ,OPEN_ORDER_READ,ORDER_CREATE,ORDER_CANCEL
  SPOT_LIVE_MARKET_ALLOWLIST=CRYPTO_SPOT
  # 비트겟 선물 (레버리지 3배 · 격리마진)
  FUTURES_LIVE_EXECUTION_AUTHORITY=FUTURES_LIVE_LIMITED
  FUTURES_LIVE_LIMITED_ACTIVATION_APPROVED=true
  BITGET_FUTURES_LIVE_ORDER_ENABLED=true
  BITGET_LIVE_ORDER_ENABLED=true
  FUTURES_LIVE_CAPABILITY_ALLOWLIST=BALANCE_READ,POSITION_READ,OPEN_ORDER_READ,ORDER_CREATE,ORDER_CANCEL
  FUTURES_LIVE_MARKET_ALLOWLIST=CRYPTO_FUTURES
  FUTURES_LIVE_MAX_LEVERAGE=${FUTURES_LIVE_MAX_LEVERAGE:-3}
  FUTURES_LIVE_MARGIN_MODE=isolated
  # 자동매매 워커
  AUTO_TRADING=true
  LIVE_AUTOMATIC_TRADING_ENABLED=true
  MEMBER_AUTO_TRADING_PAPER_ONLY_ENABLED=false
  MEMBER_AUTO_TRADING_LIVE_BACKGROUND_ENABLED=true
  CRYPTO_AUTO_PILOT_ENABLED=true
  CRYPTO_AUTO_PILOT_USER_IDS=b4331ad7-fde3-444f-bdb3-a4de3cdbdbe4
)

if [ -n "$GROQ_KEY" ]; then
  env "${LIVE[@]}" GROQ_API_KEY="$GROQ_KEY" pm2 restart "$APP_NAME" --update-env >/dev/null
else
  env "${LIVE[@]}" pm2 restart "$APP_NAME" --update-env >/dev/null
fi

sleep 5
echo "enabled: ${#LIVE[@]} env keys"
