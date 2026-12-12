#!/usr/bin/env bash
# 실거래 서버 게이트를 다시 닫는다(수동 주문·자동 실주문 모두 중단).
# 보호 파일은 그대로 두고 프로세스 환경변수만 되돌린다.
set -euo pipefail

APP_NAME="${APP_NAME:-stock-app}"
GROQ_KEY="$(sed -n 's/^GROQ_API_KEY=//p' /root/seungjae20260713/api-server/.env 2>/dev/null | head -1 | tr -d '\r')"
[ -n "$GROQ_KEY" ] || GROQ_KEY="$(sed -n 's/^GROQ_API_KEY=//p' /opt/stock-app/.env 2>/dev/null | head -1 | tr -d '\r')"

OFF=(
  LIVE_TRADING=false
  ORDER_EXECUTION_ENABLED=false
  LIVE_TRADING_ACTIVATION_APPROVED=false
  REAL_ORDER_ENABLED=false
  PRIVATE_TRADING_API_ALLOWED=false
  executionAuthority=NONE
  SPOT_LIVE_LIMITED_ACTIVATION_APPROVED=false
  UPBIT_LIVE_ORDER_ENABLED=false
  FUTURES_LIVE_EXECUTION_AUTHORITY=NONE
  FUTURES_LIVE_LIMITED_ACTIVATION_APPROVED=false
  BITGET_FUTURES_LIVE_ORDER_ENABLED=false
  BITGET_LIVE_ORDER_ENABLED=false
  AUTO_TRADING=false
  LIVE_AUTOMATIC_TRADING_ENABLED=false
  MEMBER_AUTO_TRADING_LIVE_BACKGROUND_ENABLED=false
  # 실거래 게이트가 닫히면 주문 복구 워커(읽기 전용)도 함께 멈춘다.
  TRADE_RECOVERY_WORKER_ENABLED=false
  TRADE_PRIVATE_RECOVERY_LOOKUP_ENABLED=false
)

if [ -n "$GROQ_KEY" ]; then
  env "${OFF[@]}" GROQ_API_KEY="$GROQ_KEY" pm2 reload "$APP_NAME" --update-env >/dev/null
else
  env "${OFF[@]}" pm2 reload "$APP_NAME" --update-env >/dev/null
fi

sleep 5
echo "disabled: live gates closed"
