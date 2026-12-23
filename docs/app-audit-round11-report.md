# 11차 자율 실행 사이클 보고서 — E2E-EXCHANGE-CONNECTION-ERRORS

- 선택 경로: 10차 `next-task.mjs` 자동 선택 → `E2E-EXCHANGE-CONNECTION-ERRORS` (P3, OPEN, approvalRequired=false)
- 체인: 10차 E2E-RESEARCH-RESULT-LEDGER → **11차 E2E-EXCHANGE-CONNECTION-ERRORS**
- 원칙: 기존 정상 상태 모델은 재작성하지 않고, 실제 오표시(거짓 0, 고정 "실시간", 원인 뭉개기)만 최소 수정. 운영 서비스·배포·PM2·실주문 0건, `executionAuthority=NONE`, `liveTrading=false` 유지.

## 1. 점검 결과

`stock-analyzer/src/components/crypto-trading-workspace.tsx`(evidenceRef)와 그 데이터 경로(`getProtected` → `/api/crypto/futures/account|positions`, `/crypto/futures/tickers`), 서버 차단 계약(`routes/index.ts` `privateExchangeDisabled`)을 읽기 전용으로 대조했다.

| # | 발견 | 판정 |
|---|---|---|
| F1 | 모든 실패가 `Error(message)` 하나로 뭉개져 **네트워크/인증/권한/429/5xx/비활성 구분 불가** | **FIXED** |
| F2 | 포지션 조회 실패·데이터 없음에도 **"현재 보유 포지션 없음"(0개)** 렌더 | **FIXED** |
| F3 | 오류로 **마지막 캐시만 남아도 신선도 경고 없음** | **FIXED** |
| F4 | **"AI 차트 실시간 생중계"** 머리글이 오류·지연에도 고정 | **FIXED** |
| F5 | 401 `LOGIN_REQUIRED`(세션)와 `BITGET_AUTH_FAILED`(API Key)를 같은 문구로 안내할 위험 | **FIXED** |
| F6 | 재시도로 해결되는 오류와 설정을 고쳐야 하는 오류 구분 없음 | **FIXED** |
| F7 | `futures-market-status-panel`의 `DataStatus`(live/delayed/cached/disconnected/error/insufficient) | **정상, 무변경** |
| F8 | 서버는 오류 시 빈 배열만 반환하고 잔고·포지션을 0으로 기록하지 않음 | **정상, 무변경** |

## 2. 실제 수정

### 신규 `stock-analyzer/src/lib/exchange-connection-state.ts` (순수 함수)

- `createExchangeRequestError(status, payload)` — HTTP 상태와 공급자 코드를 보존
- `classifyExchangeError(error)` → `NETWORK_ERROR | AUTH_ERROR | PERMISSION_ERROR | RATE_LIMITED | EXCHANGE_UNAVAILABLE | DISABLED | ERROR` (+`retryable`)
  - 401/서명 오류 → 인증 오류(재시도 무의미)
  - `403 PRIVATE_EXCHANGE_API_DISABLED` → **비활성(차단)** — "연결 오류"로 표기하지 않음
  - 403 기타 → 권한 오류 / 429 → 요청 한도 초과 / 408·504·네트워크 → 연결 오류 / 5xx → 거래소 일시 오류
- `describeExchangeConnection({subject, error, hasData, dataUpdatedAt, intervalMs})` → `{state,label,detail,retryable,showsLastKnownValue,isLive}`
  - 오류 + 캐시: `"… · 마지막 확인 값"` + `"마지막 확인 N초 전 · 실시간 아님"`
  - 데이터 없음: `UNKNOWN` + `"0으로 간주하지 않습니다"`
  - 3주기 초과: `DELAYED · 마지막 값`, **LIVE 문구는 신선할 때만**
  - `LOGIN_REQUIRED`/세션 오류는 "로그인 세션 필요(API Key 문제 아님)"으로 원인 분리

### `crypto-trading-workspace.tsx`

- `getProtected`/`postProtected`가 상태코드·코드를 보존해 throw
- 계좌: 분류 라벨(`data-connection-state`) + 신선도 경고 + 재시도/설정확인 분기
- 포지션: 분류 라벨, 캐시 경고(`data-testid="crypto-positions-stale-warning"`), 빈 목록은 **`isSuccess`일 때만** 표시, "현재 보유" 지표는 데이터 없으면 `확인 필요`
- 차트: 머리글·라벨을 `chartConnection` 상태로 전환(고정 "실시간" 제거), `positionsQuery`에 `refetchOnReconnect`/`retry:1`

## 3. 회귀 테스트 (신규 14, 총 397/397 PASS)

- 401 인증 / 403 비활성(≠연결 오류) / 403 권한 / 429 한도 / 504·네트워크 / 502·503 일시 장애 분류
- 오류 시 캐시 유지 + "마지막 확인 값 · 실시간 아님"(0으로 초기화 금지)
- 데이터 없음 → UNKNOWN, "0으로 간주하지 않음"
- 3주기 초과 → DELAYED(실시간 표기 금지), 신선할 때만 LIVE, 미래 시각 → UNKNOWN
- 세션 로그인 필요 vs API Key 인증 실패 문구 분리
- 화면 계약: 포지션 0개 단정 금지(`isSuccess`), 차트 머리글 고정 실시간 금지, 상태코드 보존

## 4. 전체 테스트 결과

| 항목 | 결과 |
|---|---|
| 프론트 타입체크 | PASS |
| 프론트 unit | **397/397 PASS** (신규 14) |
| 프론트 빌드 | PASS |
| 백엔드 타입체크 | PASS |
| 백엔드 unit | **2805/2805 PASS** |

## 5. 보호 대상 무결성 (전후 동일)

HEAD `1c9124231` · 크론 42줄 `d4fb761517bd…` · BTC Grid PID 4022323 생존 · funding-v2 `923103039780502db694…` · derivatives `c63bc2256862474e7eb6…` · protected-manifest `de7a7335cbdc9f373cab…` · FROZEN `e9417a2f5a33c0764a7d…` · Stage2 SHA256SUMS **42/42 OK** · PM2 26 online · healthz 200(:8080) · Holdout/1H research_hold 봉인 · `run-research-loop.js` 미수정 · 배포/재시작/병합/push/실주문 0건.

## 6. 큐 갱신 · 12차 자동 선택

- `E2E-EXCHANGE-CONNECTION-ERRORS` → **DONE** (completedRound 11)
- counts: total 23 / OPEN 3 / DONE 14 / BLOCKED 6
- `next-task.mjs` → **`P3-4MARKET-SIGNAL-EVAL`** (4시장 signal-eval 자연 표본 재집계·읽기 전용, 평가가능/MISSING 분리)

## 7. BLOCKED / 미해결 유지 (PASS 위장 없음)

`P0-DEPLOY-SHA-LINEAGE`, `P1-AUTHENTICATED-READONLY-PROBE`(111건 미검증 API·세션 필요), `P2-2-MOBILE-PC-UI-VERIFY`, `E2E-AUTHENTICATED-USER-FLOW`, `P3-RESEARCH-LOOP-HASH`, `P3-STAGE6-H1` — BLOCKED 유지. `P3-WORK-POOL-TIMING-FLAKE`는 OPEN 유지(11차 전체 실행에서는 미재현, 은폐하지 않음). 인증 세션 부재로 **403 DISABLED 경로의 실호출 확인은 불가**했고, 해당 분기는 계약 기반 단위 테스트로만 검증했다.
