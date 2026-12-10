# 실거래 활성화 런북 — 코인 현물(Upbit)·선물(Bitget) 한정

- 작성: 2026-12-09 15:05 KST
- 승인 범위: **CRYPTO_SPOT(Upbit) + CRYPTO_FUTURES(Bitget USDT-FUTURES)만**. KR/US 주식(TOSS/KIWOOM) 제외
- 결론: **현재 상태로는 활성화 불가.** 거래소 자격증명·암호화 키·시장별 allowlist가 전부 미설정이며,
  플래그만 켜면 코드가 `*_OFF` / `*_MISMATCH` 사유로 **fail-closed 거부**한다(주문 0, 안전).

## 1. 현재 실측 상태 (2026-12-09 15:03)

| 항목 | 값 |
|---|---|
| REAL_ORDER_ENABLED / PRIVATE_TRADING_API_ALLOWED | false / false |
| LIVE_TRADING / ORDER_EXECUTION_ENABLED / AUTO_TRADING | false / false / false |
| TRADING_CREDENTIAL_MASTER_KEY | 없음 |
| UPBIT_ACCESS_KEY / SECRET_KEY | 없음 / 없음 |
| BITGET_API_KEY / SECRET_KEY / PASSPHRASE | 없음 |
| SPOT·FUTURES allowlist, authority, max leverage | 전부 없음 |

코드 근거:
- 현물: `api-server/src/services/spot-live-limited-capability.service.ts:135-175`
- 선물: `api-server/src/services/futures-live-limited-capability.service.ts:78-120`
- 선물을 현물 경로로 우회 시 하드 차단: `FUTURES_HARD_DISABLED` (spot 서비스 154행) — 정상 경로 사용 시 무관

## 2. 필요한 설정 (전부 `.env` + PM2 재시작)

### 2-1. 자격증명 (대표님이 직접 입력, 코드·로그·깃에 기록 금지)
```
TRADING_CREDENTIAL_MASTER_KEY=<32바이트 이상 임의 키>
UPBIT_ACCESS_KEY=...       UPBIT_SECRET_KEY=...
BITGET_API_KEY=...         BITGET_SECRET_KEY=...      BITGET_PASSPHRASE=...
```
키 등록은 앱의 거래소 연결 등록 경로(`/api/account-connections/*`)로 하고, DB에는 암호화되어 저장된다(평문 금지).

### 2-2. 현물(Upbit) 전용
```
SPOT_LIVE_EXECUTION_AUTHORITY=SPOT_LIVE_LIMITED
SPOT_LIVE_LIMITED_ACTIVATION_APPROVED=true
SPOT_LIVE_CAPABILITY_ALLOWLIST=BALANCE_READ,POSITION_READ,OPEN_ORDER_READ,ORDER_CREATE,ORDER_CANCEL
SPOT_LIVE_MARKET_ALLOWLIST=CRYPTO_SPOT
UPBIT_ORDER_ENABLED=true
```
- `SHORT`, `LEVERAGE`, `MARGIN`, `TRANSFER`, `EXTERNAL_WALLET_SEND`, `FUTURES` 는 **하드 거부 집합**이므로 넣으면 오히려 차단된다.

### 2-3. 선물(Bitget) 전용
```
FUTURES_LIVE_EXECUTION_AUTHORITY=FUTURES_LIVE_LIMITED
FUTURES_LIVE_TRADING_ACTIVATION_APPROVED=true
FUTURES_LIVE_CAPABILITY_ALLOWLIST=BALANCE_READ,POSITION_READ,OPEN_ORDER_READ,ORDER_CREATE,ORDER_CANCEL
FUTURES_LIVE_MARKET_ALLOWLIST=CRYPTO_FUTURES
FUTURES_LIVE_MAX_LEVERAGE=2
FUTURES_LIVE_MARGIN_MODE=isolated
BITGET_FUTURES_LIVE_ORDER_ENABLED=true
```
- 레버리지는 2~7만 허용, **격리(isolated) 필수**, 시장은 `USDT-FUTURES`만.

### 2-4. 전역 스위치 (두 시장 공통)
```
LIVE_TRADING=true
ORDER_EXECUTION_ENABLED=true
LIVE_TRADING_ACTIVATION_APPROVED=true
REAL_ORDER_ENABLED=true
PRIVATE_TRADING_API_ALLOWED=true
```
자동매매까지 켤 때만 추가:
```
AUTO_TRADING=true
LIVE_AUTOMATIC_TRADING_ENABLED=true
MEMBER_AUTO_TRADING_PAPER_ONLY_ENABLED=false   # 명시적으로 false 여야 자동 실주문
```
> 주식은 `TOSS_ORDER_ENABLED`/`KIWOOM_ORDER_ENABLED` 를 건드리지 않아 계속 차단된다(승인 범위 유지).

## 3. 적용 순서

1. 자격증명·암호화 키 입력 → 재시작
2. 거래소 연결 등록·검증(`providerVerified` true 확인)
3. 2-2 / 2-3 시장별 설정 입력 → 재시작
4. 읽기 전용 확인: `GET /api/trade-automation/safety-gate` → `preconditions` 전부 met, `LIVE_SERVER_GATE` active
5. 정책 한도 확인: `maxOrderKrw`·`maxOpenPositions`·`maxDailyOrders` > 0, `emergencyStopped=false`
6. **마지막에** 2-4 전역 스위치 → 재시작
7. 소액 1회 관측(최소 주문) → 주문 id·체결·잔고 변화 확인, 실패 시 즉시 2-4 원복

## 4. 롤백 (30초)
`REAL_ORDER_ENABLED=false`, `PRIVATE_TRADING_API_ALLOWED=false`, `LIVE_TRADING=false`,
`ORDER_EXECUTION_ENABLED=false`, `AUTO_TRADING=false` 로 되돌리고 재시작 + `TRADING_EMERGENCY_STOP=true`.

## 5. 켜기 전에 남은 증거 공백 (권고)

- signal-eval 평가가능 표본 **0건** (9,057건 전부 MISSING) → 자동매매 성과를 검증할 근거 없음
- 백테스트 비용 20bps vs 승인 12bps 불일치 → net PnL 해석 불가
- 최종 홀드아웃 감사 **REJECT** (표본 2~4건)
- 즉, 지금 켜면 "실주문은 나가지만 성과 주장은 불가"한 상태가 된다. 소액 관측 목적이면 가능, 자동매매 위임은 권고하지 않음.

## 6. 실행 주체

- 전역 규칙에 따라 **에이전트는 실거래 플래그를 전환하지 않는다.**
- 위 2-1~2-4는 대표님이 직접 적용하거나, "지금 실행"을 명시하면 본 런북 순서대로 진행한다(이때도 자격증명 값은 채팅에 남기지 않고 .env에만 기록).
