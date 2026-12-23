#!/usr/bin/env bash
# 실거래(업비트 현물 · 비트겟 선물) 서버 게이트를 켠다.
#
# - 보호 파일(/opt/stock-app/api-server/.env, chattr +i)은 건드리지 않고
#   pm2 프로세스 환경변수로만 주입한다. 그래서 `disable-live-trading.sh` 또는
#   env 없이 재시작하면 즉시 원래(닫힘) 상태로 돌아간다.
# - 레버리지 상한은 정책(2~10배) 적용, 격리마진(isolated) 고정. 시장은 CRYPTO_FUTURES/CRYPTO_SPOT 만.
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
  # 새 자동 실진입 시장 범위. 미설정이면 코드 기본값이 '4시장 전체'인데,
  # 주식 실거래는 차단(정책 marketEnabled=false + 주식 실행 권한 없음)이라
  # all-four readiness 가 영원히 false → 워크업이 끝나지 않아 코인 실진입도
  # 조용히 영구 차단된다(실측 12/13). 실제 부여한 권한과 동일하게 코인만 연다.
  MEMBER_AUTO_TRADING_LIVE_MARKETS=CRYPTO_SPOT,CRYPTO_FUTURES
  MEMBER_AUTO_TRADING_PAPER_ONLY_ENABLED=false
  MEMBER_AUTO_TRADING_LIVE_BACKGROUND_ENABLED=true
  CRYPTO_AUTO_PILOT_ENABLED=true
  CRYPTO_AUTO_PILOT_USER_IDS=b4331ad7-fde3-444f-bdb3-a4de3cdbdbe4
  # 주문 복구 워커(읽기 전용). RECOVERY_REQUIRED/미체결 주문을 거래소 GET 으로
  # 자동 대조해 원장 드리프트를 스스로 정리한다. 주문/취소 전송은 0건이다.
  # 5분 간격: 방금 제출된 주문이 in-flight 인 동안 claim 하지 않도록 여유를 둔다.
  TRADE_RECOVERY_WORKER_ENABLED=true
  TRADE_PRIVATE_RECOVERY_LOOKUP_ENABLED=true
  TRADE_RECOVERY_INTERVAL_MS=300000
)

# 배포 신원(health identity)은 '실제로 배포된 코드의 커밋'이어야 한다.
# - .deploy/current-sha = 배포 시 기록된 정본 마커.
# - 무장/재기동(reload)은 배포가 아니므로 신원을 바꾸면 안 된다. 리포 HEAD 를 그대로 쓰면
#   마커와 어긋나(문서·스크립트만 커밋된 경우) /api/health identityMatch=false 가 되고,
#   증거 수집기·모니터링이 '어느 커밋이 도는지' 몰라 판정을 거부한다(실측 12/12~13).
# 우선순위: 배포 마커 → (없을 때만) git HEAD → DEPLOY_SHA_OVERRIDE.
DEPLOY_SHA="$(tr -d '[:space:]' < /opt/stock-app/.deploy/current-sha 2>/dev/null || true)"
if ! [[ "$DEPLOY_SHA" =~ ^[0-9a-f]{40}$ ]]; then
  DEPLOY_SHA="$(git -C "$(dirname "$0")/.." rev-parse HEAD 2>/dev/null || true)"
fi
if [ -z "$DEPLOY_SHA" ]; then DEPLOY_SHA="${DEPLOY_SHA_OVERRIDE:-}"; fi
if [ -n "$DEPLOY_SHA" ]; then LIVE+=("DEPLOY_SHA=$DEPLOY_SHA"); fi

if [ -n "$GROQ_KEY" ]; then
  env "${LIVE[@]}" GROQ_API_KEY="$GROQ_KEY" pm2 reload "$APP_NAME" --update-env >/dev/null
else
  env "${LIVE[@]}" pm2 reload "$APP_NAME" --update-env >/dev/null
fi

# pm2 는 --update-env 로도 이미 존재하는 키를 유지하는 경우가 있다(실측: DEPLOY_SHA 가
# 0a1133f 로 남아 /api/health identityMatch=false). 신원 값이 어긋날 때만 한 번 더 주입한다.
current_sha="$(pm2 jlist 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const a=JSON.parse(s);const p=a.find(x=>x.name===process.argv[1]);process.stdout.write(String(p&&p.pm2_env&&p.pm2_env.DEPLOY_SHA||""))}catch{}})' "$APP_NAME" || true)"
if [ -n "${DEPLOY_SHA:-}" ] && [ "$current_sha" != "$DEPLOY_SHA" ]; then
  DEPLOY_SHA="$DEPLOY_SHA" pm2 reload "$APP_NAME" --update-env >/dev/null
fi

sleep 5
echo "enabled: ${#LIVE[@]} env keys"
